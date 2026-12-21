import { ALIENS, type AlienDef } from './aliens';
import { ACTION_SEQUENCES, expandActionSeq, type ActionName } from './actionSequences';

/**
 * 角色行為設定表 / 註冊器（預留其他十位外星人逐一擴充）
 *
 * 每位角色一份 CharacterBehaviorConfig：
 * - movementMode：standard 一般 / dash 衝刺 / hover 懸浮 / heavy 重型
 * - attackPattern：melee_swipe 近戰揮擊 / projectile 投射 / wave 波動 /
 *   multi_hit 多段 / aoe_slam 範圍重擊
 * - sequences：各狀態的影格序列（影格名不含左右前綴，
 *   Player 會先找 <id>_r_<影格> / <id>_l_<影格> 獨立圖，
 *   缺某側才 fallback 另一側加 flipX，再缺才走 <id>_default）
 * - hooks：onAttack / onHit / onTransform，之後逐一註冊即可，
 *   不需改寫 GameScene 主迴圈（例如接音效、專屬特效）
 *
 * 小班（Ben）使用原版 Director (Lingo) 左右獨立影格與行為節奏；
 * 外星人目前以 aliens.ts 的 skillKind 推導預設設定，補上專屬影格後
 * 在此註冊覆寫即可。
 */

export type MovementMode = 'standard' | 'dash' | 'hover' | 'heavy';
export type AttackPattern = 'melee_swipe' | 'projectile' | 'wave' | 'multi_hit' | 'aoe_slam';
export type ActionState = 'idle' | 'run' | 'attack' | 'hit' | 'death' | 'transform' | 'victory';

export interface FrameSequence {
  /** 影格名序列（已含 repeat 展開，例如 run_2 出現兩次代表停留兩拍） */
  frames: string[];
  /** 左向專屬序列（原版左右 action 腳本幀數不同時用；鑽石戰神原版左 5 幀，用戶 2026-12-21 定案改 8 幀與右一致，勿改回） */
  framesLeft?: string[];
  /** 每拍毫秒（原版 FRAME_RATE=30，1 幀 = 1000/30 ms；序列已含 repeat 展開） */
  frameMs?: number;
  /** 是否循環（待機 / 跑步） */
  loop?: boolean;
  /** 攻擊判定觸發拍（0 起算，例如小班攻擊第 3 拍 = index 2） */
  hitFrame?: number;
  /** 近戰判定距離 px（水平帶） */
  meleeRange?: number;
}

export interface CharacterHooks {
  onAttack?: (hit: boolean) => void;
  onHit?: () => void;
  onTransform?: (toForm: boolean) => void;
}

export interface CharacterBehaviorConfig {
  id: string;
  movementMode: MovementMode;
  attackPattern: AttackPattern;
  sequences: Partial<Record<ActionState, FrameSequence>>;
  hooks?: CharacterHooks;
}

const registry = new Map<string, CharacterBehaviorConfig>();

export function registerCharacterProfile(cfg: CharacterBehaviorConfig): void {
  registry.set(cfg.id, cfg);
}

export function getCharacterProfile(id: string): CharacterBehaviorConfig {
  const hit = registry.get(id);
  if (hit) return hit;
  const alien = ALIENS.find((a) => a.id === id);
  return alien ? defaultAlienProfile(alien) : BEN_PROFILE;
}

/** 原版 action 序列 -> FrameSequence（完整 member 幀名；dead 補齊至 age45 結算） */
function seqFromAction(charId: string, action: ActionName, padTo = 0): FrameSequence | undefined {
  const seq = ACTION_SEQUENCES[charId]?.[action];
  if (!seq) return undefined;
  // HIT 單幀 repeat4：影格只顯示 age1-4 共 4 幀（age4 done 快取、age5 切
  // READY，1_145/1_46/1_69.ls）；busy 5 幀由 GameScene setBusy 脫鉤處理
  const target = action === 'hit' ? Math.max(padTo, 4) : padTo;
  const pad = (frames: string[]) =>
    frames.length >= target ? frames : [...frames, ...Array(target - frames.length).fill(frames[frames.length - 1])];
  // attack action 時長（age setDone，GameScene alienAttack durF）：序列與時長不一致者
  // 循環補齊/截斷（stinkfly Looped 2 幀交替 6f 1_188.ls、wildmutt 19 幀 age16 done 1_121.ls、
  // ghostfreak 11 幀 1_172.ls），避免 loop 序列永不結束卡住狀態機。
  const ATTACK_DUR: Record<string, number> = {
    wildmutt: 16, ghostfreak: 11, stinkfly: 6, // ghostfreak 序列 11 幀原長（busy 12 含 +1，GameScene）
  };
  if (action === 'attack' && ATTACK_DUR[charId]) {
    const fit = (frames: string[]) =>
      Array.from({ length: ATTACK_DUR[charId] }, (_, i) => frames[i % frames.length]);
    return {
      frames: fit(expandActionSeq(seq, 1)),
      framesLeft: seq.left ? fit(expandActionSeq(seq, -1)) : undefined,
      frameMs: 1000 / 30,
      loop: false,
    };
  }
  return {
    frames: pad(expandActionSeq(seq, 1)),
    framesLeft: seq.left ? pad(expandActionSeq(seq, -1)) : undefined,
    frameMs: 1000 / 30,
    loop: seq.loop,
  };
}

/** 外星人設定：序列全照原版 class_Action_*（actionSequences.ts），影格未填入走占位 fallback */
function defaultAlienProfile(a: AlienDef): CharacterBehaviorConfig {
  const heavy = a.id === 'humungousaur' || a.id === 'armodrillo' || a.id === 'nrg';
  const hover = a.id === 'jetray' || a.id === 'bigchill' || a.id === 'goop' || a.id === 'ampfibian';
  const fromScript = ACTION_SEQUENCES[a.id]
    ? {
        idle: seqFromAction(a.id, 'ready'),
        run: seqFromAction(a.id, 'run'),
        attack: seqFromAction(a.id, 'attack'),
        hit: seqFromAction(a.id, 'hit'),
        // dead 序列 22~24 幀，age=45 才 playerDead（各 dead action update）
        death: seqFromAction(a.id, 'dead', 45),
        victory: seqFromAction(a.id, 'victory'),
      }
    : null;
  return {
    id: a.id,
    movementMode: heavy ? 'heavy' : hover ? 'hover' : 'standard',
    attackPattern:
      a.skillKind === 'melee' ? 'aoe_slam' : a.skillKind === 'wave' ? 'wave' : 'projectile',
    sequences: fromScript ?? {
      idle: { frames: ['default'], loop: true },
      run: { frames: ['run_1', 'run_2'], frameMs: 160, loop: true },
      attack: { frames: ['attack'], frameMs: 280, hitFrame: 0, meleeRange: a.meleeRange },
      hit: { frames: ['hurt'], frameMs: 300 },
      // pad 至 45 幀同 seqFromAction dead：age45 才重生，與 stopMusic/
      // missionfail 橫幅同錨（750ms 提前重生會被 45f stopMusic 殺 BGM）
      death: { frames: Array(45).fill('hurt'), frameMs: 1000 / 30 },
    },
  };
}

/** 任務關變體（小奇兵 Zoom 1_156.ls / 大鋼牙 Swim 1_326.ls）：自己任務關才啟用 */
for (const variantId of ['greymatterzoom', 'ripjawswim']) {
  registerCharacterProfile({
    id: variantId,
    movementMode: 'standard',
    attackPattern: 'melee_swipe',
    sequences: {
      idle: seqFromAction(variantId, 'ready'),
      run: seqFromAction(variantId, 'run'),
      attack: seqFromAction(variantId, 'attack'),
      hit: seqFromAction(variantId, 'hit'),
      death: seqFromAction(variantId, 'dead', 45),
      victory: seqFromAction(variantId, 'victory'),
    },
  });
}

/**
 * 小班原版行為節奏（Director Lingo 照搬）
 * - 待機：ready 循環（repeat 8 拍感）
 * - 跑步：[run_1, run_2, run_2, run_3, run_4, run_4] + setRepeat(2)（1_125.ls）
 * - 攻擊：[attack_1 x2, attack_2 x6]，第 3 拍觸發判定，range 80px
 * - 受擊：hit 序列 + 每幀後退 -10 * facing + 閃爍（Player 內處理）
 * - 死亡：[hit x3, fall x3, dead]，age = 45 幀（30fps = 1500ms）觸發結算
 */
export const BEN_PROFILE: CharacterBehaviorConfig = {
  id: 'ben',
  movementMode: 'standard',
  attackPattern: 'melee_swipe',
  sequences: {
    idle: { frames: ['ready'], frameMs: 1000 / 30, loop: true },
    run: {
      // 1_125.ls：[run_1, run_2x2, run_3, run_4x2] + setRepeat(2) 每格停 2 幀 = 12 幀循環
      frames: ['run_1', 'run_1', 'run_2', 'run_2', 'run_2', 'run_2',
        'run_3', 'run_3', 'run_4', 'run_4', 'run_4', 'run_4'],
      frameMs: 1000 / 30,
      loop: true,
    },
    attack: {
      frames: [
        'attack_1', 'attack_1',
        'attack_2', 'attack_2', 'attack_2', 'attack_2', 'attack_2', 'attack_2',
      ],
      frameMs: 1000 / 30, // 1_47.ls：attack_1x2 + attack_2x6 = 8 幀
      hitFrame: 2,
      meleeRange: 80, // CHAR_RANGE[#CHAR_BEN]=80
    },
    hit: { frames: ['hit', 'hit', 'hit', 'hit'], frameMs: 1000 / 30 }, // 1_123.ls repeat4 影格 4f（busy 5f 脫鉤）
    death: {
      // 1_48.ls：hitx3+fallx3+dead，age=45 幀才 playerDead（dead 停留至第45幀）
      frames: ['hit', 'hit', 'hit', 'fall', 'fall', 'fall', ...Array(39).fill('dead')],
      frameMs: 1000 / 30,
    },
    transform: { frames: ['transform_1', 'transform_2'], frameMs: 1000 / 30 },
    // 1_336.ls class_Action_Ben_Victory：ben_transform_2 Looped repeat8、immobile、無敵
    victory: { frames: ['transform_2'], frameMs: (8 * 1000) / 30, loop: true },
  },
};

registerCharacterProfile(BEN_PROFILE);

/** 小班左右獨立影格清單（BootScene 載入用，key = 檔名去副檔名） */
export const BEN_FRAME_FILES: readonly string[] = [
  'ben_swipe',
  'ben_r_ready', 'ben_l_ready',
  'ben_r_run_1', 'ben_r_run_2', 'ben_r_run_3', 'ben_r_run_4',
  'ben_l_run_1', 'ben_l_run_2', 'ben_l_run_3', 'ben_l_run_4',
  'ben_r_attack_1', 'ben_r_attack_2', 'ben_l_attack_1', 'ben_l_attack_2',
  'ben_r_hit', 'ben_r_fall', 'ben_r_dead',
  'ben_l_hit', 'ben_l_fall', 'ben_l_dead',
  'ben_r_transform_1', 'ben_r_transform_2',
  'ben_l_transform_1', 'ben_l_transform_2',
  'ben_transform_green', 'ben_untransform_green', 'ben_hit_green',
];

/** 鑽石戰神（原版影格＋Members.csv reg 已入庫，frameReg.ts） */
export const DIAMONDHEAD_PROFILE: CharacterBehaviorConfig = {
  id: 'diamondhead',
  movementMode: 'standard',
  attackPattern: 'projectile',
  sequences: {
    idle: { frames: ['ready'], frameMs: 1000 / 30, loop: true },
    // 1_119.ls：run_1x4, run_2x3, run_3x4, run_4x3 = 14 幀（不可套小班 6 幀）
    run: { frames: ['run_1','run_1','run_1','run_1','run_2','run_2','run_2','run_3','run_3','run_3','run_3','run_4','run_4','run_4'], frameMs: 1000 / 30, loop: true },
    // 1_120.ls 右：attack_1x2+attack_2x6=8 幀；左：attack_1x2+attack_2x3=5 幀；age=3 發射
    attack: {
      frames: ['attack_1','attack_1','attack_2','attack_2','attack_2','attack_2','attack_2','attack_2'],
      framesLeft: ['attack_1','attack_1','attack_2','attack_2','attack_2','attack_2','attack_2','attack_2'], // 用戶 2026-12-21 要求左向比照右向 8 幀（原版左 5 幀）
      frameMs: 1000 / 30, hitFrame: 2,
    },
    hit: { frames: ['hit', 'hit', 'hit', 'hit'], frameMs: 1000 / 30 }, // 1_112.ls repeat4 影格 4f（busy 5f 脫鉤）
    // 1_338.ls class_Action_Diamondhead_Victory：diamondhead_victory Looped repeat8
    victory: { frames: ['victory'], frameMs: (8 * 1000) / 30, loop: true },
    // 1_152.ls：24/22 幀（untransform_green/ben_hit_green/ben fall/dead），age45 結算
    death: seqFromAction('diamondhead', 'dead', 45),
  },
};
registerCharacterProfile(DIAMONDHEAD_PROFILE);

export const DIAMONDHEAD_FRAME_FILES: readonly string[] = [
  'diamondhead_projectile',
  'diamondhead_r_ready', 'diamondhead_l_ready',
  'diamondhead_r_run_1', 'diamondhead_r_run_2', 'diamondhead_r_run_3', 'diamondhead_r_run_4',
  'diamondhead_l_run_1', 'diamondhead_l_run_2', 'diamondhead_l_run_3', 'diamondhead_l_run_4',
  'diamondhead_r_attack_1', 'diamondhead_r_attack_2',
  'diamondhead_l_attack_1', 'diamondhead_l_attack_2',
  'diamondhead_r_hit', 'diamondhead_l_hit',
  'diamondhead_r_victory', 'diamondhead_l_victory',
  'diamondhead_transform_green', 'diamondhead_untransform_green',
  'diamondhead_effect_burst_01', 'diamondhead_effect_burst_02', 'diamondhead_effect_burst_03',
  'diamondhead_effect_burst_04', 'diamondhead_effect_burst_05',
  'diamondhead_projectile_burst_1', 'diamondhead_projectile_burst_2',
  'diamondhead_projectile_burst_3', 'diamondhead_projectile_burst_4',
  'diamondhead_projectile_burst_5',
];
