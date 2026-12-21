/**
 * 外星人名單與參數（原版十位 stage:1；第二階段 stage:2 日後加入）。
 * 速度/威力/射程/血量照原版 CHAR_* 表（1_158.ls），影格原尺寸 1:1
 * 不拉伸；displayHeight 僅供占位 fallback 與 stage2 未來角色資產槽
 * （神力暴龍 150px、沼澤火 98px 為用戶身高基準）。
 */

export type SkillKind = 'projectile' | 'melee' | 'wave';

export interface BulletDef {
  // 子彈貼圖不存 key：shoot() 以原版 member 名 <id>_projectile 判定，
  // 缺圖用共用 shot 占位（舊 <id>_bullet 占位大圖已停載，勿再引用）
  /** 水平飛行速度 px/s（攻擊只有水平方向，依原作規格） */
  speed: number;
}

export interface AlienDef {
  id: string;
  nameEn: string;
  stage: 1 | 2;
  /** 真實身高（英吋）；有 height chart 依據者填寫，其餘可省略 */
  heightInches?: number;
  /** 遊戲內顯示高 px */
  displayHeight: number;
  /** 視覺縮放比例，相對神力暴龍（150px）= displayHeight / 150 */
  scale: number;
  /** 腳底圓形碰撞箱半徑（世界座標 px） */
  hitboxRadius: number;
  speed: number;
  skillKind: SkillKind;
  damage: number;
  /** 近戰水平攻擊距離 px（melee 型專用，如神力暴龍重擊震波） */
  meleeRange?: number;
  /** 遠程子彈設定（projectile / wave 型專用，如沼澤火火球） */
  bullet?: BulletDef;
  /** 去背 PNG 路徑（public/assets/characters/<id>/<id>_default.png）；占位角色省略 */
  texture?: string;
}

/** scale 以神力暴龍 150px 為基準；hitboxRadius = 原版 CHAR_SIZE（1_158.ls），
 *  僅舊迷宮 fallback Arcade body 用，原版關卡判定走 GameScene CHAR_SIZE 表 */
const sized = (displayHeight: number, charSize: number) => ({
  displayHeight,
  scale: displayHeight / 150,
  hitboxRadius: charSize,
});

// 投射物銷毀照 class_Projectile isOutOfPlay（1_333.ls），無存活時間欄位
const bullet = (speed = 520): BulletDef => ({ speed });

export const BEN = {
  id: 'ben',
  heightInches: 63, // 5ft 3in
  // 顯示高 66：原版影格原尺寸 1:1 不拉伸（用戶 2026-12-20 明定，取代舊 84）。
  // sized() 同步推導 scale 與 hitboxRadius。
  ...sized(66, 20),
  speed: 240, // CHAR_SPEED BEN=8/frame x30fps
};

// damage=CHAR_POWER、meleeRange=CHAR_RANGE（1_158.ls）；speed=CHAR_SPEEDx30
export const ALIENS: AlienDef[] = [
  // 原版十位外星人（照搬舊版；影格已全數到齊）
  { id: 'wildmutt', nameEn: 'Wildmutt', stage: 1, ...sized(60, 50), speed: 300, skillKind: 'melee', damage: 20, meleeRange: 80 },
  { id: 'fourarms', nameEn: 'Four Arms', stage: 1, ...sized(132, 45), speed: 300, skillKind: 'melee', damage: 50, meleeRange: 100 },
  { id: 'heatblast', nameEn: 'Heatblast', stage: 1, ...sized(73, 40), speed: 300, skillKind: 'projectile', damage: 35, bullet: bullet(25 * 30) }, // 1_358.ls vel=25/幀
  { id: 'xlr8', nameEn: 'XLR8', stage: 1, ...sized(70, 40), speed: 600, skillKind: 'melee', damage: 35, meleeRange: 80 },
  { id: 'ghostfreak', nameEn: 'Ghostfreak', stage: 1, ...sized(73, 20), speed: 300, skillKind: 'melee', damage: 35, meleeRange: 250 },
  { id: 'ripjaw', nameEn: 'Ripjaws', stage: 1, ...sized(70, 40), speed: 300, skillKind: 'melee', damage: 35, meleeRange: 80 },
  { id: 'stinkfly', nameEn: 'Stinkfly', stage: 1, ...sized(67, 40), speed: 360, skillKind: 'projectile', damage: 25, bullet: bullet(25 * 30) }, // 1_361.ls vel=25/幀
  { id: 'greymatter', nameEn: 'Grey Matter', stage: 1, ...sized(30, 10), speed: 180, skillKind: 'melee', damage: 5, meleeRange: 40 },
  { id: 'diamondhead', nameEn: 'Diamondhead', stage: 1, ...sized(93, 35), speed: 300, skillKind: 'projectile', damage: 35, bullet: { speed: 35 * 30 } }, // 1_355.ls vel=35/幀；存活照 class_Projectile isOutOfPlay
  { id: 'upgrade', nameEn: 'Upgrade', stage: 1, ...sized(73, 40), speed: 300, skillKind: 'projectile', damage: 35, bullet: bullet(45 * 30) }, // 1_365.ls vel=45/幀
];


/** 所有角色（含敵人/NPC）與五種狀態圖檔命名規則：
 *  public/assets/characters/<角色名>/<角色名>_default.png | _run_1 | _run_2 | _hurt | _attack
 *  特殊動作：<角色名>_state_<編號>.png（例 humungousaur_state_1.png 推箱子） */
export const CHARACTER_IDS = [
  'ben', ...ALIENS.map((a) => a.id),
  'dnalien', 'aggrebot', 'albedo', 'aggregor', // 原版無 NPC（gwen 占位已移除）
] as const;
export const CHARACTER_STATES = ['default', 'run_1', 'run_2', 'hurt', 'attack'] as const;
export type CharacterState = (typeof CHARACTER_STATES)[number];
export const characterTexturePath = (id: string, state: CharacterState | `state_${number}`) =>
  `assets/characters/${id}/${id}_${state}.png`;

/**
 * 尚未補齊多幀動畫、五張狀態圖其實是同一張大圖的角色：
 * BootScene 只載入 _default.png 一張（不重複載入 5 次），
 * 切換狀態時 fallback 回 _default 貼圖。
 * 目前兩 id 皆不在 CHARACTER_IDS（第二階段名單未實裝），集合永不命中；
 * stage:2 名單加入後自動生效，補齊真影格後從清單移除 id 即改讀五張。
 * 警示：humungousaur_default.png 現為 1315x1126 橫式（疑圖集/未裁切）、
 * swampfire_default.png 394x1315，啟用 stage2 前須先裁切確認再載入。
 */
export const SHARED_TEXTURE_CHARS: ReadonlySet<string> = new Set(['humungousaur', 'swampfire']);

/** 解析狀態貼圖 key：該狀態圖沒載入（共用 default 的角色）時 fallback 回 default */
export const resolveStateTextureKey = (
  textures: { exists: (key: string) => boolean },
  id: string,
  state: CharacterState,
): string => {
  const key = `${id}_${state}`;
  if (textures.exists(key)) return key;
  if (textures.exists(`${id}_default`)) return `${id}_default`;
  // 真影格與占位圖同時缺檔：用 Boot 生成占位，不露 __MISSING 棋盤
  return textures.exists('missing-placeholder') ? 'missing-placeholder' : `${id}_default`;
};
