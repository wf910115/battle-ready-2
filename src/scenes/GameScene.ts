import Phaser from 'phaser';
import { ALIENS, resolveStateTextureKey, type AlienDef } from '../data/aliens';
import { ENABLE_TILED_MODE, MAPS, mapTexturePath, tiledMapKeyOf, tilesetTextureKey, type MapDef } from '../data/maps';
import { Player } from '../entities/Player';
import { setMinimapLevel, updateMinimap } from '../minimap';
import { getCharacterProfile } from '../data/characterProfiles';
import { ACTION_SEQUENCES, expandActionSeq, type ActionName } from '../data/actionSequences';
import { EFFECT_SEQUENCES } from '../data/effectSequences';
import { FRAME_REG } from '../data/frameReg';
import { TransformSystem } from '../systems/TransformSystem';
import { audioMgr, PRI } from '../systems/AudioManager';
import { ensureAudioFile } from '../systems/ensureAudio';
import { clearSave, getEncounterDoneForCount, getSession, markEncounterDoneForCount, hasUnincorporatedProgress, isStaleLineage, noteExternalProgress, peekDiskStage, resyncAfterExternalClear, resetSession, saveGame, saveStage, syncSession, SAVE_HERO_IDS } from '../systems/SaveManager';
import { FLASH_BEN_LOADING, FLASH_POPUP, FLASH_WIN_SCREEN, POPUP_LOOP_FROM, playFlashAnim } from '../data/flashAnims';
import { bootPending, drainBootPending, evictLoaderFile, isBootPendingActive, queuedLoaderFile } from './BootScene';
import {
  BREAKABLES, ENEMY_TILE_KIND, LEVEL_BY_MAP, MISSION_TILE_HERO, TILE, TILE_SIZE,
  gridToPos, type BreakableDef, type LevelData,
} from '../data/levels';
import {
  PASSABLE_FLY, PASSABLE_PHASE, buildNavigationGrid, collideWithGrid, findPath, getGroundType,
  getNextPos, isPosVisible, lineOfSight, markFootprint, newNavPath, type NavPath,
} from '../systems/Pathfinder';

/** 可破壞物實例（class_BreakableObject 1_242.ls） */
interface Breakable extends Phaser.Physics.Arcade.Image {
  def: BreakableDef;
  hp: number;
  baseX: number;
  baseY: number;
  broken: boolean;
  streamKey?: string; // 串流 tile 鍵 "tx,ty"（itemsState，1_92/1_158.ls）
}

// Flash 圖集 in-flight 跨 create 保留：LoaderPlugin.shutdown 只清
// list/inflight/queue 與 listeners、不 abort XHR，舊請求照常下載解碼
// 並 addToCache；不記錄的話重入 Game 會同 key 再 queue 一份、白解碼
// 一份（popup 約 33MiB、ben+win 約 64MiB）。key -> {開始時刻, File}
// （牆鐘僅作 stall 判定，非遊戲時序）；逾 25 秒未到視為失敗允許
// 重 queue。存 File 身分（第141輪，ben_loading 在 Menu 保留紋理
// 不清記錄）：queue 後未啟動（FILE_PENDING）就離場、或離場期間
// 失敗（loaderror listener 已被 shutdown 清掉）者，依 state 立即
// 判死放行重載，不擋滿 25 秒停靜圖；LOADING/PROCESSING 者 XHR
// 續跑入 cache，不接管避免重複解碼。失敗 state 對照 Phaser 本版：
// 網路錯誤停 LOADING(11) 且 xhrLoader.onload 已清、HTTP 錯誤停
// LOADED(12)（成功同步進 PROCESSING(14)）、解碼失敗 ERRORED(16)
const flashInFlight = new Map<string, { at: number; file?: Phaser.Loader.File }>();
const FLASH_STALL_MS = 25000;
function flashStillLoading(key: string, exists: boolean,
  scene?: Phaser.Scene): boolean {
  const rec = flashInFlight.get(key);
  if (rec === undefined) return false;
  const f = rec.file;
  const dead = f !== undefined && ((f.state === 10 && scene !== undefined
      && queuedLoaderFile(scene.load, 'spritesheet', key) !== f)
    || f.state === 12 || f.state === 16
    || (f.state === 11 && !f.xhrLoader?.onload));
  if (exists || dead || performance.now() - rec.at > FLASH_STALL_MS) {
    flashInFlight.delete(key);
    return false;
  }
  return true;
}

// 模式 A 整張地圖圖 lazy load in-flight（跨 create 保留，理由同
// flashInFlight：shutdown 不 abort XHR）。key -> 開始時刻，逾 25 秒
// 未到視為失敗允許重 queue（離場期間失敗無 loaderror 通知）
const mapInFlight = new Map<string, number>();
const mapFailedAt = new Map<string, number>(); // 模式 A 地圖圖失敗冷卻（同 ensureAudio failedAt）
const flashFailedAt = new Map<string, number>(); // ben_loading/win 圖集失敗冷卻（同 ensureAudio failedAt）
const flashPopupFailedAt = new Map<string, number>(); // popup 圖集失敗冷卻跨 create 保留（第125輪：原 mainFrame 計+create 清零，反覆進出 Game 可繞過 25 秒冷卻重打 404）

/** Menu 移除 Game 專用圖集（win/popup/map-*）後同步清 in-flight 記錄：
 *  遲到抵達被 Menu 守衛移除時，記錄若殘留，重進 Game 的
 *  flashStillLoading/mapInFlight 守衛會擋重載最長 25 秒靜圖/無背景 */
export function forgetGameTextureInFlight(key: string): void {
  flashInFlight.delete(key);
  mapInFlight.delete(key);
}

/** Menu create 無條件清 Game 專用圖集全部 in-flight 記錄：在 Menu
 *  期間載入失敗者，Game 的 loaderror listener 已被 LoaderPlugin
 *  shutdown 清掉、記錄無人清，重進 Game 被 stall 守衛擋重載最長
 *  25 秒（第118輪）。快速重進可能重複 queue 一份，取捨同抵達即移除 */
export function forgetAllGameTextureInFlight(): void {
  for (const k of [...flashInFlight.keys()]) {
    if (k === 'flash-win_screen' || k.startsWith('flash-popup-')) flashInFlight.delete(k);
  }
  for (const k of [...mapInFlight.keys()]) {
    if (k.startsWith('map-')) mapInFlight.delete(k);
  }
}

const WORLD_W = 1600;
const WORLD_H = 1200;

// 物件影格動畫（能量球/相撲卡/出口燈/泡泡）以 fxFrame 手動切幀，
// 不用 Phaser anims 牆鐘驅動：與 fxQueue 同凍結條件、相位錨定
// fxFrame 不漂移（原版 updateObjects 每幀推進，1_158.ls）。幀序
// 照原版腳本/filmLoop；缺幀於套用當下以 fallback 佔幀保時序，
// 遲到圖入 cache 後下一 fx 步自動換真幀（不需重建 anim）
type FxAnimKind = 'energy-orb' | 'sumo-card' | 'finish-lights' | 'underwater-bubbles';
const FX_ANIM_SEQS: Record<FxAnimKind, string[]> = {
  // 1_259.ls：[1,1,1,1,2,2,2,3,3,3,4,4,4,5,5,5,5,4,4,4,3,3,3,2,2,2]（26 幀）
  'energy-orb': [1, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 2]
    .map((i) => `energy_0${i}`),
  // class_PickupItem_SumoCard 1_258.ls：card_01 x97、02~05 各 x2（105 幀）
  'sumo-card': [...Array(97).fill(1), 2, 2, 3, 3, 4, 4, 5, 5].map((i) => `obj-card_0${i}`),
  // anim_finish_lights filmLoop（18f）：4(6f)->3(2f)->2(2f)->1(4f)->2(2f)->3(2f)
  'finish-lights': [4, 4, 4, 4, 4, 4, 3, 3, 2, 2, 1, 1, 1, 1, 2, 2, 3, 3]
    .map((i) => `obj-finish_light_${i}`),
  // class_UnderwaterBubbles 1_134.ls：bubble_01~17 + 84 空幀 = 101 幀
  'underwater-bubbles': [
    ...Array.from({ length: 17 }, (_, i) => `obj-bubble_${String(i + 1).padStart(2, '0')}`),
    ...Array.from({ length: 84 }, () => 'blank-1px'),
  ],
};
const FX_ANIM_FALLBACK: Record<FxAnimKind, string> = {
  'energy-orb': 'energy_01',
  'sumo-card': 'obj-card_01',
  'finish-lights': 'obj-finish_light_1',
  'underwater-bubbles': 'blank-1px', // 缺幀以空幀佔幀保 101 幀時序/reg
};
// 泡泡逐幀 reg origin（game cast Members.csv reg/圖尺寸）：泡泡自 pos
// 往上浮升，後段幀 regY 至 156，中心 origin 會低約 90~130px（1_134/1_62.ls）
const BUBBLE_REG: Record<string, [number, number]> = {
  'obj-bubble_01': [19 / 8, 13 / 8], 'obj-bubble_02': [11 / 8, 21 / 8],
  'obj-bubble_03': [10 / 14, 30 / 30], 'obj-bubble_04': [14 / 16, 42 / 35],
  'obj-bubble_05': [17 / 16, 51 / 38], 'obj-bubble_06': [9 / 18, 71 / 45],
  'obj-bubble_07': [12 / 16, 79 / 45], 'obj-bubble_08': [16 / 15, 85 / 46],
  'obj-bubble_09': [20 / 25, 96 / 51], 'obj-bubble_10': [21 / 32, 106 / 54],
  'obj-bubble_11': [14 / 24, 115 / 53], 'obj-bubble_12': [6 / 15, 125 / 53],
  'obj-bubble_13': [12 / 25, 138 / 59], 'obj-bubble_14': [6 / 24, 151 / 61],
  'obj-bubble_15': [1 / 23, 156 / 54], 'obj-bubble_16': [4 / 5, 125 / 5],
  'obj-bubble_17': [11 / 19, 133 / 19],
};

interface Enemy extends Phaser.Physics.Arcade.Sprite {
  hp: number;
  maxHp?: number;
  atkCd: number;
  isBoss?: boolean;
  /** 原版 CHAR_* 參數（class_Game 1_158.ls） */
  charSpeed: number; // 每幀 px，x30fps
  charPower: number;
  charRange: number;
  charSize: number;
  /** Boss AI（class_AIController_Boss 1_387.ls + Boss 三招） */
  bossState?: string;
  bossAge?: number;
  bossChoice?: 'melee' | 'laser';
  bossAngry?: boolean;
  bossHitLatch?: boolean; // updateWait hit latch（1_387.ls）
  bossVelX?: number;
  bossVelY?: number;
  bossSpinDur?: number;
  bossSpinHitAge?: number;
  bossLastChoiceAt?: number; // gameFrame（class_AIController.setState 1_64.ls）
  bossChoiceDelay?: number; // 幀（Boss NORMAL 3~10 / REBOUND 2，1_387.ls）
  /** 敵人 AI（class_AIController 1_64.ls）狀態 */
  aiState?: 'idle' | 'waiting' | 'approaching' | 'avoiding';
  aiLastChoiceAt?: number; // gameFrame
  aiChoiceDelay?: number; // 幀
  aiPath?: NavPath;
  aiPathFindDelay?: number;
  aiGoalX?: number;
  aiGoalY?: number;
  aiBusyUntil?: number; // fxFrame：攻擊/受擊 action 結束幀（與 fxQueue 排程同凍結，輪盤按住不先過期）
  aiWasHit?: boolean; // prevAction = ACTION_HIT -> rebound delay
  aiDead?: boolean;
  /** action 影格動畫（actionSequences.ts；影格未填入走占位狀態圖） */
  animAction?: ActionName;
  animAge?: number;
}

/**
 * 原版敵人參數表（class_Game 1_158.ls：CHAR_SPEED/SIZE/RANGE/POWER/HEALTH）。
 * speed 為每幀 px（tempo 30fps），垂直乘 VERTICAL_SCALAR=0.8，斜向 0.7143（class_AIController 1_64.ls）。
 * 敵人影格已全數填入（char_* 匯出）；地圖 tile 決定種類（TILE_ENEMY_*=53~60）。
 */
/**
 * 用戶 2026-12-24 測試用開關：true 時一進大廳立即觸發 Boss 遭遇戰、
 * Boss HP=10（方便測試）；正式版改 false 回到每完成 2 任務觸發 +
 * 血量 700（用戶 2026-12-24 試玩後定，原 50%=500 改 700）。
 * 2026-12-24 用戶試玩確認沒問題，已切回正式版 false。
 */
const ENCOUNTER_TEST_MODE = false;
const ENEMY_PARAMS = {
  bugbot:        { speed: 10, size: 30, range: 80,  power: 5,  health: 50 },
  nosebot:       { speed: 10, size: 30, range: 80,  power: 5,  health: 50 },
  largebugbot:   { speed: 10, size: 40, range: 80,  power: 10, health: 50 },
  minion1:       { speed: 8,  size: 30, range: 80,  power: 10, health: 50 },
  minion2:       { speed: 8,  size: 30, range: 250, power: 10, health: 50 },
  mechbot:       { speed: 6,  size: 45, range: 250, power: 10, health: 50 },
  flyingmechbot: { speed: 6,  size: 45, range: 250, power: 10, health: 50 },
  boss:          { speed: 8,  size: 80, range: 150, power: 20, health: 1000 },
} as const;
type EnemyKind = keyof typeof ENEMY_PARAMS;
/** CHAR_SIZE（1_158.ls）：玩家各型態碰撞 size，投射物/近戰/splash 判定用 */
const CHAR_SIZE: Record<string, number> = {
  ben: 20, fourarms: 45, greymatter: 10, greymatterzoom: 20, diamondhead: 35,
  ghostfreak: 20, heatblast: 40, ripjaw: 40, ripjawswim: 40, stinkfly: 40,
  upgrade: 40, xlr8: 40, wildmutt: 50,
}; // GraymatterZoom size 20（1_156.ls），非小隻版 10
/** 第二階段舊迷宮 fallback 巡邏敵人輪替（原版關卡由地圖 TILE_ENEMY_* 決定） */
const PATROL_KINDS: EnemyKind[] = ['minion1', 'bugbot', 'mechbot', 'nosebot', 'minion2'];

/**
 * game cast 可破壞物 reg origin（game cast Members.csv reg/圖尺寸）。
 * 原版 class_Actor.paint（1_62.ls）：loc = pos - posZ，pos = tile 中心 +
 * offset，loc 即 reg point；腳底 origin 會低 9~16px。factory 大型物、boss_door、micro 小物 reg 來自 map_Factory／
 * map_Micro／map_Rafters／map_Sewer Members.csv（2026-12-21 用戶提供，
 * 四主題全到齊）。
 */
const BREAKABLE_REG: Record<string, [number, number]> = {
  'obj-explosivebarrel_1': [18 / 35, 50 / 59],
  'obj-explosivebarrel_2': [18 / 35, 50 / 59],
  'obj-explosivebarrel_hilite': [18 / 35, 50 / 59],
  'obj-bluebarrel': [20 / 41, 52 / 63],
  'obj-brownbarrel': [20 / 41, 52 / 63],
  'obj-greenbarrel': [20 / 41, 52 / 63],
  'obj-barrel_hilite': [20 / 41, 52 / 63],
  'obj-sheetmetalroll': [24 / 48, 48 / 62],
  'obj-sheetmetalroll_hilite': [24 / 48, 48 / 62],
  'obj-cardboardbox': [17 / 34, 44 / 59],
  'obj-box_hilite': [17 / 34, 44 / 60], // hilite 高 60、本體 59，reg 同 (17,44)
  'obj-sumobox': [18 / 34, 39 / 50],
  'obj-sumobox_hilite': [18 / 34, 39 / 50],
  'obj-rustymetalcrate': [19 / 38, 49 / 63],
  'obj-metalcrate': [19 / 38, 49 / 63],
  'obj-metalcrate_hilite': [19 / 38, 49 / 63],
  'obj-woodbox': [17 / 34, 43 / 59],
  'obj-factory_machine1_1': [50 / 100, 74 / 99],
  'obj-factory_machine1_2': [52 / 103, 62 / 89],
  'obj-factory_machine2_1': [50 / 100, 75 / 100],
  'obj-factory_machine2_2': [51 / 103, 59 / 90],
  'obj-factory_desk1_1': [50 / 99, 62 / 72],
  'obj-factory_desk1_2': [47 / 96, 47 / 62],
  'obj-factory_desk2_1': [50 / 99, 49 / 59],
  'obj-factory_desk2_2': [47 / 95, 33 / 43],
  'obj-factory_cabinet1_1': [25 / 50, 74 / 99],
  'obj-factory_cabinet1_2': [27 / 55, 59 / 87],
  'obj-factory_cabinet2_1': [25 / 50, 75 / 100],
  'obj-factory_cabinet2_2': [26 / 53, 68 / 97],
  'obj-factory_sumo1_1': [41 / 83, 107 / 127],
  'obj-factory_sumo1_2': [49 / 100, 46 / 73],
  'obj-factory_sumo2_1': [43 / 85, 136 / 149],
  'obj-factory_sumo2_2': [59 / 120, 53 / 77],
  'obj-boss_door_01': [72 / 146, 137 / 144],
  'obj-boss_door_02': [94 / 187, 137 / 164],
  'obj-colacan': [17 / 34, 51 / 61],
  'obj-colacan_hilite': [17 / 34, 51 / 61],
  'obj-coffeemug': [17 / 43, 38 / 49],
  'obj-coffeemug_hilite': [17 / 43, 38 / 49],
  'obj-paperwad1': [24 / 49, 32 / 46],
  'obj-paperwad1_hilite': [24 / 49, 32 / 46],
  'obj-paperwad2': [23 / 47, 27 / 46],
  'obj-paperwad2_hilite': [23 / 47, 27 / 46],
  'obj-sumostack': [18 / 37, 42 / 54],
  'obj-sumostack_hilite': [18 / 37, 42 / 54],
  'obj-rafter_machine01': [45 / 91, 67 / 102],
  'obj-rafter_machine02': [47 / 93, 58 / 96],
  'obj-rafter_machine03': [36 / 70, 61 / 81],
  'obj-rafter_machine04': [33 / 70, 59 / 83],
  'obj-stoneblock': [19 / 38, 47 / 64],
  'obj-stoneblock_hilite': [19 / 38, 47 / 64],
};

/**
 * 爆炸特效影格（game cast 原圖、原尺寸不拉伸；class_Effect 1_165.ls：
 * OneTime 逐幀、flipH=Dir<0、visSprite.loc = pos - posZ，loc 為 reg point）。
 * origin 以 game cast Members.csv Registration Point / 圖尺寸換算。
 */
const EFFECT_REG: Record<string, [number, number]> = {
  'ben_swipe': [6 / 46, 54 / 17], // 用戶重繪小班拳頭對齊（2026-12-21 新去背圖；原版 reg(-1,42) 對重繪造型飄在拳下）
  'object_exp_001': [0.5122, 0.3462],
  'object_exp_002': [0.5667, 0.4516],
  'object_exp_003': [0.4571, 0.4935],
  'object_exp_004': [0.4648, 0.5000],
  'object_exp_005': [0.4815, 0.5104],
  'object_exp_006': [0.4881, 0.5104],
  'object_exp_007': [0.4433, 0.5315],
  'object_exp_008': [0.4554, 0.4808],
  'object_exp_009': [0.4500, 0.5208],
  'object_exp_010': [0.5000, 0.5000],
  'object_exp_011': [0.5000, 0.5000],
  'object_exp_012': [0.5102, 0.6883],
  'machine_ex_01': [0.4545, 0.6029],
  'machine_ex_02': [0.4235, 0.5914],
  'machine_ex_03': [0.4118, 0.6129],
  'machine_ex_04': [0.3956, 0.5780],
  'machine_ex_05': [0.4824, 0.5106],
  'machine_ex_06': [0.4946, 0.5106],
  'machine_ex_07': [0.4952, 0.5326],
  'machine_ex_08': [0.4912, 0.5102],
  'machine_ex_09': [0.4918, 0.4808],
  'machine_ex_10': [0.5197, 0.4370],
  'machine_ex_11': [0.5194, 0.3969],
  'machine_ex_12': [0.7188, 0.3211],
  'machine_ex_13': [0.7216, 0.2966],
  'machine_ex_14': [0.7300, 0.2823],
  'machine_ex_15': [0.7353, 0.4375],
  'machine_ex_16': [0.4255, 0.5385],
  'machine_ex_17': [0.3158, 0.9545],
  'machine_ex2_01': [0.4545, 0.5857],
  'machine_ex2_02': [0.4118, 0.6064],
  'machine_ex2_03': [0.4118, 0.6000],
  'machine_ex2_04': [0.3956, 0.5780],
  'machine_ex2_05': [0.5195, 0.5106],
  'machine_ex2_06': [0.5488, 0.5106],
  'machine_ex2_07': [0.5426, 0.5000],
  'machine_ex2_08': [0.5333, 0.4902],
  'machine_ex2_09': [0.5304, 0.4717],
  'machine_ex2_10': [0.5447, 0.4602],
  'machine_ex2_11': [0.5462, 0.4370],
  'machine_ex2_12': [0.4917, 0.3043],
  'machine_ex2_13': [0.4836, 0.2941],
  'machine_ex2_14': [0.4762, 0.2778],
  'machine_ex2_15': [0.6966, 0.2240],
  'machine_ex2_16': [0.4255, 0.5385],
  'machine_ex2_17': [0.3158, 0.9545],
  'smallrobot_exp_001': [0.5000, 0.4884],
  'smallrobot_exp_002': [0.5000, 0.4898],
  'smallrobot_exp_003': [0.4923, 0.5000],
  'smallrobot_exp_004': [0.4737, 0.5000],
  'smallrobot_exp_005': [0.5000, 0.4923],
  'smallrobot_exp_006': [0.4946, 0.4921],
  'smallrobot_exp_007': [0.4023, 0.4861],
  'smallrobot_exp_008': [0.3250, 0.5652],
  'smallrobot_exp_009': [0.3409, 0.5541],
  'smallrobot_exp_010': [0.4225, 0.5541],
  'smallrobot_exp_011': [0.4286, 0.5375],
  'smallrobot_exp_012': [0.4268, 0.5412],
  'smallrobot_exp_013': [0.4304, 0.5412],
  'bigrobot_exp_001': [0.4800, 0.5593],
  'bigrobot_exp_002': [0.5000, 0.5373],
  'bigrobot_exp_003': [0.5234, 0.5222],
  'bigrobot_exp_004': [0.5455, 0.5000],
  'bigrobot_exp_005': [0.5338, 0.4884],
  'bigrobot_exp_006': [0.5608, 0.4725],
  'bigrobot_exp_007': [0.5644, 0.4667],
  'bigrobot_exp_008': [0.5195, 0.4286],
  'bigrobot_exp_009': [0.3810, 0.4595],
  'bigrobot_exp_010': [0.3939, 0.5500],
  'bigrobot_exp_011': [0.5149, 0.5500],
  'bigrobot_exp_012': [0.5093, 0.5472],
  'bigrobot_exp_013': [0.5133, 0.5487],
  'bigrobot_exp_014': [0.5172, 0.5508],
  'gastank_exp_001': [0.5000, 0.4909],
  'gastank_exp_002': [0.4796, 0.5222],
  'gastank_exp_003': [0.4863, 0.4870],
  'gastank_exp_004': [0.4837, 0.4917],
  'gastank_exp_005': [0.5000, 0.5000],
  'gastank_exp_006': [0.4974, 0.5000],
  'gastank_exp_007': [0.4952, 0.5090],
  'gastank_exp_008': [0.4978, 0.5000],
  'gastank_exp_009': [0.4892, 0.5053],
  'gastank_exp_010': [0.4938, 0.4950],
  'gastank_exp_011': [0.4940, 0.5072],
  'gastank_exp_012': [0.4921, 0.5072],
  'gastank_exp_013': [0.4921, 0.5072],
  'gastank_exp_014': [0.4921, 0.5072],
  'gastank_exp_015': [0.5576, 0.5887],
  'gastank_exp_016': [0.5549, 0.5857],
  'gastank_exp_017': [0.5549, 0.5857],
  'gastank_exp_018': [0.5437, 0.5857],
  // 敵彈命中 pink_burst_1~5（1_371.ls）/ 槍口 enemy_bullet_01~04（1_372.ls）
  'pink_burst_1': [0.5000, 0.4839], 'pink_burst_2': [0.5000, 0.4898],
  'pink_burst_3': [0.5000, 0.4909], 'pink_burst_4': [0.5000, 0.4923],
  'pink_burst_5': [0.4925, 0.4923],
  'enemy_bullet_01': [0.4706, 0.5000], 'enemy_bullet_02': [0.5000, 0.4828],
  'enemy_bullet_03': [0.4762, 0.4878], 'enemy_bullet_04': [0.4783, 0.4884],
};
const EFFECT_FRAMES = {
  object: Array.from({ length: 12 }, (_, i) => `obj-object_exp_${String(i + 1).padStart(3, '0')}`),
  machine: Array.from({ length: 17 }, (_, i) => `obj-machine_ex_${String(i + 1).padStart(2, '0')}`),
  sumo: Array.from({ length: 17 }, (_, i) => `obj-machine_ex2_${String(i + 1).padStart(2, '0')}`),
  smallRobot: Array.from({ length: 13 }, (_, i) => `obj-smallrobot_exp_${String(i + 1).padStart(3, '0')}`),
  bigRobot: Array.from({ length: 14 }, (_, i) => `obj-bigrobot_exp_${String(i + 1).padStart(3, '0')}`),
  barrel: Array.from({ length: 18 }, (_, i) => `obj-gastank_exp_${String(i + 1).padStart(3, '0')}`),
} as const;

/**
 * Battle Ready 核心場景：原版十位外星人 + Boss，12 關原版地圖
 * （level_XX.json + tilesets tile 池），一切數值/狀態機/座標照原版
 * Lingo 腳本（tempo 30fps、600x400 原生、素材原尺寸不拉伸）。
 * 移動八方向，玩家／敵人／Boss 攻擊只有水平方向。
 * 第二階段名單（stage:2）日後加入 ALIENS 後自動切換，現行 fallback
 * 第一階段供重打。模式 A 迷宮僅作 level JSON 缺檔 fallback；
 * 模式 B Tiled 已停用（ENABLE_TILED_MODE=false，見 maps.ts）。
 * Y-Sort：玩家、敵人、物件統一以腳底 Y（posY）更新 depth。
 */
// mission_popup_anim_in/out filmLoop 幀序（hud member 173/174，filmloop-frames.md）：
// [screen 圖, alpha]，blend127 -> alpha 0.5；null 為空幀（底層 screen_3 blend255 不可見）
const POPUP_ANIM_IN: ReadonlyArray<readonly [string, number] | null> = [
  ['mission_popup_screen_1', 1], ['mission_popup_screen_1', 0.5],
  ['mission_popup_screen_2', 1], ['mission_popup_screen_2', 0.5],
  ['mission_popup_screen_3', 1], ['mission_popup_screen_3', 0.5],
  null,
  ['mission_popup_screen_3', 1], ['mission_popup_screen_3', 0.5],
  null,
];
const POPUP_ANIM_OUT: ReadonlyArray<readonly [string, number] | null> = [
  ['mission_popup_screen_3', 1], ['mission_popup_screen_3', 0.5],
  null,
  ['mission_popup_screen_3', 1], ['mission_popup_screen_3', 0.5],
  ['mission_popup_screen_2', 1], ['mission_popup_screen_2', 0.5],
  ['mission_popup_screen_1', 1], ['mission_popup_screen_1', 0.5],
  null,
];

export class GameScene extends Phaser.Scene {
  private player!: Player;
  private transform!: TransformSystem;
  private keys!: Record<string, Phaser.Input.Keyboard.Key>;
  private stage: 1 | 2 = 1;
  private completed = new Set<string>();
  private mission: AlienDef | null = null;
  private badgesGot = 0;
  private bossActive = false;
  /** Boss 關期間（levelID=12 至離場）：左上計數不建置（class_HUD.new 1_73.ls），
   * 勝利序列期間亦不重現；bossBarShown：PLAY 中 Boss 控制器離開 IDLE
   * 才 showBossHealth（1_158.ls），WIN_GAME 不 hide、留到離場。 */
  private inBossLevel = false;
  private bossBarShown = false;
  // 用戶 2026-12-24 新增偏離原版：Boss 大廳遭遇戰進行中（終端機/Boss 門
  // 鎖定、Boss 血條顯示、BGM Boss 曲）；原版大廳無敵人，勿被還原洗掉
  private encounterActive = false;
  // 用戶 2026-12-24：ENCOUNTER! 順序在 CONTINUE TRAINING 之後（開場
  // continue 60f + countdown 結束才登場），此前 tryStart 一律延後
  private encounterNotBeforeFrame = 0;

  private terminals = new Map<string, Phaser.Physics.Arcade.Image>();
  /** core 共用物件群組（預留擴充）：敵人 / 蒐集物（勳章、卡片）/ 可破壞炸藥桶 */
  private enemies!: Phaser.Physics.Arcade.Group;
  private collectibles!: Phaser.Physics.Arcade.Group;
  private barrels!: Phaser.Physics.Arcade.StaticGroup;
  private shots!: Phaser.Physics.Arcade.Group;
  private enemyShots!: Phaser.Physics.Arcade.Group;
  /** 補血能量球（core-orb-heal）掉落群組 */
  private healOrbs!: Phaser.Physics.Arcade.Group;
  /** 出口人孔蓋（core-exit-manhole，地板層） */
  private exitManhole: Phaser.GameObjects.Image | null = null;
  private npcs: Phaser.GameObjects.Image[] = [];

  // 原版 HUD（600x400 基準座標，依 scale 比例換算）
  private countIcon!: Phaser.GameObjects.Image;
  private countDigits: Phaser.GameObjects.Image[] = [];
  private countUnit!: Phaser.GameObjects.Image;
  private bossLabel!: Phaser.GameObjects.Image;
  private playerShadow: Phaser.GameObjects.Image | null = null;
  private shadows: { owner: Phaser.GameObjects.GameObject; img: Phaser.GameObjects.Image }[] = [];
  private allFader: Phaser.GameObjects.Image | null = null;
  private waterOverlay: Phaser.GameObjects.Image | null = null;
  private projClock = 0; // 投射物+碰撞 30fps 步進累加器（單一時鐘逐幀交錯）
  private projSeq = 0; // 投射物生成序（原版 projectiles 清單 append 序）
  /** 非法地面變回死亡（1_158.ls）後， respawn 時切回小班 */
  private pendingBenRespawn = false;
  // queueAction pending（1_69.ls）：takeDamage 只登記 HIT/DEAD，下一次
  // 角色 update 才 setAction 啟動；來源在受害者 update 之後者延後一幀
  private pendingPlayerAction: 'hit' | 'dead' | null = null;
  private pendingPlayerDue = 0;
  private scoreTarget = 0;
  private scoreStart = 0;
  private scoreTicks = 0;
  private scoreClock = 0;
  private bossSegments: Phaser.GameObjects.Image[] = [];
  private bossRef: Enemy | null = null;
  private displayScore = 0;
  // 任務彈窗（class_HUDMissionPopup）
  private popupAlien: AlienDef | null = null;
  private popupAccept = true;
  private popupObjs: Phaser.GameObjects.GameObject[] = [];
  private popupBracket: Phaser.GameObjects.Image | null = null;
  private popupClosing = false;
  private popupInfoReady = false; // STATE_INFO 才 addListener（1_114.ls），OPEN 前 5 幀鍵盤無效
  // Flash popup 圖集 per-hero lazy load：同時只保留一位英雄圖集
  // （495x220 約 73 幀、解碼約 35MiB；十張全載約 350MiB，行動裝置易爆）。
  // 靠近終端機預載、開窗確保載入；遲到完成時把靜圖 fallback 換成動畫
  private flashPopupLoading = new Set<string>();
  private flashPopupAttempt = new Map<string, number>(); // id -> attempt 序號：舊 watchdog 不誤判新 attempt 逾時（create 不清、序號單調）
  private flashPopupWanted: string | null = null; // 最近請求的英雄，載入完成時非 wanted 者移除保峰值
  // popup addtexture once 的上一 attempt 清理函式（id -> off）：stall
  // 放行刻意保留 once 等遲到，但新 attempt 再註冊一組後舊者成永久
  // 孤兒、日後成功重複 onPopupFlashReady；新 attempt 註冊前 off 舊的
  // 無損（新 listener 掛同一事件，遲到抵達照樣接得到，第109輪）
  private flashPopupLateCleanup = new Map<string, () => void>();
  // ensureModeAMap/ensureFlashSheet addtexture once 上一 attempt 清理
  // （key -> off）：載入中離場 shutdown 清 loaderror、失敗無通知，
  // once 永久掛全域 TextureManager；新 attempt 註冊前 off 舊的無損
  private lateAddCleanup = new Map<string, () => void>();
  // stall 重試 orphan loaderror 清理：逾 25 秒新 attempt 註冊新 onErr
  // 前先 off 上一 attempt 的 onErr/filecomplete，否則成功路徑只 off
  // 當次、舊 onErr 常駐 loader 累積（同 key 再失敗多重觸發）
  private loadErrCleanup = new Map<string, () => void>();
  private popupFlashFallback: Phaser.GameObjects.Image | null = null;
  private popupFlashShown = false;
  private popupInfoBuilder: (() => void) | null = null; // 彈窗靜圖遲到補建（冪等，只補缺件）
  // 逐標記狀態機（class_MissionMarker 1_113.ls）：碰撞幀只設 touched、
  // IDLE->ACTIVE，下一幀 updateObjects 才開彈窗轉 INACTIVE；INACTIVE
  // 某幀 touched=0 才回 IDLE（離開範圍後再多一幀重新武裝）
  private markerLatch = new Map<string, {
    state: 'idle' | 'active' | 'inactive'; touched: boolean;
  }>();
  private msgTop: Phaser.GameObjects.Image | null = null;
  private msgBottom: Phaser.GameObjects.Image | null = null;
  private msgFlash: Phaser.GameObjects.Image | null = null;
  // 訊息橫幅 gameFrame 索引式（_messageStartFrame=gameFrame，1_320.ls）：
  // HUD 域與 gameFrame 凍結條件逐字相同（1_158.ls popup/載入停、CHANGE_LEVEL 照跑）
  private msgState: { startFrame: number; applied: number; apply: (frame: number) => void;
    name: string; topKey: string; bottomKey: string } | null = null;
  // 橫幅音效遲到待補播（Boot stall drain 期間 cache 缺席）：橫幅圖已可
  // 遲到升級，音效原直接遺失；expireFrame=gameFrame+橫幅總幀，過期
  // 清除不孤兒補播。cache 存在但聲道全滿照原版丟棄、不登記重試
  private pendingBannerSfx: { key: string; vol: number; expireFrame: number } | null = null;
  // 一次性長音效遲到待補播（第132輪）：game_win/death/lose/彈窗開關音
  // 原 cache 缺席即整段遺失（橫幅/BGM 已有 pending、其餘沒有）；以
  // mainFrame 計 expire（popup 期間 gameFrame 凍結、mainFrame 照跑），
  // 過期清除不孤兒補播；聲道全滿照原版丟棄、不登記
  private pendingSfx: { key: string; vol: number; pri: number; expireMain: number }[] = [];
  private pendingCountertickExpire = 0; // 密技/winTick countertick 缺檔 pending（第136輪，mainFrame 域）
  // 批次補步 lag（第121輪）：updateFxQueue 先把 fxFrame 推至批次末，
  // AI 才逐歩跑；步 step 啟動的 hit/attack fx 截止須 backdate
  // lag=steps-1-step，否則 animAge 已前進、busy/發射晚 lag 幀。
  // AI/碰撞步進迴圈內有效、其餘恆 0；fxAfter 中央減之（第125輪統一，
  // 涵蓋 playEffectFrames/damageBreakable/pickupBlink 同步間接排程），
  // aiBusyUntil/pendingDue/lastChoiceAt 另手動減（非 fxAfter）
  private stepLag = 0;
  // fx drain lag（第133輪）：drain 逐 fx 步執行回呼、stepLag 恆 0，
  // 但 gameFrame 已推至批次末，回呼在邏輯幀 S 寫入的 game 域錨點
  // （pendingDue/victory/lockInput/afterFrames）須減本批剩餘步數；
  // 與 stepLag 互斥（drain 時 stepLag=0、AI/碰撞步 fxDrainLag=0）
  private fxDrainLag = 0;
  // allFade 單一 allFadeDelta 覆寫（1_73.ls），同以 gameFrame 索引步進
  private allFade: { startFrame: number; frames: number; toBlack: boolean } | null = null;
  /** 原版狀態機鎖輸入（INTRO/COUNTDOWN/MISSION_COMPLETE 等，class_Game 1_158.ls） */
  private inputLockFrame = 0; // 以 gameFrame 計（原版 gameStateAt 計幀，無牆鐘）
  private findMoreMsgAt = 0;
  private hbSegments: Phaser.GameObjects.Image[] = [];
  private hbBandBg: Phaser.GameObjects.Image | null = null; // 遲到圖 lazy 補建（watchdog）
  private hbBandFg: Phaser.GameObjects.Image | null = null;
  private hbHealthText: Phaser.GameObjects.Image | null = null;
  private hbName!: Phaser.GameObjects.Image;
  private dialIcon!: Phaser.GameObjects.Image;
  private scoreDigits: Phaser.GameObjects.Image[] = [];
  private scoreCommas: Phaser.GameObjects.Image[] = [];
  private score = 0;
  private currentMap: MapDef = MAPS.lobby;
  private mapBg!: Phaser.GameObjects.Image;
  private tilemap: Phaser.Tilemaps.Tilemap | null = null;
  private tileLayers: Phaser.Tilemaps.TilemapLayer[] = [];
  private wallGroup!: Phaser.Physics.Arcade.StaticGroup;
  private obstacleGroup!: Phaser.Physics.Arcade.StaticGroup;
  private exitMarker!: Phaser.GameObjects.Text;
  private terminalLabels: Phaser.GameObjects.Image[] = [];
  private badgesPerMission = 10;
  private skillCd = 0;
  private attackQueued = false; // keydown-SPACE
  private padPrevX=false; private padPrevRT=false; private padPrevA=false; private padPrevB=false; private padVX=0; private padVY=0; private padAttack=false; // 手把：左搖桿移動/X變身/RT攻擊（用戶2026-12-25） 佇列至 update 輪詢點消費（1_76/1_89.ls）
  // 攻擊 action 世代：受擊/死亡中斷攻擊（ACTION_PRIORITY HIT3/DEAD6 > ATTACK2，
  // 1_158.ls；setAction 先 stop 舊 action 1_69.ls）時遞增，取消尚未觸發的 age 回呼
  private attackSeq = 0;
  private cheatInvuln = false; // HITPROOF combo（1_158.ls invulCombo）
  // 狀態序列世代：原版 setState 取代舊狀態，舊狀態的幀數事件不再觸發；
  // changeLevel 遞增，afterFrames 排程的舊序列（完成/勝利/倒數/彈窗確認）自動取消
  private stateSeq = 0;
  private winGameStarted = false; // WIN_GAME 已啟動（Boss 死亡序列不重入）
  private settlingMission: AlienDef | null = null; // MISSION_COMPLETE 結算中（WINNER 可重啟計時）
  private comboIndex = new Map<string, number>(); // class_KeyCombo index（1_75.ls）
  // 原版 gameFrame（tempo 30fps）：AI 決策/路徑重算以幀計（class_Game.gameFrame）
  private gameFrame = 0;
  private frameClock = 0;
  // main.frame 域（主迴圈幀，popup/載入畫面照跑，1_114/1_97.ls）與
  // afterFrames 雙域佇列：game 域隨 gameFrame 凍結、main 域全程推進
  private mainFrame = 0;
  private frameQueue: {
    due: number; domain: 'game' | 'main'; seq: number; order: number; fn: () => void;
  }[] = [];
  private queueOrder = 0;
  // main 域逐幀 ticker（score filmLoop/Flash/bracket 視覺，1_80.ls
  // screen.update）：每 mainFrame 步進一次，訂閱者回傳取消函式
  private mainTickers = new Set<() => void>();
  private aiClock = 0;
  // navigationGrid（class_Scene 1_92.ls）：半格解析度，loadOriginalLevel 建立
  private navGrid: number[][] | null = null;
  // 原版關卡（_level_layout_01~12）：tile 池渲染 + items 生成 + MAP_PASSABLE 碰撞
  private levelData: LevelData | null = null;
  private tilePoolBg: Phaser.GameObjects.Image[] = [];
  private tilePoolEdge: Phaser.GameObjects.Image[] = [];
  private tileOriginX = -999;
  private tileOriginY = -999;
  private levelObjects: Phaser.GameObjects.Image[] = [];
  private effectObjs: Phaser.GameObjects.GameObject[] = []; // class_Effect 清單
  private exitPos: [number, number] | null = null;
  private levelStartPos: [number, number] | null = null; // TILE_MAP_START（死亡重生起點）
  private objSeqCounter = 0; // objects 清單生成序（addObject 序，1_158.ls:953-960）
  private pendingCompleteMission = false; // endMission 只 setState，本幀碰撞跑完才結算
  private pendingStartBoss = false; // startMission 只 setState CHANGE_LEVEL，同上
  private bossDoorMsgAt = 0; // touchedAt（相對進關 gameFrame，1_133.ls）
  private levelStartFrame = 0; // 進關 gameFrame 基準（每關新 class_Game）
  // 串流生成（class_Game.update 1_158.ls:719-773）：spawnRect=drawRect(14x10)
  // inflate(4,4)=22x18 tile，與 prevSpawnRect 差分 spawn/despawn；
  // itemsState：default / broken（persistent 已破）/ void（敵人已生成、
  // 拾取物已撿、非 persistent 已破，永不重生）
  private streamItems: { tx: number; ty: number; code: number }[] = [];
  private streamState = new Map<string, 'default' | 'broken' | 'void'>();
  private streamObjs = new Map<string, Phaser.GameObjects.GameObject>();
  // 複合串流物件（任務標記牌/check/overlay、終點四燈）整組銷毀；
  // meta 供 despawn 時 unmarkFootprint / 清 markerLatch（1_158.ls removeObject）
  private streamGroups = new Map<string, Phaser.GameObjects.GameObject[]>();
  private streamMeta = new Map<string, {
    code: number; x: number; y: number; heroId?: string; seq: number;
  }>();
  private streamSeq = new Map<string, number>(); // streamKey -> objects 生成序
  // class_HUD health 初值 10（1_73.ls:36）：setHealth 只在 bucket 改變時重繪，
  // 20 格建置時全亮；進關血量落在 bucket=10 時維持全亮（原版怪癖照搬）
  private lastHealthBucket = 10;
  private lastBossBucket = 50; // bossHealth 初值 50 + setBossHealth(1.0)（1_73/1_158.ls）
  private prevSpawnRect: { l: number; t: number; r: number; b: number } | null = null;
  private musicEnabled = true; // g.musicEnabled（toggleMusic 1_158.ls）
  // AI 目標快照（1_64.ls:352-384 opponentCurrPos）：原版順序 controller->
  // AI->player，AI 決策看到玩家本幀移動前位置；update 移動前擷取
  private aiTargetX = 0;
  private aiTargetY = 0;
  // SCREEN_LOAD_LEVEL / SCREEN_LOAD_BOSS / SCREEN_WIN 全螢幕覆蓋（1_97/1_299/1_100.ls）
  private screenObjs: Phaser.GameObjects.GameObject[] = [];
  private screenWait: (() => void) | null = null;
  // GAMESTATE 分期（1_158.ls update）：settlePhase=MISSION_COMPLETE/WIN_GAME
  // （collisions/projectiles 照跑、敵人 queue READY、玩家 VICTORY）；
  // worldFrozen=CHANGE_LEVEL/載入/WIN 畫面（僅 HUD/畫面本身更新）
  private settlePhase = false;
  private worldFrozen = false;
  private changeLevelPhase = false; // CHANGE_LEVEL 淡出期（view/streaming 照跑，1_158.ls:715-773）
  // 世界子系統排程（effects/objects/敵人與玩家 action age 回呼）：以 30fps
  // 幀計，transformKey/popup/CHANGE_LEVEL/載入畫面期間不推進（1_158.ls
  // updateEffects/updateObjects/updateEnemies 守衛），取代 delayedCall/tween
  private fxFrame = 0;
  private fxClock = 0;
  private fxQueue: { at: number; fn: () => void; late?: boolean }[] = [];
  // fxFrame 手動切幀物件登記（能量球/相撲卡/出口燈/泡泡）：updateFxQueue
  // 每 fx 步依 fxFrame 套幀；銷毀者於套幀時 prune
  private fxAnimObjs = new Set<Phaser.GameObjects.Image>();
  /** 目前畫面是否為 SCREEN_WIN：nextScreen（1_100.ls）不淡出 music_intro，
   * 之後 Intro load 因 isPlaying 不重播、音樂跨畫面連續（1_96.ls） */
  private screenIsWin = false;
  private screenReady = false;
  private screenBracketUnsub: (() => void) | null = null;
  private screenBracketImg: Phaser.GameObjects.Image | null = null;
  // 載入/WIN 畫面 gui 靜圖遲到補建登記（screenWait 身分為世代 token）
  private lateScreen: { wait: (() => void) | null; key: string; build: () => void }[] = [];
  private suppressLateScreen = 0;
  private screenImgDepth = 0; // screenImg z-order 槽（遲到補建沿用原槽不蓋上層）
  // class_View（1_104.ls）：viewCenter 每幀朝 focus 移動差值的 1/4
  private viewCenter: [number, number] | null = null;
  // 串流生成首幀不可見（update 結尾 spawn、下一物件/敵人 update 幀才顯示，1_158.ls）
  private pendingReveal: Phaser.GameObjects.Image[] = [];
  // despawn 延遲：登記後下一個 !popup update 開頭才 kill（1_158.ls:303-310,1174-1176）
  private pendingDestroy = new Set<string>();
  // popup 期間 X 延遲佇列（1_158.ls:1659-1677,1766-1799）
  private pendingUntransform = false;
  private popupTransformKey = false;
  private pendingDeactivate = false;
  private pendingWheelRelease = false; // 輪盤按住中開彈窗、放開 X 被吞的延遲放開
  private popupQueueSeq = 0; // 彈窗 X 延遲佇列世代：密技跳關遞增使舊佇列失效
  private xPhysicallyDown = false; // popup 佇列執行時 X 是否仍按住
  // 事件型按鍵失焦 repeat 恢復（第134輪，比照第132輪 X）：Phaser 失焦
  // resetKeys 後按住回前景只送 repeat keydown，原 !e.repeat 擋死永不觸發
  // （Menu/彈窗方向/Space/Esc/Enter/密技）。physicallyDown 記錄實體按下、
  // 失焦清空，repeat 且未登記視為新按下（原版 KeyManager 失焦送 keyUp、
  // 回前景 0->1 重送）；正常長按已登記仍擋，連發語意不變。同一事件多
  // handler（方向+密技）以 WeakMap 快取結果防第二次誤判。
  private physicallyDown = new Set<string>();
  private freshPressCache = new WeakMap<KeyboardEvent, boolean>();
  // repeat 恢復只在失焦/hidden 清空後武裝（第135輪）：create 清空
  // 與失焦清空原無法區分，按住鍵跨場景（WIN 按住 Space 回 Menu）
  // 的 repeat 被誤判新按下自動跳頁；未武裝時 repeat 一律擋（第134
  // 輪前的安全行為），武裝後「repeat 且未登記」必然是 keydown 漏接
  private repeatRecoveryArmed = false;
  // 第136輪：武裝改限「失焦當下正按住的鍵」+回前景1秒窗。原武裝後
  // 永不失效，之後在別處按住鍵再點回遊戲，repeat 仍被誤判新按下
  // （彈窗 Enter/Esc、Space 攻擊、X 開輪盤）；失焦時沒按住的鍵不恢復
  private repeatRecoveryCodes = new Set<string>();
  private recoveryDeadline = 0; // 回前景時刻+1000ms；0=尚未回前景
  private repeatRecoveryOpen(code: string): boolean {
    if (!this.repeatRecoveryArmed || !this.repeatRecoveryCodes.has(code)) return false;
    if (!this.recoveryDeadline) this.recoveryDeadline = performance.now() + 1000;
    return performance.now() <= this.recoveryDeadline;
  }
  private freshPress(e: KeyboardEvent): boolean {
    const cached = this.freshPressCache.get(e);
    if (cached !== undefined) return cached;
    // IME 組字中亦登記實體按下：組字結束鍵仍按住時 repeat 不誤判
    const was = this.physicallyDown.has(e.code);
    this.physicallyDown.add(e.code);
    const fresh = !e.isComposing
      && (!e.repeat || (!was && this.repeatRecoveryOpen(e.code)));
    this.freshPressCache.set(e, fresh);
    return fresh;
  }
  private bgmUnlocked = false; // 瀏覽器自動播放：首次按鍵/載入畫面確認後才 startMusic
  private viewClock = 0;
  private posZListenersBound = false; // scene events shutdown 不清除，只綁一次
  private introRemoveHandler: (() => void) | null = null; // intro_anim 遲到移除常駐 listener（shutdown off）
  private playerClock = 0; // 玩家移動 30fps 邏輯幀累積器（moveBy 即時位移）

  constructor() {
    super('Game');
  }

  /**
   * Flash 圖集背景載入：ben_loading create 先載、win_screen 延後至
   * 全破/Boss；使用點（showLoadScreen/showWinScreen）再 ensure 一次——暫時性失敗/stall
   * 逾 25 秒後下次接受任務/WIN 即重試，不整場靜圖 fallback。exists/
   * flashStillLoading 守衛使重複呼叫安全（不重複 queue、不 spam）；
   * popup 十張改 per-hero lazy load（ensurePopupFlash）。
   */
  /**
   * 模式 A 整張地圖圖 lazy load（map-<id>，1600x1200 解碼約 7.3MiB）：
   * Boot 不再全載 13 張（preload 峰值約 95MiB、正常流程永不顯示），
   * loadMap 走模式 A（level JSON 缺檔/損壞、boss_aggregor、stage2）
   * 才 queue 本關一張；抵達前 mapBg 隱藏露背景色，onLateTexture
   * 入 cache 即補貼。失敗只警告、背景維持隱藏不崩潰，冷卻 25 秒後
   * update 自動重試（不整關無背景）；同時只保留本關一張不跨關累積。
   */
  private ensureModeAMap(id: string): void {
    const key = `map-${id}`;
    // 缺席時冷卻/in-flight 先查：update 在地圖圖缺席期間每步呼叫，
    // 先全掃約 1600 個 texture key 才查冷卻是每步 GC churn（淘汰
    // 已在首呼叫完成，冷卻期重掃無事可做）。已入 cache 時只由
    // loadMap 呼叫一次，淘汰照跑再 return：原 exists 先 return
    // 使遲到入 cache 的他關 map-* 永不被淘汰、跨關累積（第116輪）
    const exists = this.textures.exists(key);
    if (!exists) {
      const t = mapInFlight.get(key);
      if (t !== undefined && performance.now() - t <= FLASH_STALL_MS) return;
      const f = mapFailedAt.get(key);
      if (f !== undefined && performance.now() - f <= FLASH_STALL_MS) return;
    }
    // 只留本關一張（每張解碼約 7.3MiB，跨關累積十三張約 95MiB）：
    // 移除其他 map-* 前先隱藏 mapBg，避免顯示中紋理被抽走露棋盤
    for (const k of this.textures.getTextureKeys()) {
      if (k.startsWith('map-') && k !== key) {
        if (this.mapBg && this.mapBg.texture.key === k) this.mapBg.setVisible(false);
        this.textures.remove(k);
        mapInFlight.delete(k);
      }
    }
    if (exists) return;
    mapInFlight.set(key, performance.now());
    const onAdd = (): void => {
      mapInFlight.delete(key);
      mapFailedAt.delete(key); // 入 cache 即清舊冷卻，跨關淘汰後回來不被擋（第139輪）
      this.lateAddCleanup.delete(key);
      // 紋理經 drainBootPending 等其他路徑先入 cache、本 queue 檔案
      // 後到才 error 時，onErr 會誤寫 mapFailedAt 冷卻（圖被跨關淘汰
      // 後回來 25 秒無背景）；入 cache 即清 loaderror/filecomplete
      // 監聽（onErr/onComplete 下方宣告，addtexture 非同步觸發安全）
      this.load.off('loaderror', onErr);
      this.load.off(`filecomplete-image-${key}`, onComplete);
      this.loadErrCleanup.delete(key);
    };
    this.lateAddCleanup.get(key)?.(); // off 上一 attempt 殘留 once
    this.lateAddCleanup.set(key,
      () => this.textures.off(`addtexture-${key}`, onAdd));
    this.textures.once(`addtexture-${key}`, onAdd);
    const onComplete = (): void => {
      this.load.off('loaderror', onErr);
      this.loadErrCleanup.delete(key);
    };
    let myFile: Phaser.Loader.File | undefined;
    const onErr = (file: Phaser.Loader.File): void => {
      if (file.key !== key) return;
      if (myFile && file !== myFile) return; // 舊 attempt 遲到 error 不誤傷本 attempt
      this.load.off('loaderror', onErr);
      this.loadErrCleanup.delete(key);
      this.textures.off(`addtexture-${key}`, onAdd);
      this.lateAddCleanup.delete(key);
      // 失敗時 filecomplete once 永不觸發，不移除則每次重試多留一個孤兒
      this.load.off(`filecomplete-image-${key}`, onComplete);
      mapInFlight.delete(key);
      mapFailedAt.set(key, performance.now()); // 冷卻後 update 自動重試
      console.warn(`[GameScene] 模式 A 地圖圖載入失敗，已略過並使用 fallback：${key}`);
    };
    this.loadErrCleanup.get(key)?.(); // off 上一 attempt 殘留 onErr/filecomplete（stall 重試孤兒，第112輪補齊）
    this.loadErrCleanup.set(key, () => {
      this.load.off('loaderror', onErr);
      this.load.off(`filecomplete-image-${key}`, onComplete);
    });
    this.load.on('loaderror', onErr);
    // 成功路徑以單檔 filecomplete 移除 onErr：loader complete 是整批
    // 事件，同批其他檔案掛住時永不觸發、監聽殘留累積（evict 重 queue 後）
    this.load.once(`filecomplete-image-${key}`, onComplete);
    evictLoaderFile(this.load, 'image', key); // stall 掛住舊檔不擋重試
    this.load.image(key, mapTexturePath(id));
    myFile = queuedLoaderFile(this.load, 'image', key);
    this.load.start(); // 載入中呼叫為 no-op，queue 會接續處理新檔
  }

  private ensureFlashSheet(key: string, path: string, fw: number, fh: number): void {
    if (this.textures.exists(key) || flashStillLoading(key, false, this)) return;
    const failedAt = flashFailedAt.get(key);
    if (failedAt && performance.now() - failedAt <= 25000) return; // 失敗冷卻（同其他 ensure）
    const flashRec: { at: number; file?: Phaser.Loader.File } =
      { at: performance.now() };
    flashInFlight.set(key, flashRec);
    // 離場期間完成時 loader complete 已被 shutdown 清掉，靠全域
    // TextureManager addtexture 清 in-flight 記錄；失敗時移除永不
    // 觸發的 addtexture once，冷卻重試不累積 listener
    const onAdd = (): void => {
      flashInFlight.delete(key);
      flashFailedAt.delete(key);
      this.lateAddCleanup.delete(key);
      // 同 ensureModeAMap：其他路徑先入 cache 後本 queue 檔案 error
      // 不可殘留 onErr 誤判（onErr/onComplete 下方宣告，非同步安全）
      this.load.off('loaderror', onErr);
      this.load.off(`filecomplete-spritesheet-${key}`, onComplete);
      this.loadErrCleanup.delete(key);
    };
    this.lateAddCleanup.get(key)?.(); // off 上一 attempt 殘留 once
    this.lateAddCleanup.set(key,
      () => this.textures.off(`addtexture-${key}`, onAdd));
    this.textures.once(`addtexture-${key}`, onAdd);
    const onComplete = (): void => {
      this.load.off('loaderror', onErr);
      this.loadErrCleanup.delete(key);
    };
    let myFile: Phaser.Loader.File | undefined;
    const onErr = (file: Phaser.Loader.File): void => {
      if (file.key !== key) return;
      if (myFile && file !== myFile) return; // 舊 attempt 遲到 error 不誤傷本 attempt
      this.load.off('loaderror', onErr);
      this.loadErrCleanup.delete(key);
      this.textures.off(`addtexture-${key}`, onAdd);
      this.lateAddCleanup.delete(key);
      // 失敗時 filecomplete once 永不觸發，不移除則每次重試多留一個孤兒
      this.load.off(`filecomplete-spritesheet-${key}`, onComplete);
      flashInFlight.delete(key);
      flashFailedAt.set(key, performance.now());
      console.warn(`[GameScene] Flash 圖集載入失敗，已略過並使用 fallback：${key}`);
    };
    this.loadErrCleanup.get(key)?.(); // off 上一 attempt 殘留 onErr/filecomplete
    this.loadErrCleanup.set(key, () => {
      this.load.off('loaderror', onErr);
      this.load.off(`filecomplete-spritesheet-${key}`, onComplete);
    });
    this.load.on('loaderror', onErr);
    this.load.once(`filecomplete-spritesheet-${key}`, onComplete);
    evictLoaderFile(this.load, 'spritesheet', key); // stall 掛住舊檔不擋重試
    this.load.spritesheet(key, path, { frameWidth: fw, frameHeight: fh });
    myFile = queuedLoaderFile(this.load, 'spritesheet', key);
    flashRec.file = myFile; // flashStillLoading 判死用（第141輪）
    this.load.start(); // 載入中呼叫為 no-op，queue 會接續處理新檔
  }

  private ensureBenLoadingFlash(): void {
    this.ensureFlashSheet('flash-ben_loading', 'assets/flash/ben_loading.webp', 600, 241);
  }

  /** win_screen（600x250x23f，解碼約 14MiB）延後至全破/Boss 才背景載入，
   *  一般任務流程不常駐；showWinScreen 入口再 ensure 一次供失敗重試 */
  private ensureWinFlash(): void {
    this.ensureFlashSheet('flash-win_screen', 'assets/flash/win_screen.webp', 600, 250);
  }

  create(): void {
    // intro_anim 只在 Menu INTRO 頁用，進遊戲後移除釋放解碼約 33MiB
    // （回標題再進 INTRO 由 MenuScene lazy 重載、靜圖 fallback 先行）。
    // 重載請求未完就進遊戲時圖尚未入 cache：掛 addtexture，抵達時
    // 若仍在 Game 才移除（抵達時在 Menu 則保留供 INTRO 頁使用）
    if (this.textures.exists('flash-intro_anim')) {
      this.textures.remove('flash-intro_anim');
    }
    // exists 分支亦須 arm：Boot stall 時 intro 可能有重複 in-flight
    // （Boot 原檔＋Menu drain 再 queue 一份，evict 只踢本 loader），
    // 遲到副本在 Game 完成會重新入 cache，約 33MiB 整場常駐。
    // 須常駐 listener 而非 once：兩份都在 Game 抵達時 once 只擋
    // 第一份、第二份無人移除（第115輪，114輪 arm 殘餘情形）。
    // 抵達時在 Menu 由 isActive 守衛保留供 INTRO 頁，不誤刪；
    // shutdown off 防跨場累積（textures emitter 全域存活）
    if (!this.introRemoveHandler) {
      const onIntroAdd = (): void => {
        if (this.scene.isActive() && this.textures.exists('flash-intro_anim')) {
          this.textures.remove('flash-intro_anim');
        }
      };
      this.introRemoveHandler = onIntroAdd;
      this.textures.on('addtexture-flash-intro_anim', onIntroAdd);
      this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
        this.textures.off('addtexture-flash-intro_anim', onIntroAdd);
        if (this.introRemoveHandler === onIntroAdd) this.introRemoveHandler = null;
      });
    }
    // Boot stall 後 intro_anim 在 Menu drain 載入成功、玩家快速進
    // Game 時 bootPending 條目仍在：上方已移除紋理，750 幀 recheck
    // 冷卻屆滿會在 Game 內重新 queue 且常駐移除 listener 雖擋得住、
    // 保留、釋放設計失效。進 Game 先剔除該條目（回 Menu INTRO 由
    // ensureIntroFlash 重載，靜圖 fallback 先行）
    for (let i = bootPending.length - 1; i >= 0; i--) {
      if (bootPending[i].key === 'flash-intro_anim') bootPending.splice(i, 1);
    }
    this.ensureBenLoadingFlash(); // win_screen 延後至全破/Boss（ensureWinFlash）
    // Boot stall 丟棄素材背景 re-queue＋750 幀週期 recheck 直到清空
    // （涵蓋 Menu drain 後快速進 Game、Menu list 被 shutdown 丟棄，
    // 與 Game 內 drain 檔掛住 25 秒後 evict 重 queue）；正常流程恆空
    drainBootPending(this);
    // recheck 排程須在下方 mainFrame/frameQueue 重置之後，否則剛排的
    // 750 幀週期 recheck 會被重置清掉、整場永不重試（第100輪修復）
    // scene 重用重置：原版每進 SCREEN_GAME new class_Game（1_95.ls:20），
    // 累積陣列/Map/Set 與狀態旗標一律歸零，不殘留上一場參照。
    // 例外：musicEnabled 刻意不重置——原版 g.musicEnabled 只在
    // prepareMovie 設一次（1_111.ls:49），session 生命週期跨場保留，
    // 且 startMusic/Intro/WIN 音樂皆不查旗標（關音樂後照播怪癖照搬）
    this.bgmKey = ''; this.musicEventId = 0; this.bgmPending = false; this.introMusicPending = false; this.pendingCountertickExpire = 0; // 載入畫面不孤兒補播 tick（第136輪）
    this.settlePhase = false;
    this.worldFrozen = false;
    this.changeLevelPhase = false;
    this.pendingPlayerAction = null;
    this.fxQueue = [];
    this.fxAnimObjs.clear();
    this.tilePoolBg = []; this.tilePoolEdge = []; this.tileLayers = [];
    this.shadows = []; this.npcs = []; this.effectObjs = []; this.levelObjects = [];
    this.streamItems = []; this.streamState.clear(); this.streamObjs.clear();
    this.streamGroups.clear(); this.streamMeta.clear(); this.streamSeq.clear();
    this.prevSpawnRect = null; this.pendingCompleteMission = false; this.pendingStartBoss = false;
    this.pendingReveal = []; this.pendingDestroy.clear();
    this.terminals.clear(); this.terminalLabels = [];
    this.popupObjs = []; this.popupAlien = null; this.popupBracket = null;
    this.popupFlashFallback = null; this.popupFlashShown = false; this.popupInfoBuilder = null;
    // 載入中離場時 LoaderPlugin.shutdown 清掉 complete/loaderror 回呼，
    // Loading/Failed 若不重置該英雄圖集整 session 卡靜圖 fallback
    this.flashPopupLoading.clear(); // Failed 冷卻跨場景保留（模組層 flashPopupFailedAt）
    this.flashPopupWanted = null;
    this.popupClosing = false; this.popupInfoReady = false; this.markerLatch.clear();
    this.pendingUntransform = false; this.popupTransformKey = false;
    this.pendingDeactivate = false; this.pendingWheelRelease = false;
    this.xPhysicallyDown = false; this.physicallyDown.clear();
    this.repeatRecoveryArmed = false; this.repeatRecoveryCodes.clear(); this.recoveryDeadline = 0; // 跨場景按住的 repeat 不誤判（第135/136輪）
    this.screenObjs = []; this.screenWait = null; this.screenReady = false;
    this.screenIsWin = false; this.screenBracketUnsub = null; this.screenBracketImg = null; this.lateScreen = []; this.screenImgDepth = 0;
    this.hbSegments = []; this.scoreDigits = []; this.scoreCommas = [];
    this.hbBandBg = null; this.hbBandFg = null; this.hbHealthText = null; this.bgmPending = false;
    this.countDigits = []; this.bossSegments = []; this.bossRef = null;
    this.msgTop = null; this.msgBottom = null; this.msgFlash = null; this.msgState = null; this.allFade = null;
    this.pendingBannerSfx = null; // gameFrame 歸零，殘留 pending 會在開局孤兒補播（第122輪）
    this.pendingSfx = []; this.pendingCountertickExpire = 0; // 同上，mainFrame 歸零不孤兒補播（第132/136輪）
    this.mainTickers.clear();
    this.mission = null; this.badgesGot = 0; this.bossActive = false;
    this.inBossLevel = false; this.bossBarShown = false; this.encounterActive = false;
    this.completed = new Set(); this.score = 0;
    this.displayScore = 0; this.scoreTarget = 0; this.scoreStart = 0; this.scoreTicks = 0;
    this.comboIndex.clear(); this.cheatInvuln = false; this.winGameStarted = false;
    this.settlingMission = null;
    this.gameFrame = 0; this.frameClock = 0; this.aiClock = 0; this.fxFrame = 0;
    this.mainFrame = 0; this.frameQueue = []; this.queueOrder = 0;
    this.fxClock = 0; this.projClock = 0; this.scoreClock = 0;
    this.lastHealthBucket = 10; this.lastBossBucket = 50;
    this.levelData = null; this.navGrid = null; this.tilemap = null;
    this.tileOriginX = -999; this.tileOriginY = -999;
    this.exitPos = null; this.levelStartPos = null;
    this.bossDoorMsgAt = 0; this.findMoreMsgAt = 0; this.levelStartFrame = 0;
    this.inputLockFrame = 0; this.skillCd = 0; this.attackQueued = false; this.pendingBenRespawn = false;
    this.playerShadow = null; this.allFader = null; this.waterOverlay = null;
    this.exitManhole = null; this.viewCenter = null; this.viewClock = 0; this.playerClock = 0;
    this.stateSeq++; this.attackSeq++; // 取消上一場 afterFrames/attack age 回呼
    if (bootPending.length) {
      const recheck = (): void => {
        if (!bootPending.length) return;
        drainBootPending(this);
        if (bootPending.length) this.afterMainFrames(750, recheck, true);
      };
      this.afterMainFrames(750, recheck, true);
    }
    this.physics.world.setBounds(0, 0, WORLD_W, WORLD_H);
    // 地圖背景原圖 1600x1200 原尺寸不拉伸（覆蓋不同尺寸圖亦不拉伸）
    // map-* 改 lazy load（ensureModeAMap）非常駐，初始 key 不存在改
    // 占位隱藏，loadMap 模式 A 才 setTexture 顯示
    this.mapBg = this.add
      .image(WORLD_W / 2, WORLD_H / 2,
        this.textures.exists('map-lobby') ? 'map-lobby' : 'missing-placeholder')
      .setDepth(-1000).setVisible(this.textures.exists('map-lobby'));
    // 原版 tile 池：DRAW_WIDTH=14 / DRAW_HEIGHT=10（class_Scene 1_92.ls），
    // 背景層 + edges 層各一組，只畫攝影機範圍內的 tile，原尺寸 50x50。
    for (let i = 0; i < 14 * 10; i++) {
      this.tilePoolBg.push(
        this.add.image(0, 0, 'tile-game-0').setOrigin(0, 0).setDepth(-1000).setVisible(false),
      );
      this.tilePoolEdge.push(
        this.add.image(0, 0, 'tile-game-0').setOrigin(0, 0).setDepth(-999).setVisible(false),
      );
    }
    this.wallGroup = this.physics.add.staticGroup();
    this.obstacleGroup = this.physics.add.staticGroup();
    this.exitMarker = this.add
      .text(0, 0, 'EXIT', { fontSize: '18px', color: '#ffd76a', fontStyle: 'bold italic' })
      .setOrigin(0.5)
      .setDepth(5);

    this.enemies = this.physics.add.group();
    this.collectibles = this.physics.add.group();
    this.barrels = this.physics.add.staticGroup();
    this.shots = this.physics.add.group();
    this.enemyShots = this.physics.add.group();
    this.healOrbs = this.physics.add.group();

    this.player = new Player(this, WORLD_W / 2, 900);
    this.player.onMoveBy = (dx, dy) => {
      this.moveByChar(this.player, dx, dy, this.playerPassMask());
    };
    // 碰撞 / 重疊判定只在這裡註冊一次，不要在 update 每幀重複處理
    // 原版關卡牆面碰撞走 moveBy+collideWithGrid（1_70/1_92.ls），Arcade
    // collider 僅供無 navGrid 的舊迷宮 fallback
    const fallbackOnly = () => !this.levelData;
    this.physics.add.collider(this.player, this.wallGroup, undefined, fallbackOnly);
    this.physics.add.collider(this.player, this.obstacleGroup, undefined, fallbackOnly);
    this.physics.add.collider(this.player, this.barrels, undefined, fallbackOnly);
    this.physics.add.collider(this.enemies, this.wallGroup, undefined, fallbackOnly);
    this.physics.add.collider(this.enemies, this.obstacleGroup, undefined, fallbackOnly);
    this.physics.add.collider(this.shots, this.wallGroup, (shot) => shot.destroy());
    // 投射物命中可破壞木箱：子彈與木箱一起銷毀並觸發爆炸特效
    this.physics.add.overlap(this.shots, this.obstacleGroup, (shot, crate) => {
      shot.destroy();
      const c = crate as Phaser.Physics.Arcade.Image;
      this.playExplosion('object', c.x, c.y, 40); // 舊迷宮 fallback 木箱：ObjectExplosion posZ40
      c.destroy();
      this.score += 20;
    });
    this.physics.add.collider(this.enemyShots, this.wallGroup, (shot) => shot.destroy());
    // 投射物碰撞照原版 collide() 地面圓判定（updateProjectiles，1_158/1_333.ls），
    // 不用 Phaser sprite body overlap（sprite 在 posZ 高度、body 非地面圓）。
    // 拾取判定照原版 objects 迴圈（updateCollisions 1_158.ls:953-960），
    // 不用 Arcade overlap（physics 步在 scene update 前、位置差一幀）
    // 原版無 NPC（腳本/members 無 gwen/grandpa），不放占位 NPC。

    this.cameras.main.setBounds(0, 0, WORLD_W, WORLD_H);
    // 攝影機照 class_View（1_104.ls）手動更新（見 updateView），不用 startFollow：
    // VIEW_SCROLL_RECT 在 600x400 下收斂為中心點 (300,200)，focus 恆被拉回中心。

    this.transform = new TransformSystem(
      this,
      () => this.roster(),
      (form) => {
        // spawnPlayer（1_158.ls）：型態立即切換，任務關亦同（原 mission 守衛
        // 導致任務中 player.form 未切換、影格/攻擊型態錯誤）；變身序列影格
        // 由 TransformSystem 以 external frame 覆蓋播放
        this.attackSeq++; // TRANSFORM(5) 中斷 ATTACK(2)，取消未觸發 age 回呼
        this.pendingPlayerAction = null; // TRANSFORM 直接 setAction，pending HIT 優先權不足被丟棄（1_69.ls）
        this.player.setForm(form);
      },
      () => this.player, // 變身綠光時玩家同步亮綠色閃爍
    );
    this.transform.getGameFrame = () => this.gameFrame; // omnitrix age 錨定（1_147.ls）
    this.transform.onOneShotSfx = (k, v, p, e) => this.playOneShotSfx(k, v, p, e); // 第134輪
    this.player.getGameFrame = () => this.gameFrame; // 序列 startFrame 錨定（1_69.ls actionStartAt）
    // transformPlayer（1_158.ls）：變回小班時地面非 #normal -> 死亡而非變回
    this.transform.onIllegalUntransform = () => {
      // CHANGE_LEVEL 淡出期（彈窗 accept 後延遲變回佇列在此執行）不判
      // 非法地面死亡：變回序列反正被 load screen cancel，死亡排程卻會
      // 以新 stateSeq 排進任務（BGM 淡出不重播、missionfail 橫幅、
      // pendingBenRespawn 跨關使鎖定任務重生變回小班無法再變身）
      if (this.worldFrozen || this.changeLevelPhase) return false;
      // transformPlayer 當下現算 getGroundType(player.pos)（1_158.ls:778），
      // 不讀 update 開頭快取：pending HIT 後退/敵人推擠可在快取後跨入
      // AIR/PHASE 格，快取仍 normal 會讓小班變回站在非法地面上
      const gt = this.navGrid
        ? getGroundType(this.navGrid, this.player.x, this.player.y) : 'normal';
      if (gt === 'normal') return false;
      this.pendingBenRespawn = true;
      this.player.hp = 1; // hurtPlayer 以 hp<=0 進死亡流程（setHealth(0) 等效）
      const cheat = this.cheatInvuln;
      this.cheatInvuln = false; // 原版 setHealth(0) 不受 HITPROOF 影響
      // setHealth(0)+setAction(DEAD) 同幀立即啟動（1_158.ls:779-783），
      // 不走 queueAction 延後 1 幀（pending HIT 消費後 hit 不多渲染 1 幀）
      this.hurtPlayer(1, undefined, 0);
      this.cheatInvuln = cheat;
      return true;
    };
    // posZ 視覺偏移（class_Actor.paint 1_62.ls：loc = pos - posZ）：以 origin
    // 偏移呈現、不動物理位置。PRE_UPDATE（物理 UPDATE 之前）還原 origin，
    // POST_UPDATE（物理 postUpdate 之後、render 之前）套用浮動偏移。
    if (!this.posZListenersBound) {
      this.posZListenersBound = true;
      this.events.on(Phaser.Scenes.Events.PRE_UPDATE, () => {
        this.player?.applyFrameOrigin();
        this.enemies?.getChildren().forEach((o) =>
          this.setFrameOrigin(o as Phaser.GameObjects.Image));
      });
      this.events.on(Phaser.Scenes.Events.POST_UPDATE, () => { this.applyPosZ(); if (this.transform?.greenBgVisible) this.player?.setDepth(9052); }); // 蹲姿漏幀修復:POST_UPDATE後確保玩家在綠光之上
    }
    this.cameras.main.roundPixels = true; // Director loc 整數座標，tile 邊界不閃爍

    const kb = this.input.keyboard!;
    this.keys = kb.addKeys('W,A,S,D,UP,DOWN,LEFT,RIGHT,SPACE,X') as Record<string, Phaser.Input.Keyboard.Key>;
    kb.on('keydown-X', (event: KeyboardEvent) => {
      if (event.isComposing) { this.xPhysicallyDown = true; return; } // IME 組字不驅動遊戲、登記實體按下
      // 失焦 onBlur 視同放開 X（xPhysicallyDown=false）後仍按住回前景：
      // 瀏覽器只送 repeat keydown，原直接 return 致輪盤不重開、須放開
      // 重按（方向鍵/Space 輪詢 isDown 會自動恢復、原版 KeyManager
      // 失焦送 keyUp 後見按下即新 0->1）；repeat 且未登記按下視為新按下
      const wasDown = this.xPhysicallyDown;
      this.xPhysicallyDown = true;
      if (event.repeat && (wasDown || !this.repeatRecoveryOpen('KeyX'))) return;
      if (this.popupAlien) {
        // popup 期間 X 只登記延遲佇列，不動畫面/音效（1_158.ls:1659-1677）：
        // 外星人 transformPlayerToID=CHAR_BEN 待執行；小班 transformKey=1 待 Activate。
        // 守衛比照現行 onXDown：PLAY（!inputLocked）、player not busy、levelID 1/12（!locked）
        if (!this.inputLocked() && !this.player.busy
          && !this.transform.locked && !this.transform.busy) {
          // pending DEAD 不登記變回（DEAD 6 最高優先，關閉後死亡照常；
          // 原版 transformPlayer 延遲至幀末、pending 先消費，致命傷
          // 不可被 X 抹消）；pending HIT 照登記，執行前先消費（見
          // closeMissionPopup）
          if (this.transform.transformed) {
            if (this.pendingPlayerAction !== 'dead') this.pendingUntransform = true;
          } else this.popupTransformKey = true;
        }
        return;
      }
      if (!this.inputLocked()) {
        // 外星人按 X 變回：原版只設 transformPlayerToID、下一幀末才
        // transformPlayer（1_158.ls:706-707），pending HIT 先消費播
        // age1（後退一步+黑剪影）才被變回截斷，現行同步變回須先
        // 強制消費；pending DEAD 先消費並中止變回（防 hp<=0 小班
        // 可操作續命；原版該路徑近乎軟鎖，屬防呆偏離）
        if (this.transform.transformed && this.pendingPlayerAction
          && !this.transform.locked && !this.transform.busy && !this.player.busy) {
          // 消費前先確認可變回（任務 locked/busy 時 X 原本無效，不可
          // 提前啟動 pending）；消費 HIT 會 setBusy，須 forceUntransform
          // 繞 busy，否則 onXDown 被自己剛設的 busy 擋下、變回不發生
          const dead = this.pendingPlayerAction === 'dead';
          this.consumePlayerPending(true);
          if (!dead) this.transform.forceUntransform();
          return;
        }
        this.transform.onXDown(this.time.now);
      }
    });
    kb.on('keyup-X', () => {
      this.xPhysicallyDown = false;
      if (this.popupAlien) {
        // popup 內放開 X：transformKey 清除、deactivate 延遲到 popup 關閉後（1_158.ls:1766-1799）
        if (this.popupTransformKey) {
          this.popupTransformKey = false;
          this.pendingDeactivate = true;
        } else if (this.transform.wheelHeld) {
          // 輪盤按住中彈窗開啟（現行 marker 路徑不可達、防線）：放開 X
          // 不可被吞，延遲至關窗執行，否則 ROTATE 永續旋轉鎖定玩家
          this.pendingWheelRelease = true;
        }
        return;
      }
      // 非 PLAY（CHANGE_LEVEL 淡出/載入/WIN）放開 X 無效（1_158.ls:1769-1771）
      if (this.worldFrozen || this.screenWait) return;
      // pending DEAD 消費前放開 X 選中：DEAD(6)>TRANSFORM(5)，先消費
      // （含 cancelWheelForDeath）再中止選中，否則 beginTransform 清
      // pending、hp<=0 外星人續命且能量永不到期（1_158.ls:60-62）
      if (this.pendingPlayerAction === 'dead' && this.transform.wheelHeld
        && this.transform.hasSelection) {
        this.consumePlayerPending(true);
        return;
      }
      this.transform.onXUp(this.time.now);
    });
    // 視窗失焦：原版 KeyManager 輪詢失焦送 keyUp（1_77.ls:72-84），輪盤按住中視同放開 X
    const onBlur = () => { this.repeatRecoveryCodes = new Set(this.physicallyDown);
      if (this.xPhysicallyDown) this.repeatRecoveryCodes.add('KeyX');
      this.xPhysicallyDown = false; this.physicallyDown.clear(); this.attackQueued = false;
      this.repeatRecoveryArmed = true; this.recoveryDeadline = 0; // 失焦/hidden 清空後 repeat 恢復武裝（第135/136輪）
      kb.resetKeys(); // HIDDEN 路徑 Phaser 不 resetKeys（只掛 BLUR），補上防方向/Space 卡住；BLUR 時冪等
      // popup 內按住 X 失焦：KeyManager 失焦送 keyUp（1_77.ls），比照 keyup-X
      // 把 transformKey 轉 pendingDeactivate，關窗 accept 不誤 forceActivate
      if (this.popupAlien && this.popupTransformKey) {
        this.popupTransformKey = false; this.pendingDeactivate = true;
      }
      if (this.popupAlien && this.transform?.wheelHeld) {
        // 比照 keyup-X：彈窗後不直接選中變身，延遲關窗放開輪盤
        this.pendingWheelRelease = true;
      } else if (this.transform?.wheelHeld && !this.worldFrozen && !this.screenWait) {
        if (this.pendingPlayerAction === 'dead' && this.transform.hasSelection) this.consumePlayerPending(true);
        else this.transform.onXUp(this.time.now);
      } };
    this.game.events.on(Phaser.Core.Events.BLUR, onBlur);
    // 切分頁不送 window blur、Phaser 只 emit HIDDEN（第135輪）：按住
    // X/方向/Space 切走再放開，keyup 不送達隱藏分頁，殘留 true 致
    // 輪盤續轉/自動走/連打；hidden 視同失焦送 keyUp（1_77.ls）
    this.game.events.on(Phaser.Core.Events.HIDDEN, onBlur);
    const onFocus = () => { if (this.repeatRecoveryArmed && !this.recoveryDeadline)
      this.recoveryDeadline = performance.now() + 1000; }; // 恢復窗起算（第136輪）
    this.game.events.on(Phaser.Core.Events.FOCUS, onFocus);
    this.game.events.on(Phaser.Core.Events.VISIBLE, onFocus);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.game.events.off(Phaser.Core.Events.BLUR, onBlur);
      this.game.events.off(Phaser.Core.Events.HIDDEN, onBlur);
      this.game.events.off(Phaser.Core.Events.FOCUS, onFocus);
      this.game.events.off(Phaser.Core.Events.VISIBLE, onFocus);
    });
    kb.on('keyup', (e: KeyboardEvent) => this.physicallyDown.delete(e.code));
    // KeyManager 0->1 才送 keyDown（1_77.ls）：長按不重送，彈窗 toggle/輪盤
    // 手動切換不被 OS 連發速率翻轉；IME 組字同理忽略
    const dirKey = (dir: -1 | 1) => (e: KeyboardEvent) => {
      if (this.freshPress(e)) this.onLeftRight(dir);
    };
    kb.on('keydown-LEFT', dirKey(-1));
    kb.on('keydown-A', dirKey(-1));
    kb.on('keydown-RIGHT', dirKey(1));
    kb.on('keydown-D', dirKey(1));
    // 彈窗 moveSelection（1_114.ls）：UP/DOWN 同 LEFT 語意（ACCEPT->CANCEL、
    // CANCEL->ACCEPT）；非彈窗時方向鍵由 update 輪詢移動，不在此處理
    kb.on('keydown-UP', (e: KeyboardEvent) => {
      if (this.freshPress(e) && this.popupAlien) this.onLeftRight(-1);
    });
    kb.on('keydown-DOWN', (e: KeyboardEvent) => {
      if (this.freshPress(e) && this.popupAlien) this.onLeftRight(-1);
    });
    // WASD 移動玩家彈窗切換對稱（CONTROLS 圖明示 WASD，A/D 已綁、W/S 補齊）
    kb.on('keydown-W', (e: KeyboardEvent) => {
      if (this.freshPress(e) && this.popupAlien) this.onLeftRight(-1);
    });
    kb.on('keydown-S', (e: KeyboardEvent) => {
      if (this.freshPress(e) && this.popupAlien) this.onLeftRight(-1);
    });
    kb.on('keydown-SPACE', (event: KeyboardEvent) => {
      if (!this.freshPress(event)) return; // 連發由 update 輪詢（1_76/1_89.ls）；失焦 repeat 恢復第134輪
      if (this.screenWait) {
        // SCREEN_LOAD_*/WIN：WAIT 狀態才可 Space（1_97/1_299/1_100.ls keyMgr_keyDown）
        if (this.screenReady) this.advanceScreen();
        return;
      }
      if (this.popupAlien) {
        if (this.popupInfoReady) this.confirmPopup();
        return;
      }
      this.attackQueued = true; // 不在事件時刻直達，update 輪詢點啟動（1_89.ls controller 位置）
    });
    kb.on('keydown-ESC', (e: KeyboardEvent) => {
      if (this.freshPress(e) && this.popupAlien && this.popupInfoReady) this.confirmPopup(false); // repeat 不取消（第133輪）；失焦恢復第134輪 // Esc = button_Cancel（1_114.ls）
    });
    kb.on('keydown-ENTER', (e: KeyboardEvent) => {
      // 用戶 2026-12-21 新增：Enter 與 Space 同為 popup 確認（原版只有 Space）
      if (this.freshPress(e) && this.popupAlien && this.popupInfoReady) this.confirmPopup();
    });
    // 音效開關按鈕（button_sound_on/off，1_44.ls mouseDown -> game.toggleMusic）：
    // 按鈕圖未匯出（見缺檔清單），先以右上角點擊區接同一 toggleMusic 邏輯。
    // 不用 M 鍵：原版 M 是 MAPxx 密技組合鍵的一部分（1_158.ls），且原版開關為滑鼠按鈕。
    kb.on('keydown', (e: KeyboardEvent) => { if (this.freshPress(e)) this.checkCombos(e); });
    this.input.on('pointerdown', (ptr: Phaser.Input.Pointer) => {
      // Director mouseDown 只認左鍵（1_44.ls）；載入/WIN 畫面 Game/HUD 已銷毀、
      // 無按鈕可按（1_158.ls），screenWait 期間不觸發
      if (ptr.button !== 0 || this.screenWait) return;
      if (ptr.x > this.scale.width - 48 && ptr.y < 48) this.toggleMusic();
    });

    // session 狀態（prepareMovie 1_111.ls：load 只在開機一次，之後 g.points/
    // missionCompleted 為 session 權威值，回標題再進不重讀 pref）
    const sess = getSession();
    this.completed = new Set(sess.completed);
    this.score = sess.points;
    this.displayScore = sess.points;
    this.scoreTarget = sess.points;
    this.stage = sess.stage;
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () =>
      syncSession(this.completed, this.score, this.stage));
    // BGM 解鎖（瀏覽器自動播放限制）：經選單手勢進來 AudioContext 已解鎖，
    // INTRO init 立即 startMusic（1_158.ls）；未解鎖時首次按鍵/點擊補播
    // 「目前地圖」的 BGM（bgmKey 已由 loadMap 決定，不無條件切回大廳曲）
    this.bgmUnlocked = !this.sound.locked;
    const unlockBgm = () => {
      if (this.bgmUnlocked) return;
      this.bgmUnlocked = true;
      // 首次手勢若是點右上角音樂開關（toggle listener 先跑、已切為關閉），
      // 不得補播，否則「按了關閉卻開始播」；之後 toggle 開啟走 force 重播
      if (!this.musicEnabled) return;
      if (this.bgmKey) this.playBgm(this.bgmKey);
      else this.playBgm('music_bg3');
    };
    this.input.keyboard!.once('keydown', unlockBgm);
    this.input.once('pointerdown', unlockBgm);
    this.buildTerminals();
    // 主大廳不放敵人：敵人只在任務與 Boss 戰出現

    this.buildTopHud();
    this.ensureBlankTexture();
    // Boot watchdog 遲到圖入 cache：tile 池同 origin 不重排會維持 fallback/
    // 隱藏直到鏡頭跨格。遲到圖到達時失效 tile origin；fx 切幀物件
    // 當幀幀圖若剛抵達立即重套（凍結期 fxFrame 不推進亦即時換真幀）
    const onLateTexture = (key: string) => {
      if (key === 'blank-1px') return; // ensureBlankTexture 內 generateTexture 防遞迴
      this.tileOriginX = -999; this.tileOriginY = -999;
      if (key.startsWith('energy_') || key.startsWith('obj-card_')
        || key.startsWith('obj-finish_light_') || key.startsWith('obj-bubble_')) {
        for (const o of this.fxAnimObjs) if (o.active) this.applyFxAnimFrame(o);
      }
      // 以下皆 spawn/建置當下 exists 判定、遲到不補刷的常駐物件：
      // 血條格只在 bucket 改變時重繪，遲到圖到達強制重繪（-999 必不等）
      if (key === 'omn_healthbar_on' || key === 'omn_healthbar_off'
        || key === 'hb-segment-full' || key === 'hb-segment-empty') {
        this.lastHealthBucket = -999;
      }
      // 常駐燈只在 setState 呼叫 updateLiteOpen，IDLE 期間遲到不亮
      if (key.includes('_lite_open_')) this.transform?.refreshLiteOpen();
      // 變身綠光底圖遲到：輪盤按住期間占位矩形即時升級（第120輪）
      if (key === 'core-transform-bg') this.transform?.refreshGreenBgLate();
      this.player?.refreshExternalFrame(key); // 輪盤蹲姿影格遲到補套
      if (key === 'hud_fader_black') this.ensureAllFader(); // 淡幕物件先建好，進行中 allFade 由 updateHudTimers 套 alpha
      // HUD 橫幅 ingame/white_flash 遲到：占位物件就地換真圖（僅 blank
      // 占位者，go bigGO 交替期不誤貼；bosslocked 換圖須重套 displaySize）
      if ((key.startsWith('ingame_') || key === 'white_flash') && this.msgState) {
        const swapMsg = (img: Phaser.GameObjects.Image | null, k: string) => {
          if (!img?.active || img.texture.key !== 'blank-1px') return;
          img.setTexture(k).setScale(1, 1).setVisible(true); // go 期 apply 曾因缺圖設 invisible
          const r = GameScene.MSG_REG[k];
          if (r) img.setOrigin(r[0], r[1]);
          if (this.msgState?.name === 'bosslocked' && k !== 'white_flash') {
            img.setDisplaySize(277, 11).setOrigin(241 / 432, 5 / 11);
          }
        };
        if (key === this.msgState.topKey) swapMsg(this.msgTop, key);
        if (key === this.msgState.bottomKey) swapMsg(this.msgBottom, key);
        if (key === 'white_flash' && this.msgFlash?.active
          && this.msgFlash.texture.key === 'blank-1px') {
          this.msgFlash.setTexture(key).setScale(1, 1).setOrigin(0.5, 0.5);
        }
        // go/bigGO 遲到：重套當幀 apply 立即恢復可見/正確圖，不等下一幀
        // （apply 為位置/alpha/visible 純設定，同幀重跑冪等；第120輪）
        if (this.msgState.name === 'go'
          && (key === this.msgState.topKey || key === this.msgState.bottomKey
            || key === 'ingame_bigGO_top' || key === 'ingame_bigGO_bottom'
            || key === 'white_flash')) {
          this.msgState.apply(this.msgState.applied);
        }
      }
      // 模式 A 整張地圖圖遲到：目前地圖即補上；非本關/原版關期間
      // 抵達者直接移除，不跨關常駐約 7.3MiB（第116輪；重進該關
      // ensureModeAMap 重 queue、遲到補貼既有路徑）
      if (key.startsWith('map-')) {
        if (!this.levelData && key === `map-${this.currentMap.id}`) {
          this.mapBg.setTexture(key).setVisible(true);
        } else {
          if (this.mapBg && this.mapBg.texture.key === key) this.mapBg.setVisible(false);
          this.textures.remove(key);
          mapInFlight.delete(key);
        }
      }
      // 大鋼牙關水下藍幕遲到：本關即補建（loadMap 同參數）
      if (key === 'water_overlay' && LEVEL_BY_MAP[this.currentMap.id] === 7) {
        if (!this.waterOverlay) {
          this.waterOverlay = this.add.image(300, 200, 'water_overlay')
            .setDisplaySize(600, 400).setAlpha(0.2).setScrollFactor(0).setDepth(9000);
        }
        this.waterOverlay.setVisible(true);
      }
      // 任務標記底座遲到：已 spawn 的 term 補貼圖顯示（功能本就不受影響）
      // 僅原版大廳（levelData 非空）底座：模式 A 大廳 terminal 是
      // core-terminal＋tint/origin(0.5,1)，不可換成底座圖
      // 水下泡泡等裝飾物生成當下缺圖直接跳過、無物件登記，遲到圖到達
      // 後差分不會重觸發（玩家停在 spawnRect 內整段缺席）：掃目前 rect
      // 內 state=default 且無登記的 decorative 項目補 spawn（不可把
      // prevSpawnRect 設 null 強制差分，會重複 spawn 全部項目）
      if (key.startsWith('obj-bubble_') && this.levelData && this.prevSpawnRect) {
        const rect = this.prevSpawnRect;
        for (const it of this.streamItems) {
          const k = `${it.tx},${it.ty}`;
          if (this.streamState.get(k) !== 'default') continue;
          if (it.tx < rect.l || it.tx > rect.r || it.ty < rect.t || it.ty > rect.b) continue;
          if (this.streamObjs.has(k) || this.streamMeta.has(k)
            || this.streamGroups.has(k) || this.pendingDestroy.has(k)) continue;
          const def = (BREAKABLES[this.levelData.tileset] ?? {})[it.code];
          if (def?.decorative && this.textures.exists(def.key)) {
            this.spawnStreamItem(it.tx, it.ty, it.code, 'default');
          }
        }
      }
      if (key === 'obj-mission_marker' && this.levelData
        && this.currentMap.id === 'lobby') {
        for (const t of this.terminals.values()) {
          if (t.active && !t.getData('pendingDestroy')) {
            t.setTexture(key).setVisible(true);
          }
        }
      }
      // 串流複合物件（終點燈/英雄牌/check/overlay/Boss 門/mission_hole）
      // 生成當下缺圖整段缺席：只補缺件（見 repairLateStreamComposite）
      this.repairLateStreamComposite(key);
      // 串流/模式 A 占位物件（相撲卡/能量球/可破壞物/勳章/桶/木箱）
      // 生成當下缺圖以占位圖生成：遲到圖到達就地換真圖（見該函式）
      this.repairLateStreamPlaceholders(key);
      // 敵人/Boss/拾取物影子生成當下缺圖無登記整場無影子：attachShadow
      // 已登記 shadowW，遲到圖到達掃現存單位補建
      if (key === 'obj-shadow_round') {
        for (const grp of [this.enemies, this.collectibles, this.healOrbs]) {
          grp?.getChildren().forEach((o) => {
            const img = o as Phaser.GameObjects.Image;
            const w = img.getData?.('shadowW') as number | undefined;
            // pickedUp 閃爍中/pendingDestroy 不補影子（本體隱藏幀影子獨自浮現）
            if (img.active && w && !img.getData('shadowImg')
              && !img.getData('pickedUp') && !img.getData('pendingDestroy')) {
              this.attachShadow(img, w);
            }
          });
        }
      }
      // 模式 A 大廳 terminal 本體/名稱標籤遲到補貼補建（勿重呼
      // buildTerminals：原版大廳會誤銷毀標記底座；origin/tint 已就位）
      if (key === 'core-terminal' && !this.levelData
        && this.currentMap.id === 'lobby') {
        for (const t of this.terminals.values()) {
          if (t.texture.key === 'terminal') t.setTexture('core-terminal');
        }
      }
      if (key.startsWith('omn_text_') && !this.levelData
        && this.currentMap.id === 'lobby') {
        const id = key.slice('omn_text_'.length);
        const term = this.terminals.get(id === 'ripjaws' ? 'ripjaw' : id);
        if (term && !this.terminalLabels.some((l) => l.x === term.x)) {
          this.terminalLabels.push(
            this.add.image(term.x, 318, key).setOrigin(0.5, 0).setDepth(301));
        }
      }
      // 模式 A 任務關出口人孔蓋遲到補建（loadMap 同參數）
      if (key === 'core-exit-manhole' && !this.levelData
        && this.currentMap.id !== 'lobby') {
        if (!this.exitManhole) {
          this.exitManhole = this.add.image(0, 0, 'core-exit-manhole')
            .setOrigin(0.5, 0.5).setDepth(-500);
        }
        this.exitManhole
          .setPosition(this.currentMap.exit[0], this.currentMap.exit[1])
          .setVisible(true);
      }
      // 錶面 badge 綠圓占位/缺圖隱藏：目前錶面圖遲到抵達補上
      // （不可見時 TransformSystem 內守衛不誤顯示）
      if (/^omn_(small|large|green|red|text)_/.test(key)) {
        this.transform?.refreshBadgeLate(key);
        this.transform?.refreshSelectionLate(key);
      }
      // 飛行中投射物占位圖遲到換真圖（生成當下登記 lateKey；已 kill
      // 者次幀銷毀不換、勿 refreshBody 重啟 body；第122輪）
      if (key.endsWith('_projectile') || key === 'enemy_bullet_05') {
        for (const grp of [this.shots, this.enemyShots]) {
          grp?.getChildren().forEach((o) => {
            const shot = o as Phaser.Physics.Arcade.Image;
            if (!shot.active || shot.getData('lateKey') !== key
              || shot.getData('projAlive') === false
              || shot.texture.key === key) return;
            shot.setData('lateKey', undefined);
            shot.setTexture(key).setScale(1, 1);
            if (key === 'enemy_bullet_05') {
              shot.setOrigin(shot.flipX ? 11 / 62 : 51 / 62, 0.5);
            } else {
              const reg = FRAME_REG[key] ?? EFFECT_REG[key];
              if (reg) shot.setOrigin(shot.flipX ? 1 - reg[0] : reg[0], reg[1]);
              else shot.setOrigin(0.5, 0.5);
            }
            shot.refreshBody();
          });
        }
      }
      // 任務彈窗靜圖（bg/按鈕/bracket）遲到補建缺件；closing 後不復活
      if (key.startsWith('mission_popup_') && this.popupAlien
        && this.popupInfoReady && !this.popupClosing) {
        this.popupInfoBuilder?.();
      }
      // 彈窗 fallback 英雄圖占位遲到換真圖（Flash 已顯示則不碰）
      if (this.popupAlien && this.popupFlashFallback?.active
        && !this.popupFlashShown
        && this.popupFlashFallback.texture.key === 'missing-placeholder'
        && (key === `omn_large_${this.popupAlien.id}`
          || (this.popupAlien.id === 'diamondhead' && key === 'diamondhead_r_ready'))) {
        const fb = this.popupFlashFallback;
        fb.setTexture(key);
        const f = this.textures.getFrame(key);
        if (f && f.width > 0) {
          fb.setOrigin(Math.floor(f.width / 2) / f.width, Math.floor(f.height / 2) / f.height);
        }
      }
      // 載入/WIN 畫面 gui 靜圖與 Flash 圖集遲到補建（世代=screenWait
      // 身分；ben_loading/win_screen 遲到換圖第109輪，popup/INTRO
      // 已有、此二處為僅剩缺口，WIN/WAIT 畫面無限停留等按鍵）
      if ((key.startsWith('gui-') || key.startsWith('flash-')) && this.screenWait) {
        const due = this.lateScreen.filter((e) => e.key === key && e.wait === this.screenWait);
        this.lateScreen = this.lateScreen.filter((e) => !due.includes(e));
        due.forEach((e) => e.build());
      }
    };
    this.textures.on('addtexture', onLateTexture);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN,
      () => this.textures.off('addtexture', onLateTexture));
    // 玩家影子（class_Character 1_69.ls + class_Shadow 1_101.ls：ROUND、寬=CHAR_SIZE*2、
    // 高=寬*VERTICAL_SCALAR*0.75、blend 15、SPRITE_LOCZ_SHADOWS）
    this.playerShadow = this.makeShadow(40);
    // 全畫面淡入（class_HUD fadeAllFromBlack，GAMESTATE_INTRO 20 幀，1_158/1_73.ls）
    this.ensureAllFader();
    const hbCfg = (this.cache.json.get('healthbar-config') ?? {}) as { maxHp?: unknown };
    // 缺檔/損壞/非正數視同缺檔：原版 maxHp=100（敵彈固定傷害 10，fallback
    // 不可讓玩家兩發即死，安全 fallback 原則）
    this.player.maxHp = typeof hbCfg.maxHp === 'number'
      && Number.isFinite(hbCfg.maxHp) && hbCfg.maxHp >= 1 && hbCfg.maxHp <= 10000
      ? Math.round(hbCfg.maxHp) : 100;
    this.player.hp = this.player.maxHp;
    this.buildHealthBar();
    // 版本字 sprite(4) 僅 SCREEN_TITLE（score ch4），遊戲/載入/WIN 畫面不顯示
    const badgeCfg = (this.cache.json.get('badge-config') ?? {}) as { perMission?: unknown };
    this.badgesPerMission = typeof badgeCfg.perMission === 'number'
      && Number.isInteger(badgeCfg.perMission)
      && badgeCfg.perMission >= 1 && badgeCfg.perMission <= 10
      ? badgeCfg.perMission : 10;
    if (this.stageAliens().every((a) => this.completed.has(a.id))) this.ensureWinFlash(); // 已全破存檔：Boss/WIN 在即
    // ENCOUNTER! 在 CONTINUE TRAINING 之後：開場序列（continue 路徑
    // 35+75+60、一般路徑 35+60）結束前遭遇戰不登場
    this.encounterNotBeforeFrame = this.logicalFrame()
      + ((sess.firstPlay && sess.points > 0) ? 35 + 75 + 60 : 35 + 60);
    this.loadMap('lobby');
    // GAMESTATE_INTRO 35 幀（1_158.ls）：firstPlay 且 points>0（有存檔進度）
    // 先進 GAMESTATE_CONTINUE_TRAINING（continuetraining 60f、75f 後 COUNTDOWN），
    // 否則直接 COUNTDOWN（ready/go）-> PLAY
    if (sess.firstPlay && sess.points > 0) {
      this.lockInput(35 + 75 + 60);
      this.afterFrames(35, () => this.showHudMessage('continue', 60));
      this.afterFrames(35 + 75, () => this.countdown());
    } else {
      this.lockInput(35 + 60);
      this.afterFrames(35, () => this.countdown());
    }
    sess.firstPlay = false; // firstPlay 用後清零（1_158.ls:336-338）
  }

  /** 泡泡空幀 1px 透明圖（create 時生成；遲到圖防遞迴見 onLateTexture） */
  private ensureBlankTexture(): void {
    if (this.textures.exists('blank-1px')) return;
    const g = this.make.graphics({ x: 0, y: 0 }, false);
    g.fillStyle(0xffffff, 0).fillRect(0, 0, 1, 1);
    g.generateTexture('blank-1px', 1, 1);
    g.destroy();
  }

  /** 物件影格動畫啟動（fxFrame 手動切幀）：startFrame 為起始幀序，
   *  相位錨 animFx0 = fxFrame - startFrame；pendingSpawn 者 reveal
   *  時重錨（生成幀不 update，見 updateFxQueue pendingReveal） */
  private startFxAnim(
    obj: Phaser.GameObjects.Image, kind: FxAnimKind, startFrame = 0,
  ): void {
    obj.setData('animKind', kind);
    obj.setData('animStart', startFrame);
    obj.setData('animFx0', this.fxFrame - startFrame);
    this.fxAnimObjs.add(obj);
    this.applyFxAnimFrame(obj);
  }

  /** 依目前 fxFrame 套用物件當幀圖：缺幀以 fallback 佔幀保時序、
   *  不露 __MISSING；setTexture 不動 Arcade body（同原 anim play） */
  private applyFxAnimFrame(obj: Phaser.GameObjects.Image): void {
    const kind = obj.getData('animKind') as FxAnimKind | undefined;
    if (!kind) return;
    const seq = FX_ANIM_SEQS[kind];
    const age = this.fxFrame - ((obj.getData('animFx0') as number) ?? this.fxFrame);
    const idx = ((age % seq.length) + seq.length) % seq.length;
    let want = seq[idx];
    if (!this.textures.exists(want)) want = FX_ANIM_FALLBACK[kind];
    if (!this.textures.exists(want)) return; // fallback 亦缺：維持現圖不崩潰
    if (obj.texture.key !== want) obj.setTexture(want);
    if (kind === 'underwater-bubbles') {
      const reg = BUBBLE_REG[obj.texture.key];
      if (reg) obj.setOrigin(reg[0], reg[1]); // 空幀無 reg、維持前幀 origin
    }
  }

  /** 每 fx 步套幀（updateFxQueue 推進後呼叫）：凍結期 fxFrame 不
   *  推進自然停格，與 fxQueue 同條件（1_158.ls updateObjects 守衛） */
  private updateFxAnims(): void {
    for (const o of this.fxAnimObjs) {
      if (!o.active) { this.fxAnimObjs.delete(o); continue; }
      if (o.getData('pendingSpawn')) continue; // reveal 重錨後才推進
      this.applyFxAnimFrame(o);
    }
  }

  /** allFader lazy 補建：watchdog 遲到圖在 create 後才到時整場無淡幕 */
  private ensureAllFader(): Phaser.GameObjects.Image | null {
    if (!this.allFader && this.textures.exists('hud_fader_black')) {
      this.allFader = this.add.image(300, 200, 'hud_fader_black')
        .setDisplaySize(600, 400).setScrollFactor(0).setDepth(20000).setVisible(false);
    }
    return this.allFader;
  }

  /** 影子（class_Shadow 1_101.ls）：shadow_round 原圖縮至寬 w、高 w*0.8*0.75、blend 15 */
  private makeShadow(w: number): Phaser.GameObjects.Image | null {
    if (!this.textures.exists('obj-shadow_round')) return null;
    return this.add.image(0, 0, 'obj-shadow_round')
      .setDisplaySize(w, w * 0.8 * 0.75).setAlpha(0.15).setDepth(-400); // finish/hole(-500)之上、actor之下
  }

  private attachShadow(owner: Phaser.GameObjects.GameObject, w: number): void {
    // 冪等：已有存活影子不疊第二份（舊影子成孤兒、alpha 疊加變深）
    const old = (owner as Phaser.GameObjects.Image).getData?.('shadowImg') as
      Phaser.GameObjects.Image | undefined;
    if (old?.active) return;
    if (old) this.shadows = this.shadows.filter((sh) => sh.img !== old);
    // 缺 obj-shadow_round 時仍登記寬度，遲到圖到達 onLateTexture 補建
    // （玩家影子每幀補建自癒，敵人/Boss/拾取物無登記整場無影子）
    (owner as Phaser.GameObjects.Image).setData?.('shadowW', w);
    const img = this.makeShadow(w);
    if (img) {
      this.shadows.push({ owner, img });
      (owner as Phaser.GameObjects.Image).setData?.('shadowImg', img);
    }
  }

  /**
   * 拾取條件（class_PickupItem.handleCollision 1_256.ls + class_Character
   * canPickupItems 1_69.ls）：物件須 STATE_WAITING（launch 的 STATE_SPAWN
   * 23 幀內不可撿、已撿不可重撿），玩家 action 須 READY/RUN/ATTACK
   * （HIT/DEAD/TRANSFORM/VICTORY 與按住 X 輪盤期間不可撿）。
   */
  /**
   * 物件 touched 判定照 collide（1_158.ls）：diff=(obj-player)/point(1,0.8)、
   * dist < objSize+CHAR_SIZE[player] 才 handleCollision(#touched)。
   * objSize：MissionMarker 60（1_113.ls）、BossDoor 40（1_133.ls）、
   * MissionFinish 30（1_117.ls）、PickupItem 10（1_256.ls）。
   * 取代先前自定圓距 70/90px。
   */
  private playerTouched(x: number, y: number, objSize: number): boolean {
    const cam = this.cameras.main.worldView; // isOnScreen(o.pos) 門檻（1_158/1_104.ls）
    if (x < cam.x || x > cam.x + cam.width || y < cam.y || y > cam.y + cam.height) return false;
    const dx = x - this.player.x;
    const dy = (y - this.player.y) / 0.8;
    const minDist = objSize + (CHAR_SIZE[this.player.profileIdOverride ?? this.player.charId] ?? 20);
    return dx * dx + dy * dy < minDist * minDist;
  }

  private canPickupItem(obj: Phaser.Physics.Arcade.Image): boolean {
    // 拾取只經 updateCollisions（PLAY/PLAYER_DEAD/結算，1_158.ls:953-960）；
    // popup/INTRO/COUNTDOWN/CHANGE_LEVEL/載入畫面由呼叫端守衛涵蓋，
    // 結算期靠 actionState='victory' 擋（currAction=VICTORY，1_256/1_69.ls）
    if (!obj.active || obj.getData('pickedUp')) return false; // 已銷毀（stage 翻轉 loadMap 後舊快照）不可結算
    if (obj.getData('pendingSpawn') || obj.getData('pendingDestroy')) return false;
    // collide touched 橢圓（size 10）；以地面 basePos 判定，非浮動顯示位置
    const bx = (obj.getData('baseX') as number | undefined) ?? obj.x;
    const by = (obj.getData('baseY') as number | undefined) ?? obj.y;
    if (!this.playerTouched(bx, by, 10)) return false;
    // STATE_SPAWN 23 幀不可撿（1_256.ls），以 fxFrame 計不用 time.now
    if (obj.getData('launch')
      && this.logicalFxFrame() - ((obj.getData('pickupFx0') as number) ?? 0) < 23) return false; // 讀取端 logical（第129輪）：碰撞步 fxFrame 為批次末、age 高估 stepLag 早放行；寫入端 pickupFx0 由 fxAfter drain 觸發 stepLag=0 已精確、不 backdate
    if (this.transform?.busy) return false;
    const act = this.player.actionState;
    return act === null || act === 'idle' || act === 'run' || act === 'attack';
  }

  /**
   * STATE_PICKED_UP（class_PickupItem.update 1_256.ls）：獎勵即時結算後
   * 物件留 10 幀閃爍才 kill——age1/2 foreColor=0（黑剪影）、3=255、
   * 4=0、5=255、6=0、7=255、8 本體與影子隱藏、9 顯示、10 銷毀。
   * 期間 posZ 不再更新（停在撿取當幀高度），碰撞停用防重撿。
   */
  private pickupBlink(obj: Phaser.Physics.Arcade.Image): void {
    obj.setData('pickedUp', true);
    // STATE_PICKED_UP：itemsState=VOID，永不重生（class_PickupItem 1_256.ls:142）
    const sk = obj.getData('streamKey') as string | undefined;
    if (sk) {
      this.streamState.set(sk, 'void');
      if (this.streamObjs.get(sk) === obj) this.streamObjs.delete(sk);
    }
    const body = obj.body as Phaser.Physics.Arcade.Body | null;
    if (body) body.enable = false;
    const shadow = obj.getData('shadowImg') as Phaser.GameObjects.Image | undefined;
    const fore = [0, 0, 255, 0, 255, 0, 255]; // age 1..7
    fore.forEach((c, i) => {
      this.fxAfter(i, () => {
        if (!obj.active) return;
        if (c === 0) obj.setTintFill(0x000000); else obj.clearTint();
      });
    });
    this.fxAfter(7, () => { // age 8
      if (obj.active) obj.setVisible(false);
      shadow?.setVisible(false);
    });
    this.fxAfter(8, () => { // age 9
      if (obj.active) obj.setVisible(true);
      shadow?.setVisible(true);
    });
    this.fxAfter(9, () => { // age 10: kill()
      if (obj.active) obj.destroy();
    });
  }

  /** 敵人通行 mask（flyingmechbot PASSABLE_FLY、其餘 0，含 Boss） */
  private enemyMask(e: Enemy): number {
    return e.getData('kind') === 'flyingmechbot' ? PASSABLE_FLY : 0;
  }

  /**
   * moveBy（class_CollidableActor 1_70.ls）：destPos=pos+delta，經
   * collideWithGrid（1_92.ls）即時夾牆後 setPos，回傳實際位移。
   * 取代 Arcade velocity 連續積分+事後夾牆（斜向切角/到達判定/vel 回授
   * 皆回到原版單次判定粒度）。無 navGrid（舊迷宮 fallback）不夾牆。
   */
  private moveByChar(
    obj: Phaser.Physics.Arcade.Sprite, dx: number, dy: number, mask: number,
  ): [number, number] {
    const startPos: [number, number] = [obj.x, obj.y];
    const endPos: [number, number] = [obj.x + dx, obj.y + dy];
    if (this.levelData && this.navGrid) {
      collideWithGrid(
        this.navGrid, this.levelData.width * TILE_SIZE,
        this.levelData.height * TILE_SIZE, startPos, endPos, mask,
      );
    }
    obj.setPosition(endPos[0], endPos[1]);
    (obj.body as Phaser.Physics.Arcade.Body).setVelocity(0, 0);
    return [endPos[0] - startPos[0], endPos[1] - startPos[1]];
  }

  /** Boss 旋轉 setVulnerable(0)（1_139.ls）：spin 全程 + spinEnd 後
   * waitReady 前 2 幀（currAction 仍 spin）不可受擊 */
  private bossInvulnerable(e: Enemy): boolean {
    if (!e.isBoss) return false;
    if (e.bossState === 'spinStart' || e.bossState === 'spin' || e.bossState === 'spinEnd') {
      return true;
    }
    return e.bossState === 'waitReady' && !!e.getData('waitFromSpin')
      && (e.bossAge ?? 0) <= 2;
  }

  /** fadeAllFromBlack(20)（1_73.ls）：allFader rect 600x400、blend 100->0 共 20 幀 */
  private fadeAllFromBlack(frames = 20): void {
    // 缺圖也登記 allFade：圖在淡幕窗口內遲到抵達時 updateHudTimers
    // 補建並套正確中途 alpha，整段淡幕不缺席
    this.ensureAllFader();
    // 逐幀步進 blend 100->95->...->0（1_73.ls updateAllFade 由 HUD.update
    // 推進）：gameFrame 索引式，popup/載入凍結、CHANGE_LEVEL 照跑自動成立；
    // 新 fade 直接覆寫 allFade（單一 allFadeDelta 語意）
    this.allFader?.setVisible(true).setAlpha(1);
    this.allFade = { startFrame: this.logicalFrame(), frames, toBlack: false }; // backdate 第127輪：同 render updateHudTimers 以 i=lag 跳至邏輯幀 alpha（catch-up）
  }

  /** fadeAllToBlack(frames)（1_73.ls）：allFader blend 0->100 共 frames 幀 */
  private fadeAllToBlack(frames = 10): void {
    this.ensureAllFader(); // 缺圖也登記，遲到補建（同 fadeAllFromBlack）
    this.allFader?.setVisible(true).setAlpha(0);
    this.allFade = { startFrame: this.logicalFrame(), frames, toBlack: true }; // 同上
  }

  /** HUD 域每 render 步進：訊息橫幅 + allFade（gameFrame 索引，冪等） */
  private updateHudTimers(): void {
    if (this.msgState) {
      const f = this.gameFrame - this.msgState.startFrame + 1;
      if (f !== this.msgState.applied) {
        this.msgState.applied = f;
        this.msgState.apply(f);
      }
    }
    if (this.allFade) {
      const i = this.gameFrame - this.allFade.startFrame;
      this.ensureAllFader(); // 遲到圖窗口內抵達補建
      if (i > this.allFade.frames) {
        // 多步補幀跳過終點時先補 alpha 到位，免淡黑停在 0.95 透光
        if (this.allFader?.active) {
          this.allFader.setAlpha(this.allFade.toBlack ? 1 : 0);
          if (!this.allFade.toBlack) this.allFader.setVisible(false);
        }
        this.allFade = null;
      } else if (this.allFader?.active) {
        this.allFader.setVisible(true).setAlpha(this.allFade.toBlack
          ? i / this.allFade.frames : 1 - i / this.allFade.frames);
      }
    }
  }

  /**
   * 關卡切換（GAMESTATE_CHANGE_LEVEL 1_158.ls）：playerController 停用、
   * fadeAllToBlack(10)、save、第 15 幀跳 SCREEN_LOAD_LEVEL（levelID<12）或
   * SCREEN_LOAD_BOSS（levelID=12）；載入畫面 WAIT 後 Space/按鈕才進 SCREEN_GAME。
   * 載入畫面（1_97/1_299.ls）：music_intro vol30、updateProgressBar 13 格 load_01；
   * nextScreen：music_intro 淡出、b10_menubuttondown vol40。
   * 版面座標照 score loc（score-spans.txt LOAD_LEVEL/LOAD_BOSS 幀段）。
   */
  /** 邏輯幀：批次補步（delta 67-100ms cap 3 步）時 gameFrame/mainFrame
   * 已在 update 前段推至批次末，AI/碰撞步內寫入的 game 域錨點
   * （afterFrames/lockInput/橫幅/allFade/冷卻/levelStartFrame）須減
   * stepLag 回到該步的邏輯幀（第127輪，同第125輪 fxAfter 中央減 lag；
   * 無掉幀 stepLag 恆 0、恆等）。哨兵值（=0 清除/null）不經此 helper */
  private logicalFrame(): number { return this.gameFrame - this.stepLag - this.fxDrainLag; }
  /** fx 域邏輯幀（第128輪讀取端 logical 化）：aiBusyUntil 寫入已
   * backdate，AI/碰撞步內讀取須同減 stepLag，否則批次補步第 1 步
   * 就以批次末 fxFrame 判定 busy 過期（waiting/影格/hit 重入早
   * 1-2 步釋放）；stepLag=0 恆等 */
  private logicalFxFrame(): number { return this.fxFrame - this.stepLag; }

  /**
   * 以原版幀數排程狀態事件（gameFrame 域，class_Game 狀態齡
   * gameFrame-gameStateAt，1_158.ls）：due = 排程當下 gameFrame + frames，
   * 與 lockInput 同式、成對事件同幀銜接；popup/載入期間凍結、
   * CHANGE_LEVEL 照跑。期間 stateSeq 遞增（setState 取代）即取消。
   * 不用牆鐘 delayedCall：卡頓丟 backlog 時與 lockInput/AI 同步慢放
   * （tempo 語意），不逾期觸發。
   */
  private afterFrames(frames: number, fn: () => void, atFrame?: number): void {
    this.frameQueue.push({
      // 中央 backdate（第127輪 game 域錨點統一）：批次補步時 gameFrame
      // 已推至批次末，碰撞/AI 步內排程以邏輯幀 logicalFrame 計截止，
      // 不晚 stepLag 幀；顯式 atFrame 已是邏輯幀（pendingDue backdate
      // 後傳入）不雙減。drain 回呼/主步 stepLag=0，逐幀等價
      due: (atFrame ?? this.logicalFrame()) + frames, domain: 'game',
      seq: this.stateSeq, order: this.queueOrder++, fn,
    });
  }

  /**
   * main.frame 域排程（popup STATE_OPEN/INFO/CLOSE 1_114.ls：popup 分支
   * 只跑 popup.update、gameFrame 停，事件須以主迴圈幀推進，否則死鎖；
   * 續作重生補播 BGM 亦屬此域）。stateSeq 取消語意同 game 域；
   * exempt=true 為視覺/enterWait/關窗佇列：不受 stateSeq 取消（否則
   * enterWait 被取消造成 screenReady 永假軟鎖），靠 active/token/
   * screenWait 守衛自清（score 視覺本屬 main 域，1_80.ls）。
   */
  private afterMainFrames(frames: number, fn: () => void, exempt = false, noBackdate = false): void {
    this.frameQueue.push({
      // 同 afterFrames 中央 backdate：markerUpdate 碰撞步開彈窗的
      // anim_in/STATE_INFO 排程不晚 stepLag 主幀；i<lag 的幀 due 落入
      // 過去，下個 drain 步依 order 依序執行、末幀正確（第127輪）
      due: this.mainFrame - (noBackdate ? 0 : this.stepLag + this.fxDrainLag) + frames, domain: 'main', // fx drain 回呼同減（第134輪，兩 lag 互斥不雙減）；noBackdate=彈窗開窗逐幀必畫（第144輪，開窗當批 stepLag 致 anim_in 跳幀/STATE_INFO 提早）
      seq: exempt ? -1 : this.stateSeq, order: this.queueOrder++, fn,
    });
  }

  /** main 域逐幀訂閱（bracket/Flash/黑幕等 score 視覺）；回傳取消函式 */
  private onMainTick(cb: () => void): () => void {
    this.mainTickers.add(cb);
    return () => { this.mainTickers.delete(cb); };
  }

  /** playFlashAnim 的 main 域驅動（delayFrames/逐幀皆 main.frame） */
  private mainFrameDriver(): { after: (f: number, fn: () => void) => void;
    onTick: (cb: () => void) => () => void; now: () => number } {
    return {
      after: (f, fn) => this.afterMainFrames(f, fn, true),
      onTick: (cb) => this.onMainTick(cb),
      now: () => this.mainFrame,
    };
  }

  /** 逐步排空到期事件：插入序、每項執行前驗 seq（同批前項遞增即擋後項） */
  private drainFrameQueue(gameAdvanced: boolean): void {
    for (let guard = 0; guard < 64; guard++) {
      this.frameQueue = this.frameQueue.filter((q) => q.seq < 0 || q.seq === this.stateSeq);
      const due = this.frameQueue
        .filter((q) => (q.domain === 'main'
          ? q.due <= this.mainFrame
          : gameAdvanced && q.due <= this.gameFrame))
        .sort((a, b) => a.order - b.order)[0];
      if (!due) return;
      this.frameQueue = this.frameQueue.filter((q) => q !== due);
      if (due.seq < 0 || due.seq === this.stateSeq) due.fn();
    }
  }

  /** 世界排程：frames 幀後執行，凍結條件下不推進（見 fxQueue 註解） */
  private fxAfter(frames: number, fn: () => void, late = false): void {
    // 中央減 stepLag（第125輪 stepLag 統一）：批次補步時 fxFrame 已推至
    // 批次末，步內同步排程（AI/碰撞/playEffectFrames/damageBreakable/
    // pickupBlink 間接呼叫）截止 backdate 至邏輯幀；drain 回呼內再排程
    // 時 stepLag=0（不變量：update 開頭/碰撞後歸零），相對排程不雙減。
    // frames-stepLag<=0 同步立即執行為既有 catch-up 語意（多幀依序套用）
    const f = frames - this.stepLag;
    if (f <= 0) { fn(); return; }
    this.fxQueue.push({ at: this.fxFrame + f, fn, late });
  }

  /** 累積器上限 3 步（原版 tempo 慢動作語意：機器慢整體慢、不補幀螺旋；
   *  超過丟棄 backlog，1_111.ls puppetTempo(30)） */
  private capAcc(v: number): number { return Math.min(v, 3 * (1000 / 30)); }

  /**
   * 步進型累積器恆餵丟步（原版 tempo 30 全域同一幀）：凍結期餵 delta
   * 但丟棄步數、只留餘數，餘數永遠與 frameClock 同相位；凍結不餵會
   * 讓餘數永久漂移（解凍後步進落不同 render、子系統先後翻轉）。
   * 先 cap 再取餘，截斷行為與 frameClock 一致。skillCd/seqClock 已改
   * 以 playerSteps（gameFrame 步數）扣減；energy/STATE 已錨定 gameFrame。
   */
  private feedDiscard(v: number, delta: number): number {
    return this.capAcc(v + delta) % (1000 / 30);
  }

  /**
   * 子系統時鐘逐歩凍結餵入（第132輪）：批次中段旗標翻轉（彈窗關閉
   * 回呼落在 drain 內、inputLock 到期）時，原以批次末旗標判定餵完整
   * delta，凍結步也被子系統跑掉（玩家瞬移/fx 跳幀/ai/proj/score
   * 過推進 1-3 步、與 gameFrame 脫鉤）；改扣本批凍結步數，餘數相位
   * 對齊 frameClock，步數上限=未凍結步數。frozenSteps=0 行為不變。
   * viewClock 不套用：原版 popup/CHANGE_LEVEL 鏡頭照滑（1_158.ls）
   */
  private feedClock(clock: number, delta: number, frozenSteps: number,
    mainSteps: number): number {
    if (frozenSteps <= 0) return this.capAcc(clock + delta);
    const F = 1000 / 30;
    let v = this.capAcc(clock + delta) - frozenSteps * F;
    v += (this.frameClock - (((v % F) + F) % F) + F) % F; // 相位對齊
    return Math.min(v, (mainSteps - frozenSteps) * F + this.frameClock);
  }

  private updateFxQueue(delta: number, frozenSteps: number, mainSteps: number): void {
    if (this.worldFrozen || this.popupAlien || this.screenWait
      || this.transform.wheelHeld) {
      this.fxClock = this.feedDiscard(this.fxClock, delta); // 恆餵丟步保相位
      this.fxDrainLag = 0;
      return;
    }
    this.fxClock = this.feedClock(this.fxClock, delta, frozenSteps, mainSteps);
    const fxSteps = Math.floor(this.fxClock / (1000 / 30));
    for (let fxStep = 0; fxStep < fxSteps; fxStep++) {
      this.fxDrainLag = fxSteps - 1 - fxStep; // 回呼邏輯幀錨定（第133輪）
      this.fxClock -= 1000 / 30;
      this.fxFrame++;
      // 串流/launch 生成物件：下一物件 update 幀才顯示（影子生成即顯示）
      if (this.pendingReveal.length) {
        this.pendingReveal = this.pendingReveal.filter((o) => {
          if (!o.active) return false;
          if (this.fxFrame > ((o.getData('spawnFx') as number) ?? 0)) {
            o.setData('pendingSpawn', false);
            // broken 重生且 after 缺圖者須保持隱藏，reveal 不可覆寫
            o.setVisible(!o.getData('keepHidden'));
            // fx 切幀重錨：生成幀不 update，reveal 幀為動畫起點
            if (o.getData('animKind')) {
              o.setData('animFx0',
                this.fxFrame - ((o.getData('animStart') as number) ?? 0));
              this.applyFxAnimFrame(o);
            }
            return false;
          }
          return true;
        });
      }
      const due = this.fxQueue.filter((q) => q.at <= this.fxFrame);
      this.fxQueue = this.fxQueue.filter((q) => q.at > this.fxFrame);
      // late 者同幀排後（第135輪 bot 特效 follow）：特效 showAt 須讀
      // 同到期幀抖動後的 owner 位置，原入列序在抖動前、恆落後一步
      due.sort((a, b) => Number(a.late ?? false) - Number(b.late ?? false));
      due.forEach((q) => q.fn());
    }
    this.fxDrainLag = 0;
    this.updateFxAnims(); // 物件影格與 fxFrame 同步切幀（牆鐘 anim 已移除）
  }

  /** 訊息橫幅銷毀（HUD 隨 Game 銷毀，1_158.ls:207,425-432）：不殘留到下一關/畫面 */
  private clearHudMessage(): void {
    this.pendingBannerSfx = null; // 換橫幅/換關不孤兒補播舊音效
    this.msgState = null;
    this.msgTop?.destroy(); this.msgTop = null;
    this.msgBottom?.destroy(); this.msgBottom = null;
    this.msgFlash?.destroy(); this.msgFlash = null;
  }

  private changeLevel(kind: 'level' | 'boss', onEnter: () => void): void {
    this.clearHudMessage();
    // pendingSfx 不跨關孤兒補播（第133輪）；game_win 為結算音保留
    // popup_dis 為 accept 關窗音（closeMissionPopup 剛登記），保留至
    // CHANGE_LEVEL 淡出 15 幀內補播，showLoadScreen 再清（第145輪；
    // 原只留 game_win，缺檔時 accept 永遠無關閉音、cancel 卻能補）
    this.pendingSfx = this.pendingSfx.filter((e) => e.key === 'b10_game_win'
      || e.key === 'b10_messaging_popup_dis');
    // 新 HUD points displayed=points 直接 snap（1_146/1_158.ls），不跨關滾動
    this.displayScore = this.score; this.scoreTarget = this.score; this.scoreTicks = 0;
    this.comboIndex.clear(); // 新 class_Game 新 KeyCombo（1_158.ls）
    this.stateSeq++; // GAMESTATE_CHANGE_LEVEL 取代舊狀態，取消其待觸發事件
    this.worldFrozen = true; // CHANGE_LEVEL 僅 HUD.update（1_158.ls:425-432）
    this.changeLevelPhase = true;
    this.pendingPlayerAction = null; // 舊 Game 銷毀，pending HIT/DEAD 不跨關
    this.pendingBenRespawn = false; // 非法地面死亡旗標不跨關（殘留會使鎖定任務重生變回小班且無法再變身）
    this.enemies?.getChildren().forEach((o) => (o as Enemy).setData('pendingAction', null));
    this.settlePhase = false;
    this.attackSeq++; // 舊 action 隨 Game 銷毀，取消未觸發 age 回呼
    this.lockInput(99999); // 等待玩家在載入畫面確認，advanceScreen 時解除
    this.player.stopMoving(true); // CHANGE_LEVEL 凍結當前幀（1_158.ls:425-432）
    this.fadeAllToBlack(10);
    this.afterFrames(15, () => this.showLoadScreen(kind, onEnter));
  }

  // gui 圖 reg 例外（gui Members.csv）：text_load_1 418x14 reg(211,7)、
  // load_01 7x21 reg(40,10)（score loc 300+6i）；其餘 reg=floor 中心
  private static readonly GUI_REG: Record<string, [number, number]> = {
    'gui-text_load_1': [211 / 418, 7 / 14],
    'gui-load_01': [40 / 7, 10 / 21],
  };

  private screenImg(x: number, y: number, key: string, depth?: number): Phaser.GameObjects.Image | null {
    // z-order 槽：同 depth 以插入序繪製，遲到補建者會蓋住上層圖
    // （kirby_dots 蓋 title/文字）；捕捉槽位、補建沿用（比照 Menu img）
    const slot = depth ?? 21001 + (this.screenImgDepth++) * 0.001;
    if (!this.textures.exists(key)) { // 安全 fallback：缺圖跳過不崩潰，遲到補建
      if (!this.suppressLateScreen && this.screenWait) {
        const wait = this.screenWait;
        this.lateScreen.push({ wait, key, build: () => {
          this.suppressLateScreen++; this.screenImg(x, y, key, slot); this.suppressLateScreen--;
        } });
      }
      return null;
    }
    const img = this.add.image(x, y, key).setScrollFactor(0).setDepth(slot);
    const reg = GameScene.GUI_REG[key];
    if (reg) img.setOrigin(reg[0], reg[1]);
    else {
      const f = this.textures.getFrame(key);
      if (f && f.width > 0) {
        img.setOrigin(Math.floor(f.width / 2) / f.width, Math.floor(f.height / 2) / f.height);
      }
    }
    this.screenObjs.push(img);
    return img;
  }

  /** score 文字 sprite 延遲加入（span 內 +N 幀）+ blend 淡入：一般文字
   * 8 幀 229->196->163->130->99->66->33->0；text_boss_1 九幀、text_boss_2
   * 十幀（VWSC score 逐幀抽值），且首幀與 blend=0 幀 rect 為壓扁原始
   * 尺寸、次幀還原穩態 rect；畫面已清除時 screenWait 守衛 */
  private delayedScreenImg(frames: number, x: number, y: number, key: string): void {
    const wait = this.screenWait;
    this.afterMainFrames(frames, () => { // score 文字 main 域（1_80.ls）
      if (this.screenWait !== wait || !wait) return;
      this.suppressLateScreen++;
      const img = this.screenImg(x, y, key);
      this.suppressLateScreen--;
      if (!img) { // 遲到補建穩態（不重播 fade）
        this.lateScreen.push({ wait, key, build: () => {
          this.suppressLateScreen++;
          const o = this.screenImg(x, y, key);
          this.suppressLateScreen--;
          if (!o) return;
          o.setAlpha(1);
          const steady: Record<string, [number, number]> = {
            'gui-text_boss_1': [365, 14], 'gui-text_boss_2': [248, 14],
            'gui-text_win_01': [433, 14], 'gui-text_win_02': [401, 14],
          };
          const s = steady[key];
          if (s) o.setDisplaySize(s[0], s[1]);
        } });
        return;
      }
      // 異常 rect + blend 皆 VWSC score 逐幀抽值（2026-12-21）：boss_1
      // 九幀、boss_2/win_01 十幀、win_02 八幀；異常 rect 在首幀與
      // blend=0 幀（win_02 兩幀異常尺寸不同）
      const TEXT_FADE: Record<string, {
        blends?: number[]; first: [number, number];
        last: [number, number]; steady: [number, number];
      }> = {
        'gui-text_boss_1': { blends: [229, 201, 170, 142, 114, 86, 56, 28, 0], first: [357, 10], last: [357, 10], steady: [365, 14] },
        'gui-text_boss_2': { blends: [229, 204, 178, 153, 127, 102, 76, 51, 25, 0], first: [250, 10], last: [250, 10], steady: [248, 14] },
        'gui-text_win_01': { blends: [229, 204, 178, 153, 127, 102, 76, 51, 25, 0], first: [426, 10], last: [426, 10], steady: [433, 14] },
        'gui-text_win_02': { first: [426, 23], last: [388, 10], steady: [401, 14] },
      };
      const boss = TEXT_FADE[key];
      const blends = boss?.blends ?? [229, 196, 163, 130, 99, 66, 33, 0];
      const apply = (i: number) => {
        img.setAlpha(1 - blends[Math.min(i, blends.length - 1)] / 255);
        if (boss) {
          const [w, h] = i === 0 ? boss.first
            : i === blends.length - 1 ? boss.last : boss.steady;
          img.setDisplaySize(w, h);
        }
      };
      apply(0);
      let i = 0;
      const unsub = this.onMainTick(() => {
        i++;
        // boss 多跑一幀把 rect 還原穩態（blend 已 0）
        if (!img.active || i > blends.length || (!boss && i >= blends.length)) {
          unsub(); return;
        }
        apply(i);
      });
    }, true);
  }

  /** score black 黑幕（cast2 member17，600x400）：LOAD_LEVEL/LOAD_BOSS/WIN
   * 畫面開頭 4 幀 blend 0/79/168/255（alpha=1-blend/255），之後移除 */
  private screenBlackFade(): void {
    const wait = this.screenWait;
    const alphas = [1, 176 / 255, 87 / 255, 0];
    const obj: Phaser.GameObjects.Image | Phaser.GameObjects.Rectangle =
      this.textures.exists('gui-black')
        ? this.add.image(300, 200, 'gui-black').setDisplaySize(600, 400)
        : this.add.rectangle(300, 200, 600, 400, 0x000000);
    obj.setScrollFactor(0).setDepth(21003).setAlpha(alphas[0]);
    this.screenObjs.push(obj as Phaser.GameObjects.Image);
    let i = 0;
    const unsub = this.onMainTick(() => { // score black main 域
      i++;
      if (this.screenWait !== wait || i >= alphas.length) {
        unsub(); obj.destroy(); return;
      }
      obj.setAlpha(alphas[i]);
    });
  }

  private showLoadScreen(kind: 'level' | 'boss', onEnter: () => void): void {
    // Game/HUD 銷毀（1_158.ls:248-251）：清錶盤狀態（淡出期 ACTIVATE/ROTATE
    // 不續跑進載入畫面），保留任務 locked（accept 已 setLocked(true)）
    { const locked = this.transform.locked; this.transform.cancelForLevelChange(); this.transform.locked = locked; }
    this.screenIsWin = false;
    this.clearHudMessage();
    this.displayScore = this.score; this.scoreTarget = this.score; this.scoreTicks = 0;
    this.comboIndex.clear();
    this.clearScreen();
    this.screenWait = onEnter;
    this.screenReady = false;
    // unloadLevel stopAllSounds（1_65/1_158.ls:248-249）後才起 music_intro
    audioMgr(this).stopAllSounds();
    this.bgmKey = ''; this.musicEventId = 0; this.bgmPending = false; this.introMusicPending = false;
    // stopAllSounds 後 pending 一併清（第145輪）：countertick/game_win/
    // popup_dis 缺檔遲到不在載入/WIN 畫面孤兒補播（註解原稱會清但漏實作）
    this.pendingSfx = []; this.pendingCountertickExpire = 0;
    this.playIntroMusic(); // vol30（1_97/1_299.ls）
    const bg = this.add.rectangle(300, 200, 600, 400, 0x000000)
      .setScrollFactor(0).setDepth(21000);
    this.screenObjs.push(bg);
    // 版面照 score loc：主圖 (300,160) ch3、kirby_dots ch4、title_getready
    // (300,23)；LOAD_BOSS 文字 (300,291)/(300,307) 於 +7/+18 幀加入；
    // LOAD_LEVEL 主圖 ben_loading Flash（175f 循環）且無說明文字
    // （level_load/text_load_* 是 LOAD_GAME，見 MenuScene）。
    if (kind === 'boss') {
      this.screenImg(300, 160, 'gui-boss_level_screen');
      this.screenImg(300, 200, 'gui-kirby_dots');
      this.screenImg(300, 23, 'gui-title_getready');
      this.delayedScreenImg(7, 300, 291, 'gui-text_boss_1');
      this.delayedScreenImg(18, 300, 307, 'gui-text_boss_2');
    } else {
      this.ensureBenLoadingFlash(); // 失敗/stall 後本次接受任務即重試（下次載入畫面生效）
      const anim = playFlashAnim(this, 300, 160, 'flash-ben_loading', FLASH_BEN_LOADING,
        { loop: true, depth: 21001, scrollFactor0: true, origin: [300 / 600, 120 / 241],
          displaySize: [600, 223], driver: this.mainFrameDriver() }); // score rect 600x223
      if (anim) this.screenObjs.push(anim);
      else {
        this.screenImg(300, 160, 'gui-level_load'); // 圖集缺檔 fallback（遲到補建者由下方掃除）
        // 圖集遲到抵達換上動畫（ensure 入口重試的完成路徑）；fallback
        // 圖本身亦遲到時其 lateScreen 登記一併移除、防蓋回動畫
        this.lateScreen.push({ wait: onEnter, key: 'flash-ben_loading', build: () => {
          this.lateScreen = this.lateScreen.filter(
            (e) => !(e.wait === onEnter && e.key === 'gui-level_load'));
          const late = playFlashAnim(this, 300, 160, 'flash-ben_loading', FLASH_BEN_LOADING,
            { loop: true, depth: 21001, scrollFactor0: true, anchorNextFrame: true, origin: [300 / 600, 120 / 241],
              displaySize: [600, 223], driver: this.mainFrameDriver() });
          if (late) {
            this.screenObjs.push(late);
            // 雙缺時 gui 先遲到補建的靜圖不在手上：
            // 掃 screenObjs 銷毀 gui-level_load，免殘留動畫下露邊
            const stale = this.screenObjs.filter(
              (o) => (o as Phaser.GameObjects.Image).texture?.key === 'gui-level_load');
            stale.forEach((o) => o.destroy());
            this.screenObjs = this.screenObjs.filter((o) => !stale.includes(o));
          }
        } });
      }
      this.screenImg(300, 200, 'gui-kirby_dots');
      this.screenImg(300, 23, 'gui-title_getready');
    }
    // updateProgressBar（1_97/1_299.ls）：bars=integer(ratio*13)；素材已預載
    // ratio=1，13 格自始全亮。WAIT 條件：LoadLevel 為 isDone 且 >=30 幀
    // （1_97.ls），LoadBoss 僅 isDone、無最短幀數（1_299.ls）。
    // score LOAD 幀段：trans_load_01 pill (300,374) + 13 格 load_01 loc (300+6i,374)
    // reg(40,10)；.DONE（WAIT）幀段 pill/格全撤，同位置換 trans_play
    // （button_continue 不在 score 內、腳本無引用，未使用素材）。
    const loadObjs: Phaser.GameObjects.Image[] = [];
    const loadImg = (x: number, key: string): void => {
      this.suppressLateScreen++;
      const o = this.screenImg(x, 374, key);
      this.suppressLateScreen--;
      if (o) { loadObjs.push(o); return; }
      this.lateScreen.push({ wait: onEnter, key, build: () => {
        if (this.screenReady) return; // WAIT 後已撤、不可復活
        this.suppressLateScreen++;
        const late = this.screenImg(x, 374, key);
        this.suppressLateScreen--;
        if (late) loadObjs.push(late);
      } });
    };
    loadImg(300, 'gui-trans_load_01');
    for (let i = 0; i < 13; i++) loadImg(300 + i * 6, 'gui-load_01');
    const enterWait = () => {
      if (this.screenWait !== onEnter || this.screenReady) return; // 身分守衛：舊載入畫面不觸發新畫面
      loadObjs.forEach((o) => o.destroy());
      this.screenObjs = this.screenObjs.filter((o) => !loadObjs.includes(o as Phaser.GameObjects.Image));
      this.screenReady = true; // SCREENSTATE_WAIT
      const buildBtn = (): void => {
        this.suppressLateScreen++;
        const btn = this.screenImg(300, 374, 'gui-trans_play');
        this.suppressLateScreen--;
        if (btn) this.nextButtonBehavior(btn);
        else this.lateScreen.push({ wait: onEnter, key: 'gui-trans_play', build: buildBtn });
      };
      buildBtn();
      this.screenBracket(300, 374, ['gui-brackets_01', 'gui-brackets_02', 'gui-brackets_03']);
    };
    // LoadBoss 無最短幀數，但 LOAD 幀段至少呈現 1 幀才跳 .DONE（同 LOAD_GAME）；
    // main.frame 域（1_97.ls:77,88 stateAt=main.frame），exempt 防 stateSeq 取消軟鎖
    this.afterMainFrames(kind === 'boss' ? 1 : 30, enterWait, true);
    this.screenBlackFade();
  }

  /**
   * SCREEN_WIN（class_Screen_Win 1_100.ls）：load 時 missionCompleted 全 0、
   * points 0 後 save（續作最終 Boss 後才進此畫面；第一階段 Boss 後進第二階段大廳）；
   * music_intro vol30；button_PlayAgain / Space -> menubuttondown vol40 -> SCREEN_TITLE。
   * 版面座標照 Director score（VWSC）loc；bracket 為
   * anim_playagain_button_bracket filmLoop，以 brackets_playagain_1~3 逐格呈現。
   */
  private showWinScreen(): void {
    this.transform.cancelForLevelChange(); // Game/HUD 銷毀，錶盤不續跑（1_158.ls:248-251）
    this.worldFrozen = true; // SCREEN_WIN：Game 已銷毀，世界不更新
    this.changeLevelPhase = false;
    this.screenIsWin = true;
    this.inBossLevel = false; // 離開 Boss 關（HUD 銷毀）
    this.bossBarShown = false;
    this.clearScreen();
    // 結算期間他分頁已清檔重打（新血統）或同血統推進了本複本未併入的
    // 進度：本分頁自動清檔會抹掉該進度，只清本地顯示、shutdown
    // syncSession 走 resync 對齊磁碟
    if (!isStaleLineage()
      && !hasUnincorporatedProgress(this.completed, this.score, this.stage)) {
      clearSave();
      resetSession(); // session 同步清零（比照 Menu NEWGAME），不留 stage2 殘值
    } else if (!isStaleLineage()) {
      // 跳過清檔但本地顯示照樣清零：補設 progress 旗標確保 shutdown
      // syncSession 走 resync 對齊磁碟（storage 事件漏接時旗標缺席，
      // 否則清零複本寫回 session、回標題再進顯示 0 進度，第108輪）
      noteExternalProgress();
    }
    this.stage = 1;
    this.completed.clear();
    this.score = 0;
    this.displayScore = 0;
    this.scoreTarget = 0;
    this.screenReady = true;
    this.screenWait = () => {
      this.stage = 1; // 回標題後重新開始第一階段
      this.scene.start('Menu');
    };
    this.clearHudMessage();
    audioMgr(this).stopAllSounds(); // 1_65/1_158.ls:248-249
    this.bgmKey = ''; this.musicEventId = 0; this.bgmPending = false; this.introMusicPending = false;
    // stopAllSounds 後 pending 一併清（第145輪）：countertick/game_win/
    // popup_dis 缺檔遲到不在載入/WIN 畫面孤兒補播（註解原稱會清但漏實作）
    this.pendingSfx = []; this.pendingCountertickExpire = 0;
    this.playIntroMusic(); // vol30（1_100.ls）
    const bg = this.add.rectangle(300, 200, 600, 400, 0x000000)
      .setScrollFactor(0).setDepth(21000);
    this.screenObjs.push(bg);
    // 版面照 score WIN 幀段：win_screen loc (300,160)（reg (300,125)）23f 停末幀、
    // kirby_dots ch4、title_youwin (300,289)、text_win_01/02 (300,314)/(300,329)
    // 於 +5/+21 幀加入、button_playagain/bracket (300,377)
    this.ensureWinFlash(); // 失敗/stall 後 WIN 當下即重試（遲到完成換圖，見下）
    const winAnim = playFlashAnim(this, 300, 160, 'flash-win_screen', FLASH_WIN_SCREEN,
      { depth: 21001, scrollFactor0: true, origin: [300 / 600, 125 / 250],
        driver: this.mainFrameDriver() });
    if (winAnim) this.screenObjs.push(winAnim);
    else {
      this.screenImg(300, 160, 'gui-level_load'); // 同 ben_loading：遲到補建者由下方掃除
      const wait = this.screenWait;
      this.lateScreen.push({ wait, key: 'flash-win_screen', build: () => {
        this.lateScreen = this.lateScreen.filter(
          (e) => !(e.wait === wait && e.key === 'gui-level_load'));
        const late = playFlashAnim(this, 300, 160, 'flash-win_screen', FLASH_WIN_SCREEN,
          { depth: 21001, scrollFactor0: true, anchorNextFrame: true, origin: [300 / 600, 125 / 250],
            driver: this.mainFrameDriver() });
        if (late) {
          this.screenObjs.push(late);
          const stale = this.screenObjs.filter(
            (o) => (o as Phaser.GameObjects.Image).texture?.key === 'gui-level_load');
          stale.forEach((o) => o.destroy());
          this.screenObjs = this.screenObjs.filter((o) => !stale.includes(o));
        }
      } });
    }
    this.screenImg(300, 200, 'gui-kirby_dots');
    this.screenImg(300, 289, 'gui-title_youwin');
    this.delayedScreenImg(5, 300, 314, 'gui-text_win_01');
    this.delayedScreenImg(21, 300, 329, 'gui-text_win_02');
    const buildWinBtn = (): void => {
      this.suppressLateScreen++;
      const btn = this.screenImg(300, 377, 'gui-button_playagain');
      this.suppressLateScreen--;
      if (btn) this.nextButtonBehavior(btn);
      else this.lateScreen.push({ wait: this.screenWait, key: 'gui-button_playagain', build: buildWinBtn });
    };
    buildWinBtn();
    this.screenBracket(300, 377, [
      'gui-brackets_playagain_01', 'gui-brackets_playagain_02', 'gui-brackets_playagain_03',
    ]);
    this.screenBlackFade();
  }

  /**
   * behavior_NextButton（1_300.ls）：mouseEnter rollover vol40、mouseDown 位移 (1,2)
   * + negativeselection vol30、mouseUp 還原並觸發 button_Next（advanceScreen）。
   */
  private nextButtonBehavior(btn: Phaser.GameObjects.Image): void {
    const [ox, oy] = [btn.x, btn.y];
    // button_continue/playagain reg (59,10)/118x21（gui Members.csv）
    const bf = this.textures.getFrame(btn.texture.key);
    if (bf && bf.width > 0) {
      btn.setOrigin(Math.floor(bf.width / 2) / bf.width, Math.floor(bf.height / 2) / bf.height);
    }
    let clicked = false;
    let suppressRollover = false;
    const sfx = (key: string, vol: number) => {
      audioMgr(this).playSound(key, (vol) * 100, PRI.LOW);
    };
    btn.setInteractive({ useHandCursor: true });
    btn.once('destroy', () => this.input.setDefaultCursor('default')); // hover 中銷毀不殘留手型
    btn.on('pointerover', () => {
        if (clicked) btn.setPosition(ox + 1, oy + 2);
        else if (suppressRollover) suppressRollover = false;
        else sfx('b10_menurollover', 0.4);
      })
      .on('pointerout', () => { suppressRollover = false; if (clicked) btn.setPosition(ox, oy); })
      .on('pointerdown', (p: Phaser.Input.Pointer) => {
        if (p.button !== 0) return; // Director mouseDown 只認左鍵（1_300.ls）
        clicked = true;
        btn.setPosition(ox + 1, oy + 2);
        sfx('b10_negativeselection', 0.3);
      })
      .on('pointerup', (p: Phaser.Input.Pointer) => {
        if (p.button !== 0 || !clicked) return;
        clicked = false;
        btn.setPosition(ox, oy);
        this.advanceScreen();
      })
      // mouseUpOutSide（1_300.ls）：拖出按鈕放開只歸零 clicked、不觸發
      .on('pointerupoutside', () => { clicked = false; });
    // beginSprite（1_300.ls:4-9）：按鈕出現時滑鼠已在 rect 內立即手型
    // 游標且不播 rollover 音（Phaser pollRate 預設只在指標移動時 hit-test，
    // 靜止時不會觸發 pointerover，須主動檢查並抑制首次 rollover 音）
    const ptr = this.input.activePointer;
    if (ptr && btn.getBounds().contains(ptr.x, ptr.y)) {
      suppressRollover = true;
      const clearOutside = (p: Phaser.Input.Pointer) => {
        if (!btn.getBounds().contains(p.x, p.y)) {
          suppressRollover = false;
          this.input.setDefaultCursor('default'); // 先移出不觸發 pointerout，手型游標須在此還原（第149輪）
          this.input.off('pointermove', clearOutside);
        }
      };
      this.input.on('pointermove', clearOutside);
      btn.once('destroy', () => this.input.off('pointermove', clearOutside));
      this.input.setDefaultCursor('pointer');
      btn.once('pointerout', () => this.input.setDefaultCursor('default'));
      btn.once('destroy', () => this.input.setDefaultCursor('default'));
    }
  }

  private screenBracket(x: number, y: number, frames: string[], startNext = false): void {
    const avail = frames.filter((f) => this.textures.exists(f));
    const wait = this.screenWait;
    // 缺幀重建前先移除同幀舊登記：否則每到一幀登記倍增、缺 3 幀
    // 共重建 6 次（畫面正確屬 churn，screenObjs 累積已銷毀參照）
    this.lateScreen = this.lateScreen.filter(
      (e) => !(e.wait === wait && frames.includes(e.key)));
    frames.filter((f) => !this.textures.exists(f)).forEach((f) =>
      this.lateScreen.push({ wait, key: f, build: () => {
        this.screenBracketImg?.destroy(); this.screenBracketImg = null;
        this.screenBracket(x, y, frames, true); // addtexture 重建首幀下一 update 才上畫面
      } }));
    if (!avail.length) return;
    const img = this.add.image(x, y, avail[0]).setScrollFactor(0).setDepth(21002);
    this.screenBracketImg = img;
    // bracket reg = (floor(w/2), floor(h/2))：brackets 56,17 / playagain 66,17
    const setBracketOrigin = () => {
      const f = this.textures.getFrame(img.texture.key);
      if (f && f.width > 0) {
        img.setOrigin(Math.floor(f.width / 2) / f.width, Math.floor(f.height / 2) / f.height);
      }
    };
    setBracketOrigin();
    this.screenObjs.push(img);
    // anim_playagain_button_bracket filmLoop 14f 循環：01(6f)->02(1f)->03(6f)->02(1f)
    const seq = avail.length >= 3
      ? [0,0,0,0,0,0, 1, 2,2,2,2,2,2, 1] : avail.map((_, k) => k);
    let i = startNext ? -1 : 0; // 事件/addtexture 建立首格少畫 1 幀（第148輪）
    this.screenBracketUnsub?.();
    this.screenBracketUnsub = this.onMainTick(() => { // filmLoop main 域
      if (!img.active) { this.screenBracketUnsub?.(); this.screenBracketUnsub = null; return; }
      i = (i + 1) % seq.length;
      img.setTexture(avail[seq[i]]); setBracketOrigin();
    });
  }

  private clearScreen(): void {
    this.screenBracketUnsub?.();
    this.screenBracketUnsub = null;
    this.screenBracketImg = null;
    this.lateScreen = [];
    this.screenImgDepth = 0;
    this.screenObjs.forEach((o) => o.destroy());
    this.screenObjs = [];
  }

  /** nextScreen（1_97/1_299/1_100.ls）：menubuttondown vol40、music_intro 淡出後離場 */
  private advanceScreen(): void {
    const next = this.screenWait;
    if (!next || !this.screenReady) return;
    this.screenWait = null;
    this.screenReady = false;
    this.clearScreen();
    audioMgr(this).playSound('b10_menubuttondown', (0.4) * 100, PRI.LOW);

    // nextScreen：LoadLevel/LoadBoss 淡出 music_intro（1_97/1_299.ls）；
    // Win 不淡出（1_100.ls）
    if (!this.screenIsWin) {
      this.introMusicPending = false; // 離場停樂：遲到音檔不補播
      audioMgr(this).fadeOutSound('music_intro', 0, 0.5);
    }
    this.screenIsWin = false;
    this.bgmUnlocked = true; // Space/按鈕確認即使用者手勢，進關 startMusic 可播
    this.inputLockFrame = 0; // 解除 changeLevel 的等待鎖，後續流程自行 lockInput
    this.worldFrozen = false;
    this.changeLevelPhase = false;
    next();
  }

  /**
   * 拾取物呈現（class_PickupItem 1_256.ls）：影子寬 35、STATE_WAITING posZ 22 幀浮動循環；
   * launch（可破壞物掉落）先跑 STATE_SPAWN posZ 23 幀再進 WAITING。posZ 為離地高度。
   */
  private setupPickup(obj: Phaser.Physics.Arcade.Image, x: number, y: number, launch = false): void {
    obj.setData('baseX', x);
    obj.setData('baseY', y);
    // 每物件相位基準：age = fxFrame - pickupFx0（spawn/launch 當幀 age0，
    // 下一物件 update 幀 age1，1_256.ls stateAge）
    obj.setData('pickupFx0', this.fxFrame);
    obj.setData('launch', launch);
    this.attachShadow(obj, 35);
    // 碰撞判定以原版 basePos 為準（size 10），浮動不影響撿拾範圍
    const body = obj.body as Phaser.Physics.Arcade.Body;
    body.setSize(Math.max(body.width, 50), 90);
  }

  /** 串流生成首幀不可見：下一物件 update（fxFrame 推進）幀才顯示，影子照常 */
  private hidePendingSpawn(obj: Phaser.GameObjects.Image): void {
    obj.setVisible(false).setData('pendingSpawn', true)
      .setData('spawnFx', this.fxFrame);
    // 生成幀不 update：fx 切幀物件 reveal 時重錨相位（updateFxQueue）
    this.pendingReveal.push(obj);
  }

  private bgmKey = '';
  private musicEventId = 0;
  private bgmPending = false; // 音檔遲到（watchdog）待補播；stopMusic/toggle 關閉清
  private introMusicPending = false; // music_intro 缺檔待補播（載入/WIN 畫面）；advanceScreen 淡出清 // musicEventID（1_158.ls）
  /** 任務 BGM 三曲延後背景載入（Boot 只載 bg3/intro）：startMission/
   *  startBoss 先 queue 本關曲目（載入畫面期間下載），playBgm 兜底
   *  ensure；未抵達時 playSound 回 0、bgmPending 於 update 遲到補播。
   *  失敗只警告不崩潰，下次進關重試 */
  private ensureBgmTrack(key: string): void {
    ensureAudioFile(this, key); // 中央共用（第135輪，原本體搬至 ensureAudio.ts）
  }

  /** 一次性長音效播放（第132輪）：cache 缺席登記 pendingSfx 並背景
   * 重載，update 主步遲到補播（expireSteps 內）；已在 cache 直接播，
   * 聲道全滿照原版丟棄不登記 */
  private playOneShotSfx(key: string, vol: number, pri: number, expireSteps = 90): void {
    if (this.cache.audio.exists(key)) { audioMgr(this).playSound(key, vol, pri); return; }
    this.ensureBgmTrack(key);
    this.pendingSfx = this.pendingSfx.filter((e) => e.key !== key);
    this.pendingSfx.push({ key, vol, pri, expireMain: this.mainFrame - this.stepLag - this.fxDrainLag + expireSteps }); // backdate 第133/134輪
  }

  /** music_intro 起播（載入/WIN 畫面）：缺檔記 pending 並背景重載，
   * update 遲到補播（原 fire-and-forget，Boot stall 丟棄即整場靜音） */
  private playIntroMusic(): void {
    if (audioMgr(this).isPlaying('music_intro')) { this.introMusicPending = false; return; }
    this.ensureBgmTrack('music_intro');
    const id = audioMgr(this).playSound('music_intro', 30, PRI.UNINTERRUPTIBLE, true);
    this.introMusicPending = id === 0;
  }

  /** 英雄關主題曲（levels.ts 關卡對應：rafters=diamondhead/upgrade、
   *  sewer=ghostfreak/ripjaw/wildmutt、其餘 factory/micro=bg1；1_158.ls） */
  private missionBgmKey(heroId: string): string {
    return heroId === 'diamondhead' || heroId === 'upgrade' ? 'music_bg2'
      : heroId === 'ghostfreak' || heroId === 'ripjaw' || heroId === 'wildmutt'
        ? 'music_mainfloor' : 'music_bg1';
  }

  /** startMusic（1_158.ls）：vol30 UNINTERRUPTIBLE、member loop */
  private playBgm(key: string, force = false): void {
    if (key !== 'music_bg3' && key !== 'music_intro') this.ensureBgmTrack(key);
    if (!this.bgmUnlocked) { this.bgmKey = key; return; } // 解鎖後補播目前地圖曲
    // 同曲 guard：fadeOut 中的聲道不算在播，否則 fade 完音樂消失且無重播
    if (!force && this.bgmKey === key && audioMgr(this).isPlaying(key)
      && !audioMgr(this).isFadingOut(key)) return;
    if (!force) this.stopMusic(); // force（toggleMusic）照原版不停舊曲，雙份怪癖成立
    this.bgmKey = key;
    // startMusic 不檢查 g.musicEnabled（1_158.ls；全腳本僅 toggleMusic 讀寫
    // 該旗標）：原版怪癖——按鈕關音樂只停當前 BGM，進下一關 INTRO 又自動播
    this.musicEventId = audioMgr(this).playSound(key, 30, PRI.UNINTERRUPTIBLE, true);
    this.bgmPending = this.musicEventId === 0; // 缺檔回 0：遲到入 cache 後 update 補播
  }

  /** stopMusic（1_158.ls）：fadeOutSound(musicEventID, 0, 1.0) */
  private stopMusic(): void {
    if (this.musicEventId) audioMgr(this).fadeOutSound(this.musicEventId, 0, 1.0);
    this.musicEventId = 0;
    this.bgmPending = false; // 明確停樂不補播（toggle 關閉亦走此路）
  }

  /** toggleMusic（1_158.ls）：關閉停 BGM、開啟 startMusic 重播。
   * 原版 WIN/LOSE 守衛不可達（GAMESTATE_WIN 從未 setState、LOSE 僅 gameOver
   * 且全腳本無呼叫），故不設守衛，與原版可達行為一致。 */
  private toggleMusic(): void {
    this.musicEnabled = !this.musicEnabled;
    if (this.musicEnabled) {
      // startMusic 無條件再播一份、不停舊曲（1_158.ls:1570-1596）：musicEnabled
      // 為 false 帶進新關 INTRO 照播時按開關，原版同曲雙份重疊、舊份成孤兒
      // loop 到 stopAllSounds，照搬怪癖（force 繞過同曲 guard）
      if (this.bgmKey) this.playBgm(this.bgmKey, true);
    } else {
      this.stopMusic(); // toggleMusic -> stopMusic（1_158.ls）
    }
  }

  private roster(): AlienDef[] {
    // 輪盤列當階段名單（原版十位全 stage:1）；第二階段名單未實裝時
    // fallback 第一階段（比照 stageAliens），加入 stage:2 名單後自動切換
    const list = ALIENS.filter((a) => a.stage === this.stage);
    return list.length ? list : ALIENS.filter((a) => a.stage === 1);
  }

  private isUnlocked(a: AlienDef): boolean {
    if (a.id === 'alienx') {
      return ALIENS.filter((x) => x.stage === 1 && x.id !== 'alienx').every((x) => this.completed.has(x.id));
    }
    return true;
  }

  private stageAliens(): AlienDef[] {
    // 第二階段名單尚未實裝（ALIENS 無 stage:2）時 fallback 第一階段名單供重打：
    // 空陣列會使大廳 0 終端機/標記底座缺失、彈窗不開、Boss 門 every() 恆真半殘；
    // 日後加入 stage:2 名單自動切換。completed 保留，標記帶 check、門照常開。
    const list = ALIENS.filter((a) => a.stage === this.stage);
    return list.length ? list : ALIENS.filter((a) => a.stage === 1);
  }

  /** core 圖檔已載入就用 core-<name>，否則用 BootScene 生成的占位圖 */
  private coreTexture(name: string): string {
    return this.textures.exists(`core-${name}`) ? `core-${name}` : name;
  }

  private buildTerminals(): void {
    for (const t of this.terminals.values()) t.destroy();
    this.terminalLabels.forEach((t) => t.destroy());
    this.terminalLabels = [];
    this.terminals.clear();
    const list = this.stageAliens();
    list.forEach((a, i) => {
      const x = 180 + i * ((WORLD_W - 360) / Math.max(1, list.length - 1));
      const term = this.physics.add.staticImage(x, 300, this.coreTexture('terminal')).setOrigin(0.5, 1);
      term.setDepth(300);
      term.setTint(this.completed.has(a.id) ? 0x4a7a3a : this.isUnlocked(a) ? 0xffffff : 0x555555);
      this.terminals.set(a.id, term);
      // 名稱標籤用原版 omn_text_<id> 字圖（96x11 原尺寸）；無原版字圖的英雄不顯示文字
      const labelKey = `omn_text_${a.id === 'ripjaw' ? 'ripjaws' : a.id}`;
      if (this.textures.exists(labelKey)) {
        this.terminalLabels.push(
          this.add.image(x, 318, labelKey).setOrigin(0.5, 0).setDepth(301),
        );
      }
      // touched 判定在 update 以 collide 橢圓（size 60）檢查，不用 Arcade overlap
    });
  }

  private startMission(a: AlienDef): void {
    if (this.mission || this.inBossLevel) return; // 已完成任務可重打（原版標記/彈窗無完成封鎖，masteredhero 為首次完成訊息）
    if (!this.isUnlocked(a)) {
      audioMgr(this).playSound('b10_locked_mission', (0.8) * 100, PRI.LOW);

      return;
    }
    this.mission = a;
    this.ensureBgmTrack(this.missionBgmKey(a.id)); // 載入畫面期間背景下載本關 BGM
    // 任務關變體：小奇兵 Zoom / 大鋼牙 Swim（1_156/1_326.ls，LEVEL_DEFAULT_CHARS 判定）
    this.player.profileIdOverride = a.id === 'greymatter' ? 'greymatterzoom'
      : a.id === 'ripjaw' ? 'ripjawswim' : null;
    saveGame(this.completed, this.score); // GAMESTATE_CHANGE_LEVEL init：SaveManager.save()（1_158.ls）
    this.transform.setLocked(true); // 任務中鎖定該英雄，X 不開輪盤也不變回
    this.badgesGot = 0;
    // CHANGE_LEVEL -> SCREEN_LOAD_LEVEL -> SCREEN_GAME（1_158/1_97.ls）
    this.changeLevel('level', () => {
    this.loadMap(a.id); // 進入該英雄專屬迷宮地圖
    this.transform.beginExternalTransform(a); // 原版 Transform 30 幀序列，型態立即切換並鎖定該英雄
    // GAMESTATE_INTRO 35 幀 -> COUNTDOWN ready/go -> PLAY（1_158.ls）
    this.lockInput(35 + 60);
    this.afterFrames(35, () => this.countdown());
    if (!this.levelData) {
      // 無原版關卡的英雄（第二階段）才走舊迷宮生成；原版關卡 items 已由 loadMap 依
      // LAYER_ITEMS 生成（相撲卡/敵人/能量球/可破壞物位置全照原版）。
      for (const [bx, by] of this.currentMap.badges.slice(0, this.badgesPerMission)) {
        const b = this.collectibles.create(bx, by, this.textures.exists('badge') ? 'badge' : 'missing-placeholder') as Phaser.Physics.Arcade.Image;
        b.setOrigin(0.5, 1).setDepth(by); // badge 原圖 64x64 原尺寸不拉伸
        this.setupPickup(b, bx, by); // 影子/浮動相位/basePos 與串流版一致
        b.setData('latePickup', 'badge'); // 占位遲到換圖登記
      }
      this.spawnPatrol(5);
      this.spawnBarrels(3);
    }
    });
  }

  /** 在地圖空白處生成可破壞炸藥桶（core-barrel，未放入時用占位圖） */
  private spawnBarrels(n: number): void {
    const candidates: [number, number][] = [
      [470, 560], [780, 760], [1100, 620], [470, 300], [1100, 1000], [780, 220],
    ];
    let placed = 0;
    for (const [x, y] of candidates) {
      if (placed >= n) break;
      const inWall = this.currentMap.walls.some(
        ([wx, wy, ww, wh]) => x > wx - 40 && x < wx + ww + 40 && y > wy - 40 && y < wy + wh + 40,
      );
      const nearStart = Math.hypot(x - this.currentMap.start[0], y - this.currentMap.start[1]) < 220;
      if (inWall || nearStart) continue;
      const barrel = this.barrels.create(x, y, this.coreTexture('barrel')) as Breakable;
      // 近戰判定讀 baseY（外星人/小班兩處）：未設為 NaN，distY=NaN 使
      // NaN>range 為 false，Y 相距多遠都隔空命中；比照串流可破壞物補齊
      barrel.baseX = x; barrel.baseY = y; barrel.broken = false;
      barrel.setData('latePickup', 'core-barrel'); // 占位遲到換圖登記
      barrel.setOrigin(0.5, 1).setDepth(y);
      barrel.refreshBody();
      placed++;
    }
  }

  /** 登記 effect 物件：unloadLevel 銷毀、自然銷毀時自清單移除（防洩漏） */
  private trackEffect<T extends Phaser.GameObjects.GameObject>(obj: T): T {
    this.effectObjs.push(obj);
    obj.once('destroy', () => {
      const i = this.effectObjs.indexOf(obj);
      if (i >= 0) this.effectObjs.splice(i, 1);
    });
    return obj;
  }

  /** 爆炸閃光：橘色圓快速擴散淡出 */
  private explosionFlash(x: number, y: number): void {
    const flash = this.add.circle(x, y, 26, 0xffa726, 0.9).setDepth(y);
    this.trackEffect(flash);
    for (let i = 1; i <= 10; i++) { // 約 320ms 擴散淡出，凍結條件下不推進
      this.fxAfter(i, () => {
        if (!flash.active) return;
        flash.setScale(1 + (2.2 * i) / 10).setAlpha(0.9 * (1 - i / 10));
        if (i === 10) flash.destroy();
      });
    }
  }

  /**
   * 近戰揮擊殘影（比照 class_Effect_FourArmsAttackSwipe）：
   * 在角色前方生成弧形揮擊特效，透明度 80% → 40% → 消失快速淡出。
   */
  private meleeSwipe(dir: 1 | -1, range: number, startOffset = 0): void { // startOffset=批次逾期錨（第131輪）
    const h = this.player.form?.displayHeight ?? 66;
    const x = this.player.x + dir * this.player.displayWidth * 0.26; // 拳頭錨點
    const y = this.player.y - h * 0.55;
    const swipe = this.add
      .ellipse(x, y, range * 1.1, h * 0.9, 0xffffff, startOffset > 0 ? 0.4 : 0.8)
      .setOrigin(dir > 0 ? 0 : 1, 0.5)
      .setDepth(this.player.depth); // zSort 同公式 500+posY*10，無 +1（1_158.ls）
    this.trackEffect(swipe);
    // 原版 swipe 特效 3 幀 blend 80/40/40 後 kill（1_353/1_354/1_367.ls），不放大
    if (startOffset === 0) this.fxAfter(1, () => { if (swipe.active) swipe.setAlpha(0.4); });
    this.fxAfter(Math.max(1, 3 - startOffset), () => swipe.destroy());
  }

  /**
   * 可破壞物受擊（class_BreakableObject.takeDamage，1_242.ls）：
   * 未破 -> STATE_SHAKING 7 幀（+3,-3,+3,-3,+2,-2,0）；破 -> STATE_BREAKING。
   * 舊迷宮 fallback 炸藥桶無 def，維持一擊爆炸。
   */
  /** 換圖後依新 texture 重套 reg origin（無 reg 者回腳底，與生成路徑一致；
      缺圖占位換 hilite/after 時不沿用前一張圖的 reg origin） */
  private applyBreakableReg(b: Breakable): void {
    const reg = BREAKABLE_REG[b.texture.key];
    if (reg) b.setOrigin(reg[0], reg[1]);
    else b.setOrigin(0.5, 1);
  }

  private damageBreakable(b: Breakable, dmg: number): void {
    if (!b.active || b.broken) return;
    if (b.getData('pendingSpawn') || b.getData('pendingDestroy')) return;
    if (!b.def) { if (dmg > 0) this.explodeBarrel(b); return; } // damage=0 只 shaking 不破（1_242/1_294.ls）
    b.hp -= dmg;
    if (b.hp <= 0) { b.setX(b.baseX); this.breakBreakable(b); return; }
    // 世代 token：7 幀內再受擊重啟 shaking，舊序列回呼不得交錯覆寫相位
    const token = ((b.getData('shakeSeq') as number) ?? 0) + 1;
    b.setData('shakeSeq', token);
    const seq = [3, -3, 3, -3, 2, -2, 0]; // STATE_SHAKING stateAge 1..7
    seq.forEach((dx, i) => {
      this.fxAfter(i, () => { // shake 首幀立即（近戰路徑基準，1_242.ls:40-92）
        if (b.active && !b.broken && b.getData('shakeSeq') === token) b.setX(b.baseX + dx);
      });
    });
  }

  /**
   * 可破壞物破壞（1_242.ls STATE_BREAKING/BROKEN + 各子類 break()）：
   * breakFrames 逐幀（小物 hilite x3；爆炸桶 _2/_1 交替 26f+hilite/空/hilite；
   * 大型 persistent 直接換 after 圖）、awardPoints(500)、爆炸音效 vol80；
   * 非 persistent 消失並依 (100-血量%)*0.75% 機率掉能量球（launch）。
   */
  /**
   * splashAttackCheck（1_158.ls）：dist = dx^2 + (dy/0.8)^2 - targetSize^2，
   * <= range^2 且 lineOfSight 通才命中；attenuate 時傷害 * (1 - dist/range^2)。
   * 回傳衰減後傷害，未命中回傳 0。
   */
  private splashDamage(
    srcX: number, srcY: number, tx: number, ty: number,
    targetSize: number, range: number, damage: number, attenuate: boolean,
  ): number {
    const distX = tx - srcX;
    const distY = (ty - srcY) / 0.8; // VERTICAL_SCALAR
    const dist = distX * distX + distY * distY - targetSize * targetSize;
    if (dist > range * range) return 0;
    if (this.levelData && !lineOfSight(this.levelData, srcX, srcY, tx, ty)) return 0;
    return attenuate ? damage * (1 - dist / (range * range)) : damage;
  }

  /** 鑽石子彈命中 burst（class_Effect_DiamondheadProjectileBurst 1_362.ls）+ splat vol30 */
  private diamondheadSplat(x: number, groundY: number, visualY: number, flipX: boolean): void {
    // burst pos/posZ = 子彈當下（1_362.ls）：depth 依地面 posY 非視覺 y
    this.playCharEffect('diamondheadProjectileBurst', x, groundY, groundY - visualY, flipX ? -1 : 1);
    audioMgr(this).playSound('diamondhead_splat', (0.3) * 100, PRI.LOW);
  }

  /**
   * 逐幀播放原圖影格序列（30fps，原尺寸不拉伸），播完自動銷毀。
   * 有 reg point 的影格（EFFECT_REG）以 reg 為 origin（Director sprite loc
   * 即 reg point 位置，class_Actor.paint 1_62.ls：loc = pos - posZ）；
   * flipX 時 origin x 取 1-regX（flipH 鏡像 reg）。無 reg 者維持腳底 origin。
   */
  private playEffectFrames(
    keys: string[], x: number, y: number, flipX = false,
    alpha: number | number[] = 1, groundY?: number,
    follow?: () => [number, number] | null, // 每幀 setPos 跟隨（bot 攻擊特效）
    startOffset = 0, // 批次逾期錨（第131輪）：跳過已逾期幀、總時長不延長
  ): void {
    if (!keys.length) return;
    const firstValid = keys.find((k) => this.textures.exists(k));
    // 全幀缺圖但仍在背景補載：blank 占位照原時序排程，showAt 逐幀
    // 重查、遲到幀抵達即接上；永久缺檔維持不播（fallback 由呼叫端）
    if (!firstValid && !keys.some((k) => isBootPendingActive(k))) return;
    if (!firstValid) this.ensureBlankTexture();
    const alphaAt = (i: number) => (Array.isArray(alpha) ? alpha[i] ?? 1 : alpha);
    const applyFrame = (img: Phaser.GameObjects.Image, key: string) => {
      img.setTexture(key);
      const reg = EFFECT_REG[key.replace(/^obj-/, '')] ?? FRAME_REG[key];
      if (reg) img.setOrigin(flipX ? 1 - reg[0] : reg[0], reg[1]);
      else img.setOrigin(0.5, 1);
    };
    const img = this.add.image(x, y, firstValid ?? 'blank-1px')
      .setFlipX(flipX).setDepth(groundY ?? y).setAlpha(alphaAt(Math.min(startOffset, keys.length - 1))); // zSort locZ=500+posY*10 無額外偏移（1_158.ls）
    this.trackEffect(img);
    // 缺幀照佔一幀（member(0) 空幀，1_166.ls），不壓縮後續時序
    const showAt = (i: number) => {
      if (!img.active) return;
      const fp = follow?.();
      if (fp) img.setPosition(fp[0], fp[1]).setDepth(fp[1] + ((groundY ?? y) - y)); // depth 隨 follow 地面 y 更新
      const key = keys[i];
      if (key && this.textures.exists(key)) {
        applyFrame(img, key);
        img.setVisible(true).setAlpha(alphaAt(i));
      } else {
        img.setVisible(false);
      }
    };
    const start = Math.min(startOffset, keys.length - 1);
    showAt(start);
    keys.forEach((_key, i) => {
      if (i <= start) return;
      // follow 特效 showAt 排 late：同幀 owner 抖動先行（第135輪）
      this.fxAfter(i - start, () => showAt(i), !!follow);
    });
    this.fxAfter(keys.length - start, () => img.destroy());
  }

  /** 爆炸特效（class_Effect_*）：pos 為原版 actor pos，posZ 為離地高度 */
  private playExplosion(
    kind: keyof typeof EFFECT_FRAMES, x: number, y: number, posZ: number, flipX = false,
  ): void {
    this.playEffectFrames([...EFFECT_FRAMES[kind]], x, y - posZ, flipX, 1, y);
  }

  /**
   * 角色攻擊特效（class_Effect_*，effectSequences.ts）：pos 為原版 actor
   * pos、posZ 為離地高度、dir 決定 flipH（class_Effect 1_165.ls）。
   * 影格未填入回傳 false，呼叫端走 meleeSwipe 等占位 fallback。
   */
  private playCharEffect(
    key: string, x: number, y: number, posZ: number, dir: number,
    follow?: () => [number, number] | null, startOffset = 0,
  ): boolean {
    const seq = EFFECT_SEQUENCES[key];
    if (!seq || !seq.frames.some((f) => this.textures.exists(f)
      || isBootPendingActive(f))) return false; // 永久缺檔回 false 走 swipe fallback
    this.playEffectFrames(seq.frames, x, y - posZ, dir < 0, seq.alphas ?? 1, y,
      follow ? () => { const p = follow(); return p ? [p[0], p[1] - posZ] : null; } : undefined,
      startOffset);
    return true;
  }

  private breakBreakable(b: Breakable): void {
    b.broken = true;
    const def = b.def;
    this.score += 500; // points（全可破壞物皆 500）
    // footprint 破壞當下不解除（1_242.ls）：只在 despawn/removeObject 時
    // unmark；persistent 破後仍擋路（isNavTilePassable mod256<>0，1_92.ls）
    if (def.explosive) {
      // class_BreakableObject_ExplosiveBarrel（1_253.ls）：breakFrames _2/_1 交替
      // 26 幀，stateAge=26 才 explode()；之後 hilite/空/hilite。
      const frames: (string | null)[] = [];
      for (let i = 0; i < 26; i++) frames.push(i % 2 ? 'obj-explosivebarrel_1' : 'obj-explosivebarrel_2');
      frames.push(def.hilite ?? null, null, def.hilite ?? null);
      frames.forEach((key, i) => {
        this.fxAfter(i + 1, () => { // 爆炸桶幀序延後 1 幀（1_242/1_253.ls）
          if (!b.active) return;
          if (key && this.textures.exists(key)) { b.setTexture(key).setScale(1).setVisible(true); this.applyBreakableReg(b); }
          else b.setVisible(false);
        });
      });
      this.fxAfter(25, () => { if (b.active) this.explodeBarrelAt(b.baseX, b.baseY - TILE_SIZE / 2, b); }); // stateAge26 explode、近戰基準 fxAfter(25)；despawn(kill) 後不爆炸、重生未破（1_242.ls）
      this.fxAfter(frames.length + 1, () => this.finishBreak(b)); // 幀序 +1，finish 同步 +1
      return;
    }
    if (def.sound) {
      audioMgr(this).playSound(def.sound, (0.8) * 100, PRI.LOW);
    }
    // break() 爆炸特效 posZ40（各子類 1_244~1_332.ls）；pos = basePos
    // （tile 中心 + offset，即 baseX, baseY - TILE_SIZE/2）
    this.playExplosion(def.effect ?? 'object', b.baseX, b.baseY - TILE_SIZE / 2, 40);
    if (def.persistent) {
      if (def.after && this.textures.exists(def.after)) { b.setTexture(def.after).setScale(1); this.applyBreakableReg(b); }
      else { b.setVisible(false); b.setData('keepHidden', true); } // after 缺圖不留未破圖 stale（安全 fallback），pendingReveal 亦不可顯示；footprint 仍擋路
      b.disableBody(false, false); // 只停 body、保留 active：disableBody(true) 會清 active，延後寫 streamState 的守衛永不成立、離開回來重生未破刷分；after 圖留場景、footprint 仍擋路（1_242.ls）
      // STATE_BROKEN 首幀才寫 itemsState=#STATE_BROKEN（1_242.ls:80）：
      // BREAKING 窗口內 despawn 重生為未破全血，故延後寫入並查 active
      if (b.streamKey) {
        const key = b.streamKey;
        this.fxAfter(3, () => {
          if (b.active && this.streamObjs.get(key) === b) {
            this.streamState.set(key, 'broken');
          }
        });
      }
      return;
    }
    // hilite 延後 1 幀顯示、共 3 幀，finishBreak fxAfter(4)（1_242.ls:40-92）
    this.fxAfter(1, () => {
      if (!b.active) return;
      if (def.hilite && this.textures.exists(def.hilite)) { b.setTexture(def.hilite).setScale(1); this.applyBreakableReg(b); }
      else b.setVisible(false); // hilite 缺圖不留完整圖 stale 至 finishBreak
    });
    this.fxAfter(4, () => this.finishBreak(b));
  }

  private finishBreak(b: Breakable): void {
    if (!b.active) return;
    const { baseX: x, baseY: y } = b;
    // STATE_BROKEN 非 persistent：itemsState=VOID + kill（1_242.ls:82-83）；
    // footprint 此時（removeObject）才解除
    if (b.streamKey) {
      this.streamState.set(b.streamKey, 'void');
      if (this.streamObjs.get(b.streamKey) === b) this.streamObjs.delete(b.streamKey);
    }
    if (this.navGrid && b.def) {
      markFootprint(this.navGrid, b.baseX, b.baseY - TILE_SIZE / 2, b.def.footprint, -1);
    }
    b.destroy();
    // 掉能量球機率（1_242.ls）：random(100) <= (100 - 玩家血量%) * 0.75
    // Lingo random(100) 回 1..100 整數、health 為整數（1_242.ls）：
    // 滿血與 99 血（門檻 0.75）機率皆 0
    if (Phaser.Math.Between(1, 100) <= (100 - Math.floor(this.player.hp)) * 0.75) {
      const key = this.textures.exists('energy_01') ? 'energy_01' : this.coreTexture('orb-heal');
      const oy = y - TILE_SIZE / 2; // 原版於 me.pos（basePos 中心）生成（1_242.ls）
      const orb = this.healOrbs.create(x, oy, key) as Phaser.Physics.Arcade.Sprite;
      orb.setOrigin(0.5, 0.5).setDepth(oy);
      if (key === 'energy_01') this.startFxAnim(orb, 'energy-orb');
      this.setupPickup(orb as unknown as Phaser.Physics.Arcade.Image, x, oy, true); // launch()
      orb.setData('objSeq', this.objSeqCounter++); // addObject append 尾（1_158.ls）
      orb.setData('latePickup', 'energy'); // 占位遲到換圖登記
      this.hidePendingSpawn(orb as unknown as Phaser.GameObjects.Image); // 生成幀不 update/不顯示
    }
  }

  /**
   * 爆炸桶 explode()（1_253.ls）：BarrelExplosion 特效（gastank_exp_001~018，
   * posZ20）、對所有角色 splashAttackCheck(range150, damage50, attenuate=1)、
   * 對可破壞物 splashAttackCheck(150, 50)（無衰減）、b10_explosion3 vol80。
   * pos 為桶 basePos（tile 中心）。
   */
  private explodeBarrelAt(x: number, y: number, self?: Breakable): void {
    this.playExplosion('barrel', x, y, 20); // posZ=20（1_253.ls）
    audioMgr(this).playSound('b10_explosion3', (0.8) * 100, PRI.LOW);

    [...this.enemies.getChildren()].forEach((obj) => {
      const e = obj as Enemy;
      if (!e.active || e.aiDead) return;
      const dmg = this.splashDamage(x, y, e.x, e.y, e.charSize, 150, 50, true);
      if (dmg > 0) this.damageEnemy(e, dmg, x);
    });
    // 玩家同為角色（getCharacters 含 player），CHAR_SIZE 依型態（全域表，
    // 含 greymatterzoom/ripjawswim 變體，1_158.ls）
    const pdmg = this.splashDamage(
      x, y, this.player.x, this.player.y, CHAR_SIZE[this.player.profileIdOverride ?? this.player.charId] ?? 20, 150, 50, true,
    );
    if (pdmg > 0) this.hurtPlayer(pdmg, x);
    [...this.barrels.getChildren()].forEach((obj) => {
      const b = obj as Breakable;
      if (!b.active || b.broken || b === self || !b.def) return;
      const dmg = this.splashDamage(x, y, b.baseX, b.baseY - TILE_SIZE / 2, b.def.size, 150, 50, false);
      if (dmg > 0) this.damageBreakable(b, dmg);
    });
  }

  /** 舊迷宮 fallback 炸藥桶爆炸（無原版 def 時） */
  private explodeBarrel(barrel: Phaser.Physics.Arcade.Image): void {
    if (!barrel.active) return;
    const { x, y } = barrel;
    // 串流可破壞物破後 broken=true 使子彈迴圈 break、後續子彈穿過；
    // fallback 桶只 destroy 不設 broken 時，同幀第二發仍被已不存在的
    // 桶吃掉（payoff+kill，damageBreakable 因 !active 不重複計分）（第147輪）
    (barrel as Breakable).broken = true;
    barrel.destroy();
    this.score += 50;
    this.explodeBarrelAt(x, y - TILE_SIZE / 2);
  }

  private completeMission(doneArg?: AlienDef): void {
    const done = doneArg ?? this.mission;
    if (!done) return;
    // 結算取代死亡狀態：同幀致命彈 pending DEAD/死亡序列已啟動時，
    // 取消死亡 45f/75f 排程並清 busy/invincible（否則 hp<=0 帶進
    // 下一關、busy 永不清軟鎖；hp 由 loadMap 入口還原）
    this.stateSeq++;
    this.player.busy = false; this.player.invincible = false;
    this.pendingBenRespawn = false; this.transform.shadowFormId = null;
    // 結算取代 CHANGE_LEVEL：淡出期 WINNER 密技進結算時 stateSeq++
    // 取消了 showLoadScreen，worldFrozen/changeLevelPhase 若不清，
    // 回大廳後 AI/碰撞/標記全閘住無法再接任務（半軟鎖）
    this.worldFrozen = false; this.changeLevelPhase = false;
    this.inputLockFrame = 0; // 同理：changeLevel 的 lockInput(99999) 未清會蓋住結算/回大廳鎖、約55分鐘不能操作
    this.allFade = null; this.allFader?.setVisible(false); // 同理：淡出黑幕未清會蓋住結算訊息至 210f
    this.settlingMission = done;
    // 結算入口使彈窗 X 延遲佇列失效（比照 prepareForceJump）：
    // 彈窗按住 X 接受、關窗後 1 幀內 WINNER 進結算，佇列執行時
    // changeLevelPhase/mission 皆 false 會誤落 cancel 分支在結算期
    // 開輪盤，型態/能量脫鉤（第115輪）
    this.popupQueueSeq++;
    // 任務進行中他分頁清檔、重打已完成英雄：wasCompleted 以舊血統
    // 複本判定，240f saveGame delta 不含該 id（相對舊 baseline 非
    // 新增），新血統磁碟永不記這次完成、回大廳 resync 變未完成。
    // 結算入口先 resync 換 baseline 為磁碟快照再重算（比照 Boss 門；
    // 不 loadMap/buildTerminals，240f 回大廳本就會重建）（第147輪）
    if (isStaleLineage()
      || hasUnincorporatedProgress(this.completed, this.score, this.stage)) { // 同血統推進/stale 未完成同型（第148輪）
      noteExternalProgress(); // 繞 resync 1 秒節流（epoch 檢查在 progress 分支）
      const sess = resyncAfterExternalClear(this.completed, this.score, this.stage);
      if (sess) {
        this.completed = new Set(sess.completed);
        this.score = sess.points;
        this.displayScore = sess.points;
        this.scoreTarget = sess.points;
        this.scoreStart = sess.points;
        this.scoreTicks = 0;
        this.stage = sess.stage;
      }
    }
    const wasCompleted = this.completed.has(done.id);
    // missionCompleted 原版在 MISSION_COMPLETE 第 240 幀才標記（1_158.ls），
    // 期間以密技跳關不算完成；justBeatMission 只在首次完成時成立
    this.mission = null;
    this.transform.setLocked(false);
    this.transform.energyDurationFrames = TransformSystem.ENERGY_FRAMES; // 大廳 900 幀
    // clearEnergy 不取消 transforming：變身/變回序列中進結算時序列續播
    // 覆蓋 victory、finishTransform 恢復 body 使結算期可受傷/死亡。
    // cancelForLevelChange 一併清 transforming/pendingForm/seqFrames/fx
    // （locked 上行已解除、其內 locked=false 無副作用），須在 victory 前
    this.transform.cancelForLevelChange();
    this.settlePhase = true; // MISSION_COMPLETE：collisions/projectiles 照跑（1_158.ls:603）
    this.attackSeq++; // VICTORY(7) 中斷 ATTACK(2)，取消未觸發 age 回呼
    // GAMESTATE_MISSION_COMPLETE（1_158.ls）：player queue ACTION_VICTORY
    // （1_336/1_338.ls，immobile/無敵）、其他角色 queue ACTION_READY（不清除敵人）
    this.enemies.getChildren().forEach((obj) => {
      const e = obj as Enemy;
      e.setVelocity(0, 0);
      e.aiState = 'idle';
      // queue READY 須取消進行中 ATTACK：attackToken 遞增使遠程
      // burst/子彈與近戰抖動 fxAfter 失效（原結算畫面敵人續開火），
      // attack busy 清除使影格切 ready；hit busy/pending HIT/DEAD
      // 保留（HIT 優先於 READY、死亡得分照常）
      e.setData('attackToken', ((e.getData('attackToken') as number) ?? 0) + 1);
      if (e.getData('animBusyAction') === 'attack') e.aiBusyUntil = 0;
    });
    this.player.stopMoving();
    this.pendingPlayerAction = null; // VICTORY(7) 取代 pending HIT（1_69.ls）
    this.player.playAction('victory', { startFrame: this.logicalFrame() }); // 碰撞尾觸發 backdate（第127輪）
    // GAMESTATE_MISSION_COMPLETE（1_158.ls）：init stopMusic + b10_game_win vol60；
    // 20f awesome / 80f missioncomplete|masteredhero / 150f progresssaved /
    // 210f stopMusic + fadeAllToBlack(20) / 240f 直接重載大廳（不經載入畫面）
    this.stopMusic();
    this.playOneShotSfx('b10_game_win', 60, PRI.UNINTERRUPTIBLE); // 1_158.ls
    this.lockInput(240 + 175 + 60);
    const at = (frames: number, fn: () => void) => this.afterFrames(frames, fn);
    at(20, () => this.showHudMessage('awesome', 45));
    // 80f（1_158.ls）：已完成過（重打）missioncomplete、首次完成 masteredhero
    at(80, () => this.showHudMessage(wasCompleted ? 'misscomp' : 'mastered', 45));
    at(150, () => this.showHudMessage('progress', 45));
    at(210, () => { this.stopMusic(); this.fadeAllToBlack(20); }); // 1_158.ls
    at(240, () => {
      this.settlingMission = null;
      // 結算 8 秒窗口內他分頁才清檔/推進：入口 resync 已過，重打
      // 已完成英雄 delta 不含該 id 仍被吞、justBeat/count/allDone
      // 以舊複本判定不播 allcomplete/bossunlock；存檔前再 resync
      // 一次並以新複本重算 justBeat（wasCompleted 僅供 80f 訊息）。
      // 正常路徑 baseline=磁碟不誤觸；stage 翻轉後 buildTerminals/
      // loadMap 本在其後（第150輪）
      if (isStaleLineage()
        || hasUnincorporatedProgress(this.completed, this.score, this.stage)) {
        noteExternalProgress();
        const sess = resyncAfterExternalClear(this.completed, this.score, this.stage);
        if (sess) {
          this.completed = new Set(sess.completed);
          this.score = sess.points;
          this.displayScore = sess.points;
          this.scoreTarget = sess.points;
          this.scoreStart = sess.points;
          this.scoreTicks = 0;
          this.stage = sess.stage;
        }
      }
      const justBeat = !this.completed.has(done.id);
      if (justBeat) this.completed.add(done.id);
      saveGame(this.completed, this.score); // MISSION_COMPLETE 240f：標記完成後 SaveManager.save()（1_158.ls）
      // 240f jumpToFrame(SCREEN_GAME-1) 直接重載大廳（1_158.ls），不經
      // CHANGE_LEVEL/SCREEN_LOAD_LEVEL；大廳 INTRO 35f 後 MISSION_COUNT/COUNTDOWN
      this.stateSeq++; // 新狀態取代舊序列（setState 語意）
      this.settlePhase = false; // 回大廳 INTRO/MISSION_COUNT/COUNTDOWN
      this.player.profileIdOverride = null;
      this.player.setForm(null);
      this.buildTerminals();
      this.loadMap('lobby'); // loadMap 會把終端機移到原版任務標記位置
      // 結算初始鎖 240+175+60 以首次完成計；lockInput 只延不縮，
      // 不先清零重打路徑 35+60 會被舊鎖蓋住、COUNTDOWN 後多鎖
      // 約 140 幀不能操作（第115輪）。240f 到點舊鎖本應只剩
      // 175+60，兩分支皆重新上鎖，清零安全
      this.inputLockFrame = 0;
      if (!justBeat) {
        // 重打完成：原版 INTRO 後直接 COUNTDOWN，不進 MISSION_COUNT、不自動進 Boss
        this.lockInput(35 + 60);
        this.afterFrames(35, () => this.countdown());
        return;
      }
      // 鎖長依全破與否：未全破 countdown 在 35+100 啟動、只鎖 60，
      // 一律鎖 35+175+60 會因 lockInput 只延不縮多鎖 75 幀（第116輪）
      const count = this.stageAliens().filter((a) => this.completed.has(a.id)).length;
      const allDone = count >= this.stageAliens().length;
      this.lockInput(35 + (allDone ? 175 : 100) + 60);
      // INTRO 35f 後才 MISSION_COUNT（1_158.ls），congratulations 延後 35f
      // GAMESTATE_MISSION_COUNT（1_158.ls）：congratulations 45f ->
      // beaten0X/allcomplete 45f -> 未全破 100f COUNTDOWN；全破 100f
      // bossunlocked 75f -> 175f 一律 COUNTDOWN 回大廳自由活動，進 Boss
      // 靠碰 Boss 門（class_BossDoor 1_133.ls），不自動傳送
      at(35, () => this.showHudMessage('congratulations', 45));
      at(35 + 45, () =>
        this.showHudMessage(allDone ? 'allcomplete' : `${count}of`, 45)); // 全破判定照本階段名單長度，非硬編碼 10
      if (allDone) {
        this.ensureWinFlash(); // 全破後 Boss/WIN 在即，背景預載 win_screen
        at(35 + 100, () => this.showHudMessage('bossunlock', 74, false)); // 無 b10_miss_window（1_158.ls）
        at(35 + 175, () => this.countdown());
      } else {
        at(35 + 100, () => this.countdown());
        // 用戶 2026-12-24 新增偏離原版：首次完成第 2/4/6/8 個任務回大廳
        // 觸發 Boss 遭遇戰（justBeat 才算、重打不觸發；同一進度只觸發
        // 一次，存檔 encounterDoneForCount 防 F5 重觸發）。countdown
        // （35+100 起、鎖 60）結束後才登場，彈窗/選單中由 tryStart 延後
        if (!ENCOUNTER_TEST_MODE && count >= 2 && count < 10 && count % 2 === 0
          && getEncounterDoneForCount() < count) {
          const encCount = count;
          this.afterFrames(35 + 100 + 60, () => this.tryStartEncounter(encCount));
        }
      }
    });
  }

  /**
   * 用戶 2026-12-24 新增偏離原版：Boss 大廳遭遇戰登場。
   * ENCOUNTER! 橫幅（定版圖切上下半、原版滑入白閃 45f、b10_miss_window
   * vol80 學 AWESOME!，無警報聲）-> Boss 落下固定落點 tile (102,45)
   * （大廳中央水平走廊、事先決定避免卡牆）-> 血量原 Boss 關 50%、
   * 攻擊/行為完全複用現有 Boss AI。登場期間終端機鎖定、BGM Boss 曲
   * （music_bg1，同 Boss 關 factory 主題）。
   */
  private tryStartEncounter(encCount: number, testMode = false): void {
    if (this.encounterActive || this.mission || this.inBossLevel) return;
    // 彈窗開著/選單中不觸發：延後重試至大廳自由狀態（進度未標記不遺失）
    // ENCOUNTER! 順序在 CONTINUE TRAINING 之後：開場序列未完或有橫幅
    // 播放中（msgState）一律延後，不搶在 continue 前面
    if (this.logicalFrame() < this.encounterNotBeforeFrame || this.msgState
      || this.popupAlien || this.worldFrozen || this.screenWait || this.settlePhase
      || this.inputLocked()) {
      this.afterFrames(15, () => this.tryStartEncounter(encCount, testMode));
      return;
    }
    // 測試模式不查/不寫進度標記，避免污染正式觸發紀錄
    if (!testMode && getEncounterDoneForCount() >= encCount) return; // 已觸發過不重複
    if (!testMode) markEncounterDoneForCount(encCount); // 先標記防 F5/重入重觸發
    this.encounterActive = true;
    this.bossBarShown = false;
    this.lastBossBucket = 50;
    this.ensureBgmTrack('music_bg2');
    this.playBgm('music_bg2'); // 遭遇戰曲：Rafters 主題（用戶 2026-12-24 指定，循環）
    this.showHudMessage('encounter', 45); // 含 b10_miss_window vol80
    // 橫幅滑入後 Boss 自落點上方落下（30f tween，落下期間不攻擊）
    this.afterFrames(20, () => {
      if (!this.encounterActive) return; // 期間已結束（玩家死亡等）
      const landX = 102 * TILE_SIZE + TILE_SIZE / 2;
      const landY = 45 * TILE_SIZE + TILE_SIZE / 2;
      this.spawnBossAt(landX, landY - 320);
      const boss = this.bossRef;
      if (!boss) return;
      boss.hp = ENCOUNTER_TEST_MODE ? 10 : 700; // 正式：700（用戶 2026-12-24 定）；測試：10
      boss.maxHp = boss.hp;
      boss.setData('encounterDrop', true);
      (boss.body as Phaser.Physics.Arcade.Body).enable = false;
      this.tweens.add({
        targets: boss, y: landY, duration: 1000, ease: 'Quad.easeIn',
        onComplete: () => {
          if (!boss.active) return;
          boss.setData('encounterDrop', false);
          (boss.body as Phaser.Physics.Arcade.Body).enable = true;
          this.initBossAI(boss); // 落地才開始決策（初始延遲照原版）
        },
      });
    });
  }

  /** 用戶新增遭遇戰擊退結算：照原版 AWESOME 規律（停 BGM +
   * b10_game_win vol60、20f 後 AWESOME! 含 b10_miss_window），
   * 掉能量球回血；不進 WIN_GAME、不清存檔、不給任務進度獎勵。
   * 之後 BGM 回大廳曲、終端機解鎖（encounterActive 清除）。 */
  private onEncounterBossDefeated(bx: number, by: number): void {
    audioMgr(this).stopSound('boss_spin');
    this.stopMusic();
    this.playOneShotSfx('b10_game_win', 60, PRI.UNINTERRUPTIBLE);
    this.afterFrames(20, () => this.showHudMessage('awesome', 45));
    // 掉能量球（現有 healOrbs + setupPickup launch 機制，落點 Boss 位置）
    const key = this.textures.exists('energy_01') ? 'energy_01' : this.coreTexture('orb-heal');
    const orb = this.healOrbs.create(bx, by, key) as Phaser.Physics.Arcade.Sprite;
    orb.setOrigin(0.5, 0.5).setDepth(by);
    if (key === 'energy_01') this.startFxAnim(orb, 'energy-orb');
    this.setupPickup(orb as unknown as Phaser.Physics.Arcade.Image, bx, by, true);
    orb.setData('objSeq', this.objSeqCounter++);
    orb.setData('latePickup', 'energy');
    this.hidePendingSpawn(orb as unknown as Phaser.GameObjects.Image);
    saveGame(this.completed, this.score); // 擊退分數入存檔（進度不變）
    this.afterFrames(20 + 45, () => {
      this.encounterActive = false;
      this.bossBarShown = false;
      this.playBgm('music_bg3'); // 回大廳曲
    });
  }

  private startBoss(): void {
    if (this.bossActive) return;
    this.ensureWinFlash(); // Boss 勝即 WIN，背景預載 win_screen
    this.ensureBgmTrack('music_bg1'); // Boss factory 主題曲延後載入
    this.winGameStarted = false;
    saveGame(this.completed, this.score); // GAMESTATE_CHANGE_LEVEL（進 Boss 關）save（1_158.ls）
    this.bossActive = true; // 轉場守衛（原版 bossActive 為血條 latch，見 bossBarShown）
    // 新 class_Game 以小班生成：型態/能量/錶盤重置（1_158.ls loadLevel）
    this.player.profileIdOverride = null;
    this.player.setForm(null);
    this.transform.clearEnergy();
    this.bossBarShown = false; // init hideBossHealth（1_158.ls）
    this.lastBossBucket = 50; // init setBossHealth(1.0)（1_158.ls）
    this.transform.energyDurationFrames = TransformSystem.ENERGY_FRAMES_BOSS; // 450 幀（1_158.ls）
    // CHANGE_LEVEL -> SCREEN_LOAD_BOSS（levelID=12，1_158/1_299.ls）
    this.changeLevel('boss', () => {
    this.loadMap(this.stage === 1 ? 'boss_albedo' : 'boss_aggregor');
    this.inBossLevel = true; // 新 class_Game levelID=12 才換 HUD（1_158/1_73.ls）
    this.lockInput(35 + 60);
    this.afterFrames(35, () => this.countdown());
    // Boss 照原版串流生成（spawnObject TILE_ENEMY_BOSS=60，1_158.ls:1159）：
    // 玩家走到 spawnRect 涵蓋 Boss tile 才生成，INTRO/COUNTDOWN 不存在；
    // 第二階段無原版 layout（fallback 迷宮）才立即生成
    if (!this.levelData) this.spawnBossAt(WORLD_W / 2, 520);
    });
  }

  /** spawnEnemy(#CHAR_BOSS)（1_158.ls:1262-1311）：boss/bossController
   * 生成時才設定、50% 朝左、控制器初始延遲 3~24f 自生成幀起算 */
  private spawnBossAt(bossX: number, bossY: number): void {
    const bossId = this.stage === 1 ? 'albedo' : 'aggregor';
    // 生成即用真影格 ready 首幀（boss_run_5）原尺寸，缺幀才占位拉伸（安全 fallback）
    const readySeq = ACTION_SEQUENCES.boss.ready;
    const readyFrame = readySeq ? expandActionSeq(readySeq, 1)[0] : '';
    const useReal = !!readyFrame && this.textures.exists(readyFrame);
    const boss = this.enemies.create(
      bossX,
      bossY,
      useReal ? readyFrame : resolveStateTextureKey(this.textures, bossId, 'default'),
    ) as Enemy;
    if (!useReal) boss.setDisplaySize(160 * boss.frame.width / boss.frame.height, 160); // 占位等比（missing-placeholder 32x32 亦不拉伸）
    boss.setOrigin(0.5, 1).setCollideWorldBounds(true);
    const bp = ENEMY_PARAMS.boss;
    boss.hp = bp.health; boss.maxHp = bp.health;
    boss.charSpeed = bp.speed; boss.charPower = bp.power;
    boss.charRange = bp.range; boss.charSize = bp.size;
    this.bossRef = boss;
    boss.atkCd = 0;
    boss.isBoss = true;
    boss.setData('kind', 'boss');
    boss.setData('placeholderId', bossId);
    if (Phaser.Math.Between(1, 2) === 1) boss.setFlipX(true); // spawnEnemy 50% 朝左（1_158.ls）
    if (useReal) this.setFrameOrigin(boss); // reg origin（含 flipX 鏡像）
    this.attachShadow(boss, bp.size * 2);
    this.initBossAI(boss); // 控制器建構即 reset（1_64.ls:37-43）
    boss.setVisible(false).setData('pendingSpawn', true); // 生成幀不 update/不顯示
  }

  /**
   * Boss 死亡動作（class_Action_Boss_Dead 1_135.ls，70 幀）：
   * age1 awardPoints(1000000)（damageEnemy 已加）+ foreColor=0、age2 =255；
   * age41/45/47/48/50/51/52/53/54 BigRobotExplosion（x 偏移 *Dir、posZ
   * 30/69/131/93/-9/23/73/30/69，41/47/50/52/54 伴 b10_explosion3 vol40）；
   * age61~69 blend 90->10 淡出；age70 kill + game.bossDead()（-> WIN_GAME）。
   */
  private bossDeathSequence(e: Enemy, overdue = 0): void { // overdue=pending 逾期消費錨定（第129輪，fx 域、cap2）
    // 批次補步 backdate 由 fxAfter 中央減 stepLag（第125輪），
    // 死亡影格/爆炸/淡出/age70 不晚邏輯幀 1-2 幀
    e.aiDead = true;
    e.setAlpha(1); // PHASE 格死亡 paint 跳過 aiDead，0.3 殘留至 age61 淡出會亮度突跳
    // dead 序列 70 幀（1_135.ls boss_hit/boss_hit_pink 交替閃爍）
    e.animAction = undefined;
    const seq = this.stateSeq;
    // age1 當幀立即套 dead 首幀 boss_hit（1_135.ls mem 首幀）：consume
    // pending 後 aiDead 使 bossFrame 不再跑，不立即套會殘留前一 action
    // 影格一幀、整段幀序晚 1 幀（index68 未渲染即 destroy）
    this.applyEnemyFrame(e, 'dead');
    for (let i = 1; i <= 68; i++) { // index1~68 對應 age2~69
      this.fxAfter(i - overdue, () => { if (e.active && seq === this.stateSeq) this.applyEnemyFrame(e, 'dead'); });
    }
    e.setVelocity(0, 0);
    (e.body as Phaser.Physics.Arcade.Body).enable = false;
    const dir = e.flipX ? -1 : 1;
    const { x, y } = e;
    e.setTintFill(0x000000); // age1 foreColor=0
    this.fxAfter(1 - overdue, () => { if (e.active) e.clearTint(); }); // age2 foreColor=255
    const booms: [number, number, number, boolean][] = [
      // [age, xOffset*Dir, posZ, explosion3 vol40]
      [41, -19, 30, true], [45, 45, 69, false], [47, 5, 131, true],
      [48, -4, 93, false], [50, -9, -9, true], [51, 46, 23, false],
      [52, -24, 73, true], [53, -58, 30, false], [54, 13, 69, true],
    ];
    booms.forEach(([age, ox, posZ, sfx]) => {
      this.fxAfter(age - 1 - overdue, () => { // age N 距 age1 為 N-1 幀
        if (seq !== this.stateSeq) return; // 已換關/結算：勿在新場景爆
        this.playExplosion('bigRobot', x + ox * dir, y, posZ, dir < 0);
        if (sfx) {
          audioMgr(this).playSound('b10_explosion3', (0.4) * 100, PRI.LOW);
        }
      });
    });
    for (let age = 61; age <= 69; age++) {
      this.fxAfter(age - 1 - overdue, () => {
        if (e.active && seq === this.stateSeq) e.setAlpha((100 - (age - 60) * 10) / 100); // blend 90..10
      });
    }
    this.fxAfter(69 - overdue, () => { // dead age70
      if (seq !== this.stateSeq) {
        // WINNER retrigger 已先結算（stateSeq 遞增）：勿誤觸
        // onBossDefeated，但屍體仍須銷毀，否則以當下 alpha（含
        // age61 後半透明）凍結整個結算期（換關路徑 fxQueue 已由
        // loadMap 清空、本回呼不會在新關觸發）
        if (e.active && e.aiDead) {
          e.destroy();
          if (this.bossRef === e) this.bossRef = null;
        }
        return;
      }
      const bx = e.x; const by = e.y;
      e.destroy();
      if (this.bossRef === e) this.bossRef = null; // unloadLevel 清 boss（1_158.ls:1208）
      // 用戶新增遭遇戰：擊退不進 WIN_GAME、不清存檔，走 AWESOME 結算
      if (this.encounterActive) this.onEncounterBossDefeated(bx, by);
      else this.onBossDefeated(); // game.bossDead() -> GAMESTATE_WIN_GAME
    });
  }

  private onBossDefeated(retrigger = false): void {
    // Boss 死亡序列 age70 不重入；WINNER 在 WIN_GAME 結算中重按則 setState
    // 重置 gameStateAt（1_158.ls:1747-1756），清檔隨之延後
    if (this.winGameStarted && !retrigger) return;
    // 第一階段結算 220f 已 saveStage(2) 並 changeLevel、inBossLevel 要等
    // 載入畫面 onEnter 才清：淡出期 WINNER retrigger 會重啟結算且
    // stage===2 走 showWinScreen 清檔、跳過第二階段。淡出期不接受 retrigger
    if (retrigger && this.changeLevelPhase) return;
    // 結算取代死亡狀態（同 completeMission）：取消死亡排程、清
    // busy/invincible/pendingBenRespawn，防 hp<=0+busy 軟鎖帶進大廳
    this.stateSeq++;
    this.player.busy = false; this.player.invincible = false;
    this.pendingBenRespawn = false; this.transform.shadowFormId = null;
    this.worldFrozen = false; this.changeLevelPhase = false; // 同 completeMission
    this.inputLockFrame = 0; // 同 completeMission：清 changeLevel 99999 鎖
    this.allFade = null; this.allFader?.setVisible(false); // 同 completeMission：WINNER retrigger 黑幕不蓋重啟結算期
    this.winGameStarted = true;
    this.popupQueueSeq++; // 同 completeMission：結算期彈窗 X 佇列失效
    audioMgr(this).stopSound('boss_spin'); // spin action stop（1_139.ls）
    this.bossActive = false;
    this.transform.energyDurationFrames = TransformSystem.ENERGY_FRAMES; // 回大廳 900 幀
    this.transform.cancelForLevelChange(); // 同 completeMission：取消變身序列防結算期受傷
    this.settlePhase = true; // WIN_GAME：collisions/projectiles 照跑（1_158.ls:694）
    this.attackSeq++; // VICTORY(7) 中斷 ATTACK(2)
    // 同 completeMission：非 Boss 敵人 queue READY 取消進行中
    // ATTACK 排程（WINNER 密技在敵人 windup 期結算亦同）
    this.enemies.getChildren().forEach((obj) => {
      const e = obj as Enemy;
      if (e.isBoss) {
        // WINNER 密技 Boss 存活時結算：queue READY 取消進行中攻擊，
        // 否則 bossActionOnlyStep 結算期續跑 melee/laser/spin（續射、
        // spin 移動 splash 破壞物灌分）。hit/aiDead（死亡序列）保留
        if (!e.aiDead && e.bossState !== 'hit') {
          e.setVelocity(0, 0);
          e.bossState = 'idle'; e.bossAge = 0;
          e.bossVelX = 0; e.bossVelY = 0;
          const whirl = e.getData('whirl') as Phaser.GameObjects.Image | undefined;
          if (whirl) { whirl.destroy(); e.setData('whirl', undefined); }
        }
        return;
      }
      e.setVelocity(0, 0);
      e.aiState = 'idle';
      e.setData('attackToken', ((e.getData('attackToken') as number) ?? 0) + 1);
      if (e.getData('animBusyAction') === 'attack') e.aiBusyUntil = 0;
    });
    this.player.stopMoving();
    this.pendingPlayerAction = null; // VICTORY(7) 取代 pending HIT（1_69.ls）
    this.player.playAction('victory', { startFrame: this.logicalFrame() }); // GAMESTATE_WIN_GAME：player ACTION_VICTORY（1_158.ls；fx drain stepLag=0 不變）
    // GAMESTATE_WIN_GAME（1_158.ls）：init stopMusic + b10_game_win vol80、
    // 20f bossdefeated、180f fadeAllToBlack(20)、220f 離場；不 hideBossHealth
    this.stopMusic();
    this.playOneShotSfx('b10_game_win', 80, PRI.HIGH); // 1_158.ls
    this.lockInput(220 + 35 + 60);
    this.afterFrames(20, () => this.showHudMessage('bossdefeat', 45)); // filmLoop 45f（1_320.ls）
    this.afterFrames(180, () => this.fadeAllToBlack(20)); // 1_158.ls
    this.afterFrames(220, () => {
      if (this.stage === 1) {
        // 續作第一階段 Boss 後進第二階段大廳（經 SCREEN_LOAD_LEVEL）；
        // CHANGE_LEVEL save + stage 另存，關閉頁面不遺失 Boss 分數/階段
        // 先寫 stage 再寫主存檔：completed 此時已全滿，兩寫入間崩潰/失敗
        // 孤兒 guard 亦通過、狀態正確；反序須重打 Boss。外部清檔拒寫
        // （舊血統）時本地 stage 不翻 2，大廳 resync 再與磁碟對齊
        this.stage = saveStage(2) ? 2 : 1;
        saveGame(this.completed, this.score);
        this.changeLevel('level', () => {
          this.inBossLevel = false; // 離開 Boss 關
          this.bossBarShown = false;
          // 回大廳切回小班（比照 completeMission 240f）：否則 alien
          // 型態+clearEnergy 脫鉤無限操作、按 X 誤開輪盤、resync 被擋
          this.player.profileIdOverride = null;
          this.player.setForm(null);
          this.buildTerminals();
          this.loadMap('lobby');
          this.lockInput(35 + 60);
          this.afterFrames(35, () => this.countdown());
        });
      } else {
        // 最終 Boss：WIN_GAME 220f -> SCREEN_WIN（1_158/1_100.ls）
        this.lockInput(99999);
        this.showWinScreen();
      }
    });
  }

  private spawnPatrol(n: number): void {
    const enemyId = this.stage === 1 ? 'dnalien' : 'aggrebot';
    const key = resolveStateTextureKey(this.textures, enemyId, 'default');
    for (let i = 0; i < n; i++) {
      const kind = PATROL_KINDS[i % PATROL_KINDS.length];
      // 生成點避牆/障礙物（模式 A 隨機生成原不檢查、約半數批次有敵人落牆內）：
      // rejection sampling 有限次，找不到退回最後候選點（Arcade 分離處理）
      let sx = Phaser.Math.Between(150, WORLD_W - 150);
      let sy = Phaser.Math.Between(500, WORLD_H - 150);
      for (let t = 0; t < 20; t++) {
        const blocked = this.currentMap.walls.some(
          ([wx, wy, ww, wh]) => sx > wx - 30 && sx < wx + ww + 30 && sy > wy - 30 && sy < wy + wh + 30,
        ) || this.currentMap.obstacles.some((o) => Math.abs(sx - o.x) < 50 && Math.abs(sy - o.y) < 50);
        if (!blocked) break;
        sx = Phaser.Math.Between(150, WORLD_W - 150);
        sy = Phaser.Math.Between(500, WORLD_H - 150);
      }
      // 生成即用該 kind 真影格 ready 首幀原尺寸，缺幀才占位拉伸（安全 fallback）
      const readySeq = ACTION_SEQUENCES[kind].ready;
      const readyFrame = readySeq ? expandActionSeq(readySeq, 1)[0] : '';
      const useReal = !!readyFrame && this.textures.exists(readyFrame);
      const e = this.enemies.create(
        sx,
        sy,
        useReal ? readyFrame : key,
      ) as Enemy;
      e.setOrigin(0.5, 1).setCollideWorldBounds(true);
      if (!useReal) e.setDisplaySize(84 * e.frame.width / e.frame.height, 84); // 占位等比（missing-placeholder 亦不拉伸）
      else this.setFrameOrigin(e);
      const prm = ENEMY_PARAMS[kind];
      e.hp = prm.health; e.maxHp = prm.health;
      e.charSpeed = prm.speed; e.charPower = prm.power;
      e.charRange = prm.range; e.charSize = prm.size;
      e.atkCd = 0;
      e.setData('kind', kind);
      e.setData('placeholderId', enemyId);
      this.initEnemyAI(e);
      this.attachShadow(e, prm.size * 2);
    }
  }

  /**
   * 密技組合鍵（class_Game keyMgr_keyDown 1_158.ls + class_KeyCombo 1_75.ls）。
   * checkKey 語意照原版：逐鍵比對、錯鍵 index 歸 1（不重查該鍵）；呼叫端未傳 time，
   * 預設 250 不觸發間隔重置，故實際無輸入時限。成功音效 b10_countertick vol90。
   * MAP01~MAP11 跳關（levelID 1=大廳、2~11 依 LEVEL_DEFAULT_CHARS）、SHOWDOWN=Boss 關、
   * HITPROOF 無敵切換、REFRESH 血量回 100、WINNER 直接過關、ALLTEN 十關全完成回大廳。
   * 原版無條件觸發（任務/Boss/彈窗/完成序列中皆可，startMission 直接
   * setState CHANGE_LEVEL）；僅載入/WIN 畫面期間 Game 已銷毀、不檢查組合鍵。
   */
  private winTick(): void { this.countertick(); }
  // countertick 缺檔 pending 補播（第136輪，比照 Menu NEWGAME）：HITPROOF
  // 無視覺回饋、此音為唯一確認；專用欄位不走 pendingSfx（changeLevel
  // 會清 pendingSfx、showLoadScreen 清本欄位使跳關類有效窗收斂 15 幀）
  private countertick(): void {
    if (this.cache.audio.exists('b10_countertick')) {
      audioMgr(this).playSound('b10_countertick', (0.9) * 100, PRI.LOW);
    } else {
      this.ensureBgmTrack('b10_countertick');
      this.pendingCountertickExpire = this.mainFrame + 45;
    }
  }

  private checkCombos(e: KeyboardEvent): void {
    if (this.screenWait) return; // repeat/IME 已由 freshPress 過濾（第134輪）
    // 非 PLAY 按 X 連密技 checkKey 都跳過、組合進度保留（1_158.ls:1662-1664）
    if (e.code === 'KeyX' && this.changeLevelPhase) return;
    // KeyManager 只輪詢字母/數字/Space/Esc/方向鍵（1_77.ls:59）：polled 鍵一律
    // 送 checkKey（Space/方向/Esc 不符組合即重置），標點等未輪詢鍵忽略
    const polled = /^Key[A-Z]$/.test(e.code) || /^Digit[0-9]$/.test(e.code)
      || e.code === 'Space' || e.code === 'Escape' || e.code.startsWith('Arrow');
    if (!polled) return;
    const key = /^Key[A-Z]$/.test(e.code) ? e.code.slice(3)
      : /^Digit[0-9]$/.test(e.code) ? e.code.slice(5) : '\0';
    const combos: Record<string, () => void> = {
      MAP01: () => this.gotoLobby(),
      SHOWDOWN: () => { this.prepareForceJump(); this.startBoss(); },
      HITPROOF: () => { this.cheatInvuln = !this.cheatInvuln; },
      REFRESH: () => { this.player.hp = this.player.maxHp; },
      WINNER: () => {
        // winCombo：levelID=12 -> WIN_GAME、levelID>1 -> MISSION_COMPLETE
        //（1_158.ls:1747-1756）；大廳輸入完全無聲（countertick 在分支內播），
        // 結算中再按 setState 重置 gameStateAt、標記/save 隨之延後
        if (this.inBossLevel) { this.winTick(); this.onBossDefeated(true); }
        else if (this.mission) { this.winTick(); this.completeMission(); }
        else if (this.settlingMission) { this.winTick(); this.completeMission(this.settlingMission); }
      },
      ALLTEN: () => {
        // 原版 missionCombo 整組覆寫十位（1_158.ls）；union 保留第二階段
        // 完成進度（stage2 id 不在 SAVE_HERO_IDS，覆寫會抹掉）
        this.completed = new Set([...this.completed, ...SAVE_HERO_IDS]);
        this.gotoLobby();
      },
    };
    // MAP02~MAP11：levelID 2..11 -> LEVEL_DEFAULT_CHARS（1_158.ls）
    const levelHeroes = ['fourarms', 'greymatter', 'diamondhead', 'ghostfreak', 'heatblast',
      'ripjaw', 'stinkfly', 'upgrade', 'xlr8', 'wildmutt'];
    levelHeroes.forEach((id, i) => {
      combos[`MAP${String(i + 2).padStart(2, '0')}`] = () => {
        const a = ALIENS.find((x) => x.id === id);
        if (a) { this.prepareForceJump(); this.startMission(a); }
      };
    });
    for (const [combo, fn] of Object.entries(combos)) {
      const idx = this.comboIndex.get(combo) ?? 0;
      if (key === combo[idx]) {
        if (idx === combo.length - 1) {
          this.comboIndex.set(combo, 0);
          // 跳關/ALLTEN 密技繞過 Boss 門/標記/confirm 的多分頁守衛：
          // 他分頁清檔後舊血統執行會把完成紀錄 delta 疊回新血統
          // （ALLTEN 復活進度、MAP 重打吞完成 id，第124輪）。stale
          // 時不執行（同血統/單分頁行為與原版密技完全不變）
          const staleBlocked = combo === 'SHOWDOWN' || combo === 'ALLTEN'
            || /^MAP\d\d$/.test(combo);
          if (staleBlocked && isStaleLineage()) continue;
          if (combo !== 'WINNER') this.countertick(); // 缺檔 pending（第136輪）
          fn();
        } else {
          this.comboIndex.set(combo, idx + 1);
        }
      } else {
        this.comboIndex.set(combo, 0);
      }
    }
  }

  /**
   * 密技跳關前清理（原版 loadLevel 重新 spawnPlayer/loadLevel 全物件重建）：
   * 關彈窗、取消輪盤/變身、清任務/Boss 狀態與場上敵人/投射物、玩家回小班；
   * health<=0 時新 Game init 回 100（1_158.ls g.health<=0 -> 100）。
   * 舊狀態待觸發事件由 changeLevel 的 stateSeq 遞增取消。
   */
  private prepareForceJump(): void {
    this.popupQueueSeq++; // 關窗 X 延遲佇列失效，不把輪盤帶進跳關後場景
    if (this.popupAlien) this.closeMissionPopup(true); // 密技跳關 popup 隨 unloadLevel 銷毀，不播 dis（1_158.ls）
    this.mission = null;
    this.settlingMission = null;
    this.bossActive = false;
    this.inBossLevel = false;
    this.bossBarShown = false;
    this.bossRef = null;
    this.winGameStarted = false;
    this.transform.cancelForLevelChange();
    this.transform.energyDurationFrames = TransformSystem.ENERGY_FRAMES;
    // Boss spin 中跳關：clear 敵人不停 boss_spin loop、whirl 靜止殘留
    // 至載入畫面 stopAllSounds（淡出期可見可聽，第113輪）
    audioMgr(this).stopSound('boss_spin');
    // bossRef 上方已清 null，掃敵人群銷毀 whirl（僅 Boss 有此 data）
    for (const e of this.enemies.getChildren()) {
      const whirl = e.getData('whirl') as Phaser.GameObjects.Image | undefined;
      if (whirl) { whirl.destroy(); e.setData('whirl', undefined); }
    }
    this.enemies.clear(true, true);
    this.enemyShots.clear(true, true);
    this.shots.clear(true, true);
    this.player.profileIdOverride = null;
    this.pendingBenRespawn = false;
    if (this.player.hp <= 0) this.player.hp = this.player.maxHp;
    this.player.resetForLevelChange();
    this.player.setForm(null);
  }

  /** 回大廳（MAP01/ALLTEN combo 的 startMission -> GAMESTATE_CHANGE_LEVEL 至 levelID 1） */
  private gotoLobby(): void {
    this.prepareForceJump();
    saveGame(this.completed, this.score); // CHANGE_LEVEL save（1_158.ls）
    this.changeLevel('level', () => {
      this.buildTerminals();
      this.loadMap('lobby');
      this.lockInput(35 + 60);
      this.afterFrames(35, () => this.countdown());
    });
  }

  private useSkill(): void {
    // 忙錄（變身中 / 攻擊中）或輪盤開啟時禁止攻擊
    // pending HIT/DEAD 期間 queue ATTACK 優先權不足被拒（1_69.ls），攻擊鍵照消耗
    if (this.skillCd > 0 || this.transform.busy || this.player.busy || this.popupAlien || this.inputLocked() || this.pendingPlayerAction) return;
    const form = this.player.form;
    // 攻擊優先於移動（class_PlayerKeyController 1_89.ls）：Dir 不因同幀方向鍵改變，
    // 判定/特效全用 owner.Dir（目前面向）
    const dir: 1 | -1 = this.player.facing;
    if (!form) {
      this.benAttack(dir);
      return;
    }
    if (form.id === 'diamondhead') {
      // class_Action_Diamondhead_Attack（1_120.ls）：原版右 8 幀/左 5 幀，用戶 2026-12-21 定案左改 8 幀（profile 覆寫），age=3
      // burst 特效（+70*Dir, posZ70）+ 子彈（+20*Dir, posZ60, vel 35/幀，
      // 1_355.ls）+ diamondhead_shoot vol80；命中 burst + diamondhead_splat vol30
      // （1_362/1_355.ls triggerPayoff，於 shots overlap 處理）。
      const dur = this.player.playAction('attack', {
        onHitFrame: (overdue) => { // burst 視覺錨逾期幀（第131輪，投射物判定不動）
          this.playCharEffect(
            'diamondheadBurst', this.player.x + 70 * dir, this.player.y, 70, dir,
            undefined, overdue,
          );
          const s = this.shots.create(
            this.player.x + 20 * dir, this.player.y - 60,
            this.textures.exists('diamondhead_projectile') ? 'diamondhead_projectile' : 'shot',
          ) as Phaser.Physics.Arcade.Image & { dmg: number; splat?: boolean };
          s.dmg = form.damage;
          s.splat = true;
          if (!this.textures.exists('diamondhead_projectile')) {
            s.setData('lateKey', 'diamondhead_projectile');
          }
          s.setDepth(this.player.y).setFlipX(dir < 0);
          this.launchProjectile(s, this.player.y, dir * 35 * 30, this.gameFrame - overdue); // vel 35/幀、posZ60
          audioMgr(this).playSound('diamondhead_shoot', (0.8) * 100, PRI.LOW);
        },
      });
      // 連發間隔=攻擊幀數+1（1_89/1_158.ls：controller 先於 player update，
      // busy 清除幀 controller 已跑過，次幀才能再攻擊/移動）；dur=8幀
      this.skillCd = dur + 1000 / 30;
      this.player.setBusy(dur + 1000 / 30);
      return;
    }
    this.alienAttack(dir, form);
  }

  /**
   * 外星人攻擊照搬各 class_Action_*_Attack（age 以 30fps 幀計，age=1 為第一幀）：
   * fourarms 1_151（9f/age3 判定）、wildmutt 1_121（age16 done、age mod4=1 多段判定）、
   * heatblast 1_178（8f/age7 發射 vel25 1_358）、xlr8 1_196（10f/age3 判定+衝刺位移）、
   * ghostfreak 1_172（age4 linearAttackCheck range250/width100）、
   * ripjaw 1_55 / swim 1_324（9f/age3 判定、age4 前衝35）、
   * stinkfly 1_188（6f/age4 發射 vel25 1_361）、
   * greymatter 小隻 1_294（8f/age1 判定 damage=0）/ Zoom 1_285（range80/power25）、
   * upgrade 1_279（9f/age6 發射 vel45 1_365）。
   * Zoom/Swim 變體：LEVEL_DEFAULT_CHARS 為該英雄的關卡（即其任務關）才啟用（1_158.ls keyMgr_keyUp）。
   * 攻擊特效照 class_Effect_*（effectSequences.ts）；影格未填入時
   * swipe 影格缺失時以 meleeSwipe fallback（十位特效已補齊）。
   */
  private alienAttack(dir: 1 | -1, form: NonNullable<typeof this.player.form>): void {
    const token = ++this.attackSeq;
    // at 回呼在 fx drain 到期步執行、fxFrame 為步內邏輯幀，特效
    // 不可傳 startOffset（與 ben/diamondhead onHitFrame 批次末
    // overdue 不同，傳了雙重位移；第146輪稽核結案）
    const at = (age: number, fn: () => void) => this.fxAfter(age - 1, () => {
      if (token === this.attackSeq) fn(); // 被 HIT/DEAD 中斷（stop）後不觸發
    });
    const move = (age: number, dx: number) => at(age, () => {
      this.moveByChar(this.player, dx * dir, 0, this.playerPassMask());
    });
    const sfx = (age: number, name: string, vol: number) => at(age, () => {
      audioMgr(this).playSound(name, (vol / 100) * 100, PRI.LOW);
    });
    // effect = [特效 key, 生成 age, 偏移 x*Dir, 偏移 y, posZ]（各 attack 腳本）；
    // 無特效的角色（wildmutt/greymatter）原版不生成特效，不畫占位。
    const melee = (age: number, range: number, dmg: number, hitSfx: string | null, missSfx: string | null, linear = false,
      effect?: [string, number, number, number, number]) => {
      at(age, () => {
        const hit = this.alienMeleeCheck(dir, range, dmg, linear);
        const name = hit ? hitSfx : missSfx;
        if (name) audioMgr(this).playSound(name, (0.8) * 100, PRI.LOW);
        if (!effect && !linear && (form.id === 'fourarms' || form.id === 'xlr8')) {
          this.meleeSwipe(dir, range);
        }
      });
      if (effect) {
        const [key, eAge, offX, offY, posZ] = effect;
        at(eAge, () => {
          const shown = this.playCharEffect(
            key, this.player.x + offX * dir, this.player.y + offY, posZ, dir,
          );
          if (!shown && !linear) this.meleeSwipe(dir, range);
        });
      }
    };
    const shoot = (age: number, offX: number, posZ: number, payoff: string, payoffVol: number,
      burstKey?: string, offY = 0) =>
      at(age, () => {
        if (!form.bullet) return;
        // 原版 member 名 <id>_projectile 優先（1_358/361/365.ls）；
        // 缺原版 projectile 時改用共用 shot 占位（舊 <id>_bullet 為
        // 81x81 角色大圖非子彈、已停載，不顯示巨圖，同鑽石戰神路徑）
        const key = this.textures.exists(`${form.id}_projectile`)
          ? `${form.id}_projectile` : 'shot';
        const s = this.shots.create(
          this.player.x + offX * dir, this.player.y + offY - posZ, key,
        ) as Phaser.Physics.Arcade.Image & {
          dmg: number; payoff?: [string, number]; burstKey?: string;
        };
        s.dmg = form.damage;
        if (key === 'shot') s.setData('lateKey', `${form.id}_projectile`);
        s.payoff = [payoff, payoffVol];
        s.burstKey = burstKey;
        s.setDepth(this.player.y + offY).setFlipX(dir < 0);
        this.launchProjectile(s, this.player.y + offY, dir * form.bullet.speed);
      });
    const ownMission = this.mission?.id === form.id;
    let durF = 8;
    switch (form.id) {
      case 'fourarms':
        durF = 9; melee(3, 100, 50, 'b10_punch4', 'miss_low', false,
          ['fourarmsSwipe', 3, 0, 0, 0]); break;
      case 'wildmutt': {
        durF = 16; sfx(1, 'wildmuttt_attack', 50);
        const moves: Record<number, number> = { 2: 10, 5: 4, 6: 8, 7: 12, 8: 20, 9: 20, 10: 20, 11: 20, 12: 20, 13: 20, 14: 20, 15: 20 };
        Object.entries(moves).forEach(([a, dx]) => move(Number(a), dx));
        [1, 5, 9, 13].forEach((a) => melee(a, 80, 20, null, null));
        break;
      }
      case 'heatblast':
        durF = 8; sfx(4, 'b10_throw_fireball', 80);
        at(4, () => this.playCharEffect(
          'heatblastFire', this.player.x + 45 * dir, this.player.y, 65, dir));
        shoot(7, 20, 60, 'tt_explosion_1', 90, 'heatblastProjectileBurst'); break;
      case 'xlr8':
        durF = 10; melee(3, 80, 35, 'b10_punch2', 'miss_med', false,
          ['xlr8Swipe', 3, 0, 0, 0]);
        move(4, 15); move(5, 15); move(6, 9); move(7, 9); move(8, 4); move(9, 4); break;
      case 'ghostfreak': {
        durF = 12;
        const moves = [-4, -4, -4, 13, 13, -1, -1, -2, -2, -2, -3, -3];
        moves.forEach((dx, i) => move(i + 1, dx));
        melee(4, 250, 35, 'b10_locked_mission', 'miss_med', true,
          ['ghostfreakSpray', 4, 55, 0, 65]); break;
      }
      case 'ripjaw':
        durF = 9; sfx(1, 'b10_shark_attack', 50);
        move(1, -4); move(2, -4); move(3, 10); move(4, 35); move(7, -4); move(8, -4);
        // swim 變體 range100 且未命中無音效（1_324.ls）；陸上 range80（1_55.ls）
        melee(3, ownMission ? 100 : 80, 35, 'b10_punch1', ownMission ? null : 'miss_med',
          false, ['ripjawEffect', 4, ownMission ? 65 : 79, 0, ownMission ? 50 : 68]); break;
      case 'stinkfly':
        durF = 6; sfx(1, 'stinkfly_shoot', 80);
        move(1, -2); move(2, -3); move(3, -3); move(4, 12); move(5, -2); move(6, -2);
        at(4, () => this.playCharEffect(
          'stinkflyPoof', this.player.x + 20 * dir, this.player.y, 65, dir));
        shoot(4, 25, 65, 'stinkfly_splat', 80, 'stinkflyProjectileBurst'); break;
      case 'greymatter':
        durF = 8;
        // Zoom（自己任務關）range80/power25/punch1；小隻 range40/damage=0/恆 miss_med
        if (ownMission) melee(1, 80, 25, 'b10_punch1', 'miss_med');
        else melee(1, 40, 0, 'miss_med', 'miss_med');
        break;
      case 'upgrade':
        durF = 9; sfx(4, 'upgrade_shoot', 50);
        at(4, () => this.playCharEffect(
          'upgradeBurst', this.player.x + 20 * dir, this.player.y + 2, 50, dir));
        // 生成點 owner.pos+point(10*Dir,2)/posZ50（1_279.ls age6）
        shoot(6, 10, 50, 'upgrade_hit', 30, 'upgradeProjectileBurst', 2); break;
      default:
        melee(3, form.meleeRange ?? 80, form.damage, 'b10_punch1', 'miss_med');
    }
    // 連發間隔=durF+1（controller 先於 player，1_89/1_158.ls）；ghostfreak
    // durF=12 已含 +1（序列 11 幀、位移至 age12，1_172.ls）勿再加。
    // 整數幀值不 Math.round（進位會多擋一幀）
    const F = 1000 / 30; // 1 幀
    const totalF = form.id === 'ghostfreak' ? durF : durF + 1;
    this.skillCd = totalF * F;
    this.player.setBusy(totalF * F);
    // 攻擊影格序列照原版 class_Action_*_Attack（actionSequences.ts）；判定時機如上 at()
    this.player.playAction('attack');
  }

  /** meleeAttackCheck / linearAttackCheck（1_158.ls）對敵人與可破壞物，回傳是否命中 */
  private alienMeleeCheck(dir: 1 | -1, range: number, dmg: number, linear: boolean): boolean {
    let hit = false;
    const check = (tx: number, ty: number, size: number): boolean => {
      const distX = tx - this.player.x;
      if (Math.sign(distX) !== dir) return false;
      if (linear) return distX * distX <= range * range && Math.abs(ty - this.player.y) <= 50;
      const distY = (ty - this.player.y) / 0.8;
      if (distX * distX + distY * distY - size * size > range * range) return false;
      return !this.levelData || lineOfSight(this.levelData, this.player.x, this.player.y, tx, ty);
    };
    [...this.enemies.getChildren()].forEach((obj) => {
      const e = obj as Enemy;
      // isAttackable（1_69.ls）：旋轉中 Boss setVulnerable(0)（1_139.ls），
      // 不判定、hit 維持 0 播 miss 音
      const attackable = !this.bossInvulnerable(e);
      if (e.active && !e.aiDead && !e.getData('pendingSpawn') && attackable && check(e.x, e.y, e.charSize)) {
        hit = true; this.damageEnemy(e, dmg, undefined, 0); // player update 在 enemies 之前，同幀啟動 HIT（1_158.ls:450-469）
      }
    });
    [...this.barrels.getChildren()].forEach((obj) => {
      const b = obj as Breakable;
      if (b.active && !b.broken && !b.getData('pendingSpawn') && !b.getData('pendingDestroy') && check(b.x, b.baseY - TILE_SIZE / 2, b.def?.size ?? 25)) { hit = true; this.damageBreakable(b, dmg); }
    });
    return hit;
  }

  /**
   * 小班近戰（原版節奏）：攻擊序列 [attack_1 x2, attack_2 x6]，
   * 第 3 拍觸發判定（range 80px 水平帶）與 ben_swipe 特效，
   * 命中/未命中接 profile hooks.onAttack（音效 hook 預留）。
   */
  private benAttack(dir: 1 | -1): void {
    const attackDir = dir; // 鎖定方向：onHitFrame 延遲觸發時不用可能已改變的 facing
    const profile = getCharacterProfile('ben');
    const range = profile.sequences.attack?.meleeRange ?? 80;
    this.skillCd = 9 * 1000 / 30; // 攻擊序列8幀+1（controller 先於 player，1_89/1_158.ls）
    const dur = this.player.playAction('attack', {
      onHitFrame: (overdue) => { // 批次補步判定幀逾期錨定（第129輪）
        // class_Effect_BenAttackSwipe（1_354.ls）：pos=owner.pos、posZ0、
        // ben_swipe x3 alpha 0.8/0.4/0.4；origin 用戶 2026-12-21 定案
        // [7/46,54/17]（EFFECT_REG，取代原版 reg(-1,42)，勿改回）；缺圖 meleeSwipe 占位
        if (!this.playCharEffect('benSwipe', this.player.x, this.player.y, 0, attackDir, undefined, overdue)) {
          this.meleeSwipe(attackDir, range, overdue);
        }
        // meleeAttackCheck（1_158.ls）：方向朝向、dist=dx^2+(dy/0.8)^2-size^2
        // <= range^2、lineOfSight；命中 b10_punch1 vol80、未命中 miss_med vol80（1_47.ls）
        let hit = false;
        const check = (tx: number, ty: number, size: number): boolean => {
          const distX = tx - this.player.x;
          if (Math.sign(distX) !== attackDir) return false;
          const distY = (ty - this.player.y) / 0.8;
          if (distX * distX + distY * distY - size * size > range * range) return false;
          return !this.levelData
            || lineOfSight(this.levelData, this.player.x, this.player.y, tx, ty);
        };
        [...this.enemies.getChildren()].forEach((obj) => {
          const e = obj as Enemy;
          const attackable = !this.bossInvulnerable(e); // isAttackable（1_69/1_139.ls）
          if (e.active && !e.aiDead && !e.getData('pendingSpawn') && attackable && check(e.x, e.y, e.charSize)) {
            hit = true;
            this.damageEnemy(e, 15, undefined, 0, overdue); // 同上，同幀啟動
          }
        });
        this.stepLag = overdue; // 可破壞物整組排程錨定判定幀（第144輪，同敵人/特效 overdue；damageBreakable 內無顯式減法不雙減）
        [...this.barrels.getChildren()].forEach((obj) => {
          const b = obj as Breakable;
          if (b.active && !b.broken && !b.getData('pendingSpawn') && !b.getData('pendingDestroy') && check(b.x, b.baseY - TILE_SIZE / 2, b.def?.size ?? 25)) {
            hit = true;
            this.damageBreakable(b, 15); // CHAR_POWER[#CHAR_BEN]
          }
        });
        this.stepLag = 0;
        const sfx = hit ? 'b10_punch1' : 'miss_med';
        audioMgr(this).playSound(sfx, (0.8) * 100, PRI.LOW);
        profile.hooks?.onAttack?.(hit);
      },
    });
    this.player.setBusy(dur + 1000 / 30); // 8幀+1，移動解鎖與連發同幀
  }



  /**
   * 投射物發射（class_Projectile.update 1_333.ls）：age1 即位移 vel，
   * isPosVisible 檢查點 age1 為出生點、age>1 為下一位置；pos 為地面座標、
   * sprite loc = pos - posZ（建立時 y 已扣 posZ，groundY 另存供判定）。
   * 碰撞 size：玩家子彈 CHAR_RANGE=15（1_355/358/361/365.ls）、敵彈 25（1_370.ls）。
   */
  private launchProjectile(
    shot: Phaser.Physics.Arcade.Image, groundY: number, velX: number,
    spawnFrame?: number,
  ): void {
    // 生成邏輯幀（第133輪）：批次補步時 proj 迴圈只讓子彈在生成幀
    // 起的步移動/判定，生成於批次末者不多飛 1-2 步；fx drain 生成
    // 靠 logicalFrame（含 fxDrainLag）自動正確，onHitFrame 傳逾期錨
    shot.setData('spawnFrame', spawnFrame ?? this.logicalFrame());
    // sprite loc 對齊 member reg point（paint 1_62.ls）：有 reg 條目套
    // reg origin（flip 鏡像 1-regX），無 reg 維持中心（不可套腳底 fallback）。
    // 各 char_* Members.csv 到齊後在 frameReg.ts 加條目即自動生效。
    const reg = FRAME_REG[shot.texture.key] ?? EFFECT_REG[shot.texture.key];
    if (reg) shot.setOrigin(shot.flipX ? 1 - reg[0] : reg[0], reg[1]);
    shot.setData('groundY', groundY);
    shot.setData('velX', velX);
    shot.setData('age', 0);
    // class_Projectile alive/alignment（1_333.ls）：kill() 只設 alive=0，
    // 當幀仍參與 updateCollisions，下一幀開頭 cleanUp 才移除（1_158.ls:305-309）
    shot.setData('projAlive', true);
    shot.setData('projSeq', ++this.projSeq);
    shot.setData('alignment', this.enemyShots.contains(shot) ? -1 : 1);
    // 離散步進（1_333.ls）：每幀檢查 pos+vel 後位移，不用連續物理速度
    (shot.body as Phaser.Physics.Arcade.Body).setVelocityX(0);
  }

  /**
   * 投射物移動（class_Projectile.update 1_333.ls）：只移動與 kill 標記，
   * 判定全在 updateCollisions 逐敵人交錯（1_158.ls:937-966）。
   * 下一位置 isPosVisible 為假（撞牆 tile）kill、無 payoff；kill 只設
   * alive=0（1_333.ls:33-35），當幀仍判定、下一幀開頭 cleanUp 才 destroy，
   * 故一發子彈同幀可命中多隻敵人與多個可破壞物（原版行為）。
   */
  private updateProjectiles(stepLogical = this.gameFrame): void {
    // cleanUpProjectiles（1_158.ls:305-309）：幀開頭移除上一幀 dead 者
    for (const group of [this.shots, this.enemyShots]) {
      [...group.getChildren()].forEach((obj) => {
        if (obj.getData('projAlive') === false) obj.destroy();
      });
    }
    const cam = this.cameras.main.worldView;
    type Shot = Phaser.Physics.Arcade.Image & {
      dmg: number; splat?: boolean; payoff?: [string, number]; burstKey?: string;
    };
    const wallKill = (shot: Shot): boolean => {
      const age = ((shot.getData('age') as number) ?? 0) + 1;
      shot.setData('age', age);
      const velX = (shot.getData('velX') as number) ?? 0;
      const groundY = (shot.getData('groundY') as number) ?? shot.y;
      // age1 檢查出生點、age>1 檢查下一位置（1_333.ls p 的定義）
      const checkX = age > 1 ? shot.x + velX / 30 : shot.x;
      if (this.levelData && !isPosVisible(this.levelData, checkX, groundY)) {
        shot.setData('projAlive', false); // kill()，無 payoff；當幀仍判定
        return true;
      }
      shot.x += velX / 30; // 位移每幀執行（age1 即移動）
      // isOutOfPlay（1_333.ls）：只查飛行方向一側、Y 用地面 pos
      if ((velX > 0 && shot.x > cam.x + cam.width + 200)
        || (velX < 0 && shot.x < cam.x - 200)
        || groundY < cam.y - 100 || groundY > cam.y + cam.height + 100) {
        shot.setData('projAlive', false); // kill()；當幀仍判定
        return true;
      }
      return false;
    };
    // 生成序逐發移動（原版 projectiles 清單序）；dead 者本幀不再移動
    const all = [...this.shots.getChildren(), ...this.enemyShots.getChildren()]
      .map((o) => o as Shot)
      .sort((a, b) => ((a.getData('projSeq') as number) ?? 0)
        - ((b.getData('projSeq') as number) ?? 0));
    for (const shot of all) {
      if (((shot.getData('spawnFrame') as number) ?? -Infinity) > stepLogical) continue;
      if (shot.active && shot.getData('projAlive') !== false) wallKill(shot);
    }
  }

  private damageEnemy(e: Enemy, dmg: number, srcX?: number, delay = 1, overdue = 0): void {
    if (e.aiDead || e.getData('pendingSpawn')) return; // 生成幀不碰撞（1_158.ls）
    // class_Character.takeDamage（1_69.ls）：amt<=0 直接 return 0，不面向、不扣血、
    // 不 queue HIT（小奇兵小隻 damage=0 攻擊 1_294.ls 因此完全無受擊反應）。
    if (dmg <= 0) return;
    // Boss 旋轉攻擊 setVulnerable(0)（1_139.ls）：旋轉期間不受傷
    if (this.bossInvulnerable(e)) return;
    // class_Character.takeDamage（1_69.ls）：先面向攻擊者，再扣血 queue HIT/DEAD
    // src 與敵人 x 相等時不改 Dir（1_69.ls:309-329 僅 >0/<0 才設 Dir）
    const srcDx = (srcX ?? this.player.x) - e.x;
    if (srcDx !== 0) e.setFlipX(srcDx < 0);
    e.setData('attackToken', ((e.getData('attackToken') as number) ?? 0) + 1);
    e.hp -= dmg;
    // queueAction（1_69.ls:139-150）：只登記 pending，下一次敵人/Boss
    // update 才 setAction；curr 已 HIT 時同 action 直接 return 不登記，
    // pending HIT 期間致命傷以 DEAD 取代（HIT 永不播放）
    if (delay > 0) {
      const act = e.hp <= 0 ? 'dead' : 'hit';
      const curHit = e.isBoss ? e.bossState === 'hit'
        : e.getData('animBusyAction') === 'hit' && this.logicalFxFrame() < (e.aiBusyUntil ?? 0);
      const pending = e.getData('pendingAction') as string | null;
      if (act === 'hit' && (curHit || pending)) return;
      if (act === 'dead' && pending === 'dead') return;
      e.setData('pendingAction', act);
      e.setData('pendingDue', this.logicalFrame() + delay); // 批次補步 backdate（第125/133輪，含 fx drain）
      e.setData('pendingFxDue', this.logicalFxFrame() + delay); // fx 域 due 供逾期錨定（第129輪）：輪盤期 fx 凍結、overdue≈0 不誤跳
      return;
    }
    this.startEnemyHit(e, overdue);
  }

  /** setAction(HIT/DEAD) 啟動（1_69.ls:117-137）：tint/後退/busy/得分/
   * 死亡排程皆以啟動幀為基準 */
  private startEnemyHit(e: Enemy, overdue = 0): void {
    // angry 擲骰不在此（每次受擊都擲是錯的）：原版 updateWait 以 hit latch
    // 每段 HIT 只擲一次（1_387.ls:94-104），見下方進入 hit 狀態處
    if (e.hp <= 0) {
      const wasBoss = !!e.isBoss;
      // 原版得分：敵人死亡動作 age1 awardPoints(1000)（1_58/1_206/1_211/1_216/1_221/1_232/1_237.ls）、
      // Boss 死亡動作第 1 幀 awardPoints(1000000)（1_135.ls）。原版敵人不掉能量球
      // （能量球只來自地圖 TILE_PICKUP_ENERGY 與可破壞物 launch）。
      // 用戶新增遭遇戰：Boss 血量 50%，擊退分數比照一半 500000（助理定值）
      this.score += wasBoss ? (this.encounterActive ? 500000 : 1000000) : 1000;
      if (wasBoss) {
        this.bossDeathSequence(e, overdue);
        return;
      }
      // 死亡動作：minion age10 bot_electriczap vol50、30f 結束；
      // bugbot/nosebot age13 explosion1 vol80、15f；largebugbot/mechbot/flying age13 explosion4 vol80、15f
      e.aiDead = true;
      e.animAction = 'dead'; e.animAge = overdue; // 影格 age 與排程同步錨定（第129輪）
      e.setAlpha(1); // PHASE 格死亡 paint 跳過 aiDead，alpha 0.3 殘留整個死亡序列
      e.setData('deadFrame', this.logicalFrame()); // backdate 第127輪（目前無讀取者，一致性）
      e.setVelocity(0, 0);
      (e.body as Phaser.Physics.Arcade.Body).enable = false;
      // 死亡動作 age1 foreColor=0 黑剪影、age2=255（1_58/1_206/1_211 等）
      e.setTintFill(0x000000);
      this.fxAfter(1 - overdue, () => { if (e.active) e.clearTint(); });
      const kind = e.getData('kind') as string;
      const isMinion = kind === 'minion1' || kind === 'minion2';
      const sfx = isMinion ? 'bot_electriczap'
        : kind === 'bugbot' || kind === 'nosebot' ? 'b10_explosion1' : 'b10_explosion4';
      this.fxAfter((isMinion ? 10 : 13) - 1 - overdue, () => { // age N 距 age1 為 N-1 幀
        if (e.active) { // 換關後不補播（同爆炸特效守衛）
          audioMgr(this).playSound(sfx, (isMinion ? 0.5 : 0.8) * 100, PRI.LOW);
        }
        // age13 爆炸特效：bugbot/nosebot SmallRobotExplosion posZ20
        // （1_211/1_216.ls）、largebugbot/mechbot/flying BigRobotExplosion
        // posZ40（1_221/1_232/1_237.ls）；minion 無爆炸特效（1_58/1_206.ls）
        if (!isMinion && e.active) {
          const small = kind === 'bugbot' || kind === 'nosebot';
          this.playExplosion(small ? 'smallRobot' : 'bigRobot', e.x, e.y, small ? 20 : 40, e.flipX);
        }
      });
      this.fxAfter((isMinion ? 30 : 15) - overdue, () => e.destroy());
      return;
    }
    // Boss HIT 重入以 bossState 為準（latch 保證同段 HIT 只擲一次 angry、
    // 不重置 bossAge；aiBusyUntil 時鐘空檔不重入，1_69/1_387.ls）
    if (e.isBoss && e.bossState === 'hit') return;
    // queueAction（1_69.ls）：currAction 已是 HIT 時直接 return，第二次受擊
    // 只扣血/面向（上方已處理），不重啟 HIT 序列/後退/busy 計時。
    if (e.getData('animBusyAction') === 'hit' && this.logicalFxFrame() < (e.aiBusyUntil ?? 0)) return;
    if (e.isBoss) {
      // HIT priority3 > ATTACK2（1_158.ls）：立即中斷 melee/laser/approach/
      // avoid/idle，AI 轉 WAITING（1_64.ls:389-391）；hit repeat4 影格 4f/busy 5f（1_136.ls）
      const whirl = e.getData('whirl') as Phaser.GameObjects.Image | undefined;
      if (whirl) { whirl.destroy(); e.setData('whirl', undefined); }
      audioMgr(this).stopSound('boss_spin'); // action stop()（1_139.ls:31-36）
      e.bossState = 'hit';
      e.bossAge = overdue; // age 對齊 due（第129輪），angry latch age2 判定不延後
      e.setVelocity(0, 0);
      // angry 擲骰不在受擊當下：updateWait 晚約兩幀看到 HIT 才擲，
      // 血量含追加傷害（1_387.ls）；latch 每段 HIT 只擲一次
      e.bossHitLatch = true;
    }
    // HIT 動作（1_59/1_217.ls 等）：單幀 repeat4；advance 在 Actor.update
    // （1_62.ls）age4 設 done、actionDone 快取次幀才切 READY（1_46/1_69.ls），
    // 故 hit 影格與後退只跑 age1-4 共 4 幀/4 步 -40px，busy 對 AI 可見 5 幀
    // （waiting 嚴格大於 aiBusyUntil=+4 於第 5 幀釋放）；age1 foreColor=0
    e.aiWasHit = true;
    e.setData('animBusyAction', 'hit');
    if (!e.isBoss) { e.animAction = 'hit'; e.animAge = overdue; } // 影格同步（第129輪）
    e.aiBusyUntil = this.fxFrame + 4 - this.stepLag - overdue;
    e.setTintFill(0x000000);
    this.fxAfter(1 - overdue, () => { if (e.active) e.clearTint(); });
    for (let i = 0; i < 4; i++) {
      this.fxAfter(i - overdue, () => {
        // moveBy(-10*Dir) 用當下 Dir（hit 全系列）：hit 中反側再受擊只面向，
        // 剩餘後退步反向，不捕捉首次 dir
        if (e.active && !e.aiDead) this.moveByChar(e, -10 * (e.flipX ? -1 : 1), 0, this.enemyMask(e));
      });
    }
  }

  private hurtPlayer(dmg: number, srcX?: number, delay = 1): boolean {
    // 原版無受擊後無敵（setTempInvulnerability 全腳本從未被呼叫，1_69.ls）；
    // 只有變身中 invulnerable 與 HITPROOF 密技擋傷害。移除先前自定的 hurtCd 600ms。
    // setVulnerable(0)：victory/dead/transform action（1_335~347/1_122/1_127.ls）；
    // meleeAttackCheck isAttackable 假回傳 0，攻擊方播 miss 音（1_158.ls）
    if (this.player.actionState === 'victory' || this.player.actionState === 'death') return false;
    if (this.player.invincible || this.cheatInvuln) return false;
    if (dmg <= 0) return false; // takeDamage amt<=0 return 0（1_69.ls）
    // takeDamage（1_69.ls:322-331）無 hp 守衛：致命傷後同幀後續彈
    // 照面向、照扣血（pending DEAD 已登記則不重登記，見下）
    if (srcX !== undefined && srcX !== this.player.x) {
      const nextFacing = srcX > this.player.x ? 1 : -1;
      if (nextFacing !== this.player.facing) {
        this.player.facing = nextFacing;
        // paint 每幀以 Dir 設 flipH（1_62/1_69.ls）：pending HIT 啟動前
        // 當幀影格即翻向攻擊者，不等下一幀 hit 序列
        this.player.refreshFacing();
      }
    }
    this.player.hp -= dmg;
    this.attackSeq++; // HIT/DEAD 優先權高於 ATTACK，中斷並取消未觸發 age 回呼
    getCharacterProfile(this.player.charId).hooks?.onHit?.();
    // queueAction（1_69.ls）：登記 pending，下一次 player update 啟動；
    // curr HIT 同 action 不登記、pending HIT 致命以 DEAD 取代
    if (delay > 0) {
      const act = this.player.hp <= 0 ? 'dead' : 'hit';
      if (act === 'hit' && (this.player.actionState === 'hit' || this.pendingPlayerAction)) return true;
      if (act === 'dead' && this.pendingPlayerAction === 'dead') return true;
      this.pendingPlayerAction = act;
      this.pendingPlayerDue = this.logicalFrame() + delay; // 同上，startPlayerHit 錨點為邏輯幀
      return true;
    }
    return this.startPlayerHit();
  }

  /** setAction(HIT/DEAD) 啟動（1_69.ls）：死亡音效/序列/排程以啟動幀為基準 */
  private startPlayerHit(startFrame = this.logicalFrame(), forceDead = false): boolean { // 預設邏輯幀（第134輪：碰撞步 stepLag>0 整組排程不晚）
    // forceDead：pending DEAD 登記後消費前補血不取消死亡（原版
    // queueAction DEAD 下一幀無條件 setAction，補血不抹消）（第147輪）
    if (this.player.hp <= 0 || forceDead) {
      // 用戶新增遭遇戰（2026-12-24 更正）：玩家死亡不結束遭遇，
      // Boss 與血條保留、血量不重置，玩家滿血重生後繼續打；
      // BGM 維持遭遇戰曲（bgmKey=music_bg2，重生補播）
      // 外星人 dead reset 先 setState(STATE_TIME_UP) 播 hero_sel，再 b10_death
      //（1_122.ls:35-36）；age13 影子縮小為 CHAR_SIZE[BEN]*2
      if (this.player.form) {
        this.transform.forceTimeUpOnDeath(startFrame);
        this.afterFrames(12, () => { this.transform.shadowFormId = 'ben'; }, startFrame);
      }
      // 死亡動作 reset：b10_death vol80（各 char dead action，如 1_48/1_122.ls）
      this.playOneShotSfx('b10_death', (0.8) * 100, PRI.LOW);
      // dead age45 才 playerDead() -> GAMESTATE_PLAYER_DEAD init：stopMusic +
      // b10_lose vol80（1_48/1_122.ls:40-46、1_158.ls:506-512），其後 30f
      // tryagain/missionfailed + miss_window（1_158.ls:528-535）
      this.afterFrames(45, () => {
        this.stopMusic();
        this.playOneShotSfx('b10_lose', (0.8) * 100, PRI.LOW);
      }, startFrame);
      const inMission = !!this.mission || this.bossActive;
      const deathForm = this.player.form;
      const deathInLockedMission = !!this.mission;
      this.afterFrames(45 + 30, () =>
        this.showHudMessage(inMission ? 'missionfail' : 'tryagain', 45), startFrame); // filmLoop 45f
      // 死亡序列 [hit x3, fall x3, dead]，age=45 幀後結算：滿血重生於起點（續作規格）
      this.player.busy = true;
      this.player.invincible = true;
      this.player.stopMoving();
      const deathDur = this.player.playAction('death', {
        startFrame,
        onComplete: () => {
          if (this.pendingBenRespawn) {
            this.pendingBenRespawn = false;
            this.player.setForm(null); // 非法地面變回死亡：respawn 為小班
            this.transform.clearEnergy();
          } else if (deathForm && deathInLockedMission) {
            // 任務關鎖定英雄重生保留型態：forceTimeUpOnDeath 已把
            // energyLeft 歸零，須恢復能量+STATE_TRANSFORMED，否則
            // transformed=false 與 alien 型態脫鉤（X 誤開輪盤等）
            this.transform.beginExternalTransform(deathForm);
          } else if (deathForm) {
            // 大廳/Boss 外星人死亡重生回小班（原版死亡回大廳為小班）：
            // 否則 alien 型態+energy=0 可無限操作、按 X 誤開輪盤蹲姿
            // 套 ben 影格；回小班後可正常重新變身
            this.player.setForm(null);
            this.transform.clearEnergy();
          }
          this.player.hp = this.player.maxHp;
          this.enemyShots.clear(true, true);
          const [rx, ry] = this.levelStartPos ?? this.currentMap.start;
          this.player.setPosition(rx, ry); // 該地圖 TILE_MAP_START 起點
          this.snapView(rx, ry); // 重生傳送鏡頭直接到位（同進關 snapView）：
          // 不 snap 時 updateView 滑行掃圖、updateStreaming 沿途 spawn
          // 敵人即 VOID 永不 despawn，等於免費掃圖啟動整段路徑（第123輪）
          this.player.busy = false;
          // Boss遭遇戰重生2秒無敵（用戶2026-12-25）：閃爍提示
          if (this.encounterActive) { this.player.invincible = true;
            const blink=this.time.addEvent({delay:100,repeat:19,callback:()=>this.player.setAlpha(this.player.alpha<1?1:0.4)});
            this.afterMainFrames(60,()=>{blink.remove();this.player.setAlpha(1);this.player.invincible=false;});
          } else this.player.invincible = false;
          this.transform.shadowFormId = null;
          this.player.stopMoving();
          // 續作同圖重生：原版回大廳 INTRO 重起 startMusic，此處重生補播當前
          // BGM；延後 2 幀確保在 age45 stopMusic 之後（同幀競態不被淡出殺掉）
          this.afterMainFrames(2, () => { if (this.bgmKey) this.playBgm(this.bgmKey); });
        },
      });
      // 缺 death 序列（替換英雄 fallback profile）playAction 回 0 且不
      // 同步呼叫 onComplete：以 45f 同錨排程重生，與 stopMusic/訊息對齊
      if (!deathDur) this.afterFrames(45, () => {
        if (this.pendingBenRespawn) {
          this.pendingBenRespawn = false;
          this.player.setForm(null);
          this.transform.clearEnergy();
        } else if (deathForm && deathInLockedMission) {
          this.transform.beginExternalTransform(deathForm);
        } else if (deathForm) {
          this.player.setForm(null);
          this.transform.clearEnergy();
        }
        this.player.hp = this.player.maxHp;
        this.enemyShots.clear(true, true);
        const [rx, ry] = this.levelStartPos ?? this.currentMap.start;
        this.player.setPosition(rx, ry);
        this.snapView(rx, ry); // 同上：重生鏡頭直接到位、不滑行掃圖 spawn
        this.player.busy = false;
        this.player.invincible = false;
        this.transform.shadowFormId = null;
        this.player.stopMoving();
        this.player.playAction('idle'); // 清保留的 'death' 狀態語意（同序列完成路徑）
        this.afterMainFrames(2, () => { if (this.bgmKey) this.playBgm(this.bgmKey); });
      }, startFrame);
      return true;
    }
    // queueAction（1_69.ls）：currAction 已是 HIT 時直接 return，第二次受擊
    // 只扣血/面向（上方已處理），不重啟 hit 序列/後退/busy 計時。
    if (this.player.actionState === 'hit') return true;
    this.skillCd = 0; // HIT 中斷 ATTACK（ACTION_PRIORITY 3>2，1_158.ls）
    // 受擊序列：hit + 每幀後退 -10*facing + 閃爍（Player 內處理）
    this.player.playAction('hit', { startFrame });
    // hit 影格 4 幀但 busy 對 controller 可見 5 幀（done 快取次幀切 READY
    // 前 controller 已跑，1_46/1_69/1_89.ls），busy 與影格時長脫鉤
    this.player.setBusy(5 * 1000 / 30);
    return true;
  }

  /** 消費到期 pending（角色 update 的 queue 處理，1_69.ls:181-213） */
  private consumeEnemyPending(e: Enemy): void {
    const act = e.getData('pendingAction') as string | null;
    if (!act || e.aiDead || !e.active) return;
    if (this.logicalFrame() < ((e.getData('pendingDue') as number) ?? 0)) return; // 讀取端 logical（第128輪）
    e.setData('pendingAction', null);
    // 逾期錨定（第129輪）：碰撞步登記、AI 步消費，批次補步消費步邏輯幀
    // 可達 due+stepLag，原排程全錨消費步晚 overdue 幀且影格脫鉤；fx 域
    // due 使輪盤凍結期 overdue≈0（game 域會誤跳 2 幀），cap2 保證不跳完
    // 死亡序列（15/30f、Boss 70f 皆遠大於 2）
    const overdue = Math.min(2, Math.max(0,
      this.logicalFxFrame() - ((e.getData('pendingFxDue') as number) ?? this.logicalFxFrame())));
    this.startEnemyHit(e, overdue);
  }

  private consumePlayerPending(force = false): void {
    if (!this.pendingPlayerAction) return;
    if (!force && this.gameFrame < this.pendingPlayerDue) return;
    const act = this.pendingPlayerAction;
    this.pendingPlayerAction = null;
    // 優先權仲裁（1_69.ls update + 1_158.ls ACTION_PRIORITY：TRANSFORM 5
    // > HIT 3、DEAD 6 > TRANSFORM 5；keyDown X 只看 busy 不看 pending）：
    // 輪盤按住期間 pending HIT 到期直接丟棄零播放零後退（原版 curr
    // TRANSFORM 不可中斷、nextAction 無條件清 VOID）；pending DEAD 必勝，
    // 先取消輪盤再啟動死亡（否則 frameLocked 凍結死亡序列、放開 X
    // 選中 hp<=0 復活成外星人、取消則 busy 殘留軟鎖）
    if (this.transform.wheelHeld) {
      if (act === 'hit') return;
      this.transform.cancelWheelForDeath();
    }
    // force 提前消費時 S=當下幀（不可用未來 due，否則守衛推進負值夾 0 仍正確但語意錯）
    this.startPlayerHit(Math.min(this.pendingPlayerDue, this.gameFrame), act === 'dead');
  }

  private inputLocked(): boolean {
    return this.logicalFrame() < this.inputLockFrame; // 碰撞步 markerUpdate 受益，其餘呼叫 stepLag=0 不變（第128輪）
  }

  /** 鎖輸入 N 幀：以 gameFrame 計，與狀態序列同一時鐘（切分頁/卡頓不脫節；
   * 原版 class_Game 以 gameStateAt/gameFrame 計幀，1_158.ls） */
  private lockInput(frames: number): void {
    this.inputLockFrame = Math.max(this.inputLockFrame, this.logicalFrame() + frames); // backdate 第127輪（max 保既有較長鎖）
    this.player?.stopMoving();
  }

  /**
   * HUD 訊息橫幅 anim_text_* filmLoop（幀序已解析，filmloop-frames.md）：
   * 4f 滑入（top 由左、bottom 由右，alpha 0.30/0.49/0.65/0.83，white_flash
   * alpha 0.50/0.32/0.10/無）-> 靜止（bossunlock 每幀 alpha 1/0.40 交替閃爍）
   * -> 6f 滑出（white_flash 0.50/0.32/0.10，top 向右、bottom 向左，
   * alpha 1/0.87/0.74/0.60/0.45/0.30）。定格座標見 MSG_POS per-message 表。
   * anim_text_go 共 35f：第 22~30f go/bigGO 交替閃爍、滑出改 bigGO 且方向相反。
   * durFrames 為總幀數（多數 45、continue 60、bossunlock 74、go 35）。
   */
  // anim_text_* filmLoop per-message 位置表（filmloop-frames.md 逐幀 loc）：
  // 滑入 4f x / 定格 xy / 滑出 6f x，y 全程 = 定格 y
  private static readonly MSG_POS: Record<string, {
    inTop: number[]; inBot: number[]; holdTop: [number, number];
    holdBot: [number, number]; outTop: number[]; outBot: number[];
  }> = {
  '1of': { inTop: [60, 120, 180, 240], inBot: [551, 487, 423, 359], holdTop: [300, 193], holdBot: [295, 204], outTop: [300, 360, 420, 480, 540, 600], outBot: [295, 236, 177, 118, 59, 0] },
  '2of': { inTop: [61, 121, 181, 241], inBot: [550, 486, 422, 358], holdTop: [301, 193], holdBot: [294, 204], outTop: [301, 361, 421, 481, 541, 601], outBot: [294, 235, 176, 117, 58, -1] },
  '3of': { inTop: [62, 122, 182, 242], inBot: [551, 487, 423, 359], holdTop: [302, 192], holdBot: [295, 204], outTop: [302, 362, 422, 482, 542, 602], outBot: [295, 236, 177, 118, 59, 0] },
  '4of': { inTop: [61, 121, 181, 241], inBot: [552, 488, 424, 360], holdTop: [301, 192], holdBot: [296, 204], outTop: [301, 361, 421, 481, 541, 601], outBot: [296, 237, 178, 119, 60, 1] },
  '5of': { inTop: [61, 121, 181, 241], inBot: [550, 486, 422, 358], holdTop: [301, 193], holdBot: [294, 204], outTop: [301, 361, 421, 481, 541, 601], outBot: [294, 235, 176, 117, 58, -1] },
  '6of': { inTop: [61, 121, 181, 241], inBot: [551, 487, 423, 359], holdTop: [301, 193], holdBot: [295, 204], outTop: [301, 361, 421, 481, 541, 601], outBot: [295, 236, 177, 118, 59, 0] },
  '7of': { inTop: [60, 120, 180, 240], inBot: [554, 490, 426, 362], holdTop: [300, 193], holdBot: [298, 204], outTop: [300, 360, 420, 480, 540, 600], outBot: [298, 239, 180, 121, 62, 3] },
  '8of': { inTop: [61, 121, 181, 241], inBot: [550, 486, 422, 358], holdTop: [301, 194], holdBot: [294, 205], outTop: [301, 361, 421, 481, 541, 601], outBot: [294, 235, 176, 117, 58, -1] },
  '9of': { inTop: [61, 121, 181, 241], inBot: [551, 487, 423, 359], holdTop: [301, 193], holdBot: [295, 205], outTop: [301, 361, 421, 481, 541, 601], outBot: [295, 236, 177, 118, 59, 0] },
  'allcomplete': { inTop: [-2, 74, 150, 226], inBot: [601, 525, 449, 373], holdTop: [302, 194], holdBot: [297, 205], outTop: [302, 362, 421, 481, 540, 600], outBot: [297, 237, 178, 118, 59, -1] },
  'awesome': { inTop: [60, 120, 180, 240], inBot: [550, 486, 422, 358], holdTop: [300, 194], holdBot: [294, 205], outTop: [300, 360, 420, 480, 540, 600], outBot: [294, 235, 176, 117, 58, -1] },
  'bossdefeat': { inTop: [60, 120, 180, 240], inBot: [550, 486, 422, 358], holdTop: [300, 194], holdBot: [294, 205], outTop: [300, 360, 420, 480, 540, 600], outBot: [294, 235, 176, 117, 58, -1] },
  'bosslocked': { inTop: [60, 120, 180, 240], inBot: [550, 486, 422, 358], holdTop: [300, 194], holdBot: [294, 205], outTop: [300, 360, 420, 480, 540, 600], outBot: [294, 235, 176, 117, 58, -1] },
  'bossunlock': { inTop: [-2, 74, 149, 225], inBot: [599, 523, 446, 370], holdTop: [300, 195], holdBot: [294, 206], outTop: [300, 360, 420, 480, 540, 600], outBot: [294, 235, 177, 118, 60, 1] },
  'congratulations': { inTop: [61, 121, 181, 241], inBot: [550, 486, 422, 358], holdTop: [301, 193], holdBot: [294, 205], outTop: [301, 361, 421, 481, 541, 601], outBot: [294, 235, 176, 117, 58, -1] },
  'continue': { inTop: [59, 119, 179, 239], inBot: [550, 486, 422, 358], holdTop: [299, 194], holdBot: [294, 205], outTop: [299, 359, 419, 479, 539, 599], outBot: [294, 235, 176, 117, 58, -1] },
  // 用戶新增 ENCOUNTER!：定格上下半同中心 x=300、上半頂 y=190、下半頂
  // y=206（reg origin (0.5,0) 見 MSG_REG），完全接合無接縫；滑入/滑出
  // 位移比照 awesome（上左入下右入），勿套原版 loc 差 -6px 會錯開
  'encounter': { inTop: [60, 120, 180, 240], inBot: [556, 492, 428, 364], holdTop: [300, 190], holdBot: [300, 206], outTop: [300, 360, 420, 480, 540, 600], outBot: [300, 241, 182, 123, 64, 5] },
  'findmore': { inTop: [59, 119, 179, 239], inBot: [550, 486, 422, 358], holdTop: [299, 194], holdBot: [294, 205], outTop: [299, 359, 419, 479, 539, 599], outBot: [294, 235, 176, 117, 58, -1] },
  'mastered': { inTop: [59, 119, 179, 239], inBot: [551, 487, 423, 359], holdTop: [299, 193], holdBot: [295, 205], outTop: [299, 359, 419, 479, 539, 599], outBot: [295, 236, 177, 118, 59, 0] },
  'misscomp': { inTop: [15, 88, 161, 233], inBot: [587, 515, 443, 372], holdTop: [306, 195], holdBot: [300, 206], outTop: [306, 362, 417, 473, 528, 584], outBot: [300, 240, 180, 121, 61, 1] },
  'missionfail': { inTop: [16, 88, 161, 233], inBot: [551, 488, 425, 363], holdTop: [305, 195], holdBot: [300, 206], outTop: [305, 357, 409, 461, 513, 565], outBot: [300, 249, 197, 146, 94, 43] },
  'progress': { inTop: [59, 119, 179, 239], inBot: [550, 486, 422, 358], holdTop: [299, 194], holdBot: [294, 205], outTop: [299, 359, 419, 479, 539, 599], outBot: [294, 235, 176, 117, 58, -1] },
  'ready': { inTop: [62, 122, 181, 241], inBot: [528, 469, 411, 352], holdTop: [300, 195], holdBot: [294, 206], outTop: [300, 346, 391, 437, 482, 528], outBot: [294, 250, 205, 161, 116, 72] },
  'timeup': { inTop: [46, 110, 175, 239], inBot: [549, 487, 424, 362], holdTop: [303, 195], holdBot: [300, 206], outTop: [303, 347, 390, 434, 477, 521], outBot: [300, 257, 214, 170, 127, 84] },
  'tryagain': { inTop: [-4, 69, 142, 214], inBot: [587, 515, 443, 372], holdTop: [287, 194], holdBot: [300, 206], outTop: [287, 343, 398, 454, 509, 565], outBot: [300, 240, 180, 121, 61, 1] },
  };

  // ingame_* reg origin（hud Members.csv reg / 圖尺寸；loc 為 reg point）
  private static readonly MSG_REG: Record<string, [number, number]> = {
    'ingame_1of_bottom': [251 / 503, 5 / 11],
    'ingame_1of_top': [252 / 505, 6 / 12],
    'ingame_2of_bottom': [258 / 517, 5 / 11],
    'ingame_2of_top': [258 / 517, 6 / 12],
    'ingame_3of_bottom': [259 / 518, 6 / 12],
    'ingame_3of_top': [257 / 515, 5 / 11],
    'ingame_4of_bottom': [256 / 513, 6 / 12],
    'ingame_4of_top': [259 / 518, 6 / 12],
    'ingame_5of_bottom': [258 / 517, 5 / 11],
    'ingame_5of_top': [259 / 518, 6 / 12],
    'ingame_6of_bottom': [259 / 518, 5 / 11],
    'ingame_6of_top': [259 / 518, 6 / 12],
    'ingame_7of_bottom': [251 / 503, 5 / 11],
    'ingame_7of_top': [255 / 511, 5 / 11],
    'ingame_8of_bottom': [258 / 517, 5 / 11],
    'ingame_8of_top': [259 / 518, 6 / 12],
    'ingame_9of_bottom': [259 / 518, 6 / 12],
    'ingame_9of_top': [259 / 518, 6 / 12],
    'ingame_allcomplete_bottom': [252 / 503, 5 / 11],
    'ingame_allcomplete_top': [251 / 503, 5 / 11],
    'ingame_awesome_bottom': [113 / 227, 5 / 10],
    'ingame_awesome_top': [114 / 228, 6 / 12],
    'ingame_bigGO_bottom': [72 / 144, 11 / 22],
    'ingame_bigGO_top': [72 / 144, 11 / 23],
    'ingame_bossdefeat_bottom': [165 / 330, 5 / 11],
    'ingame_bossdefeat_top': [165 / 330, 5 / 11],
    'ingame_bosslocked_bottom': [241 / 432, 5 / 11],
    'ingame_bosslocked_top': [241 / 432, 5 / 11],
    'ingame_bossunlock_bottom': [241 / 482, 5 / 11],
    'ingame_bossunlock_top': [241 / 482, 5 / 11],
    'ingame_congratulations_bottom': [191 / 382, 6 / 12],
    'ingame_congratulations_top': [191 / 382, 6 / 12],
    'ingame_continue_bottom': [197 / 392, 5 / 11],
    // 用戶新增 ENCOUNTER! 上下半（238x16 / 238x15）：origin (0.5,0)，
    // holdTop (300,190)/holdBot (300,206) 即上半頂190、下半頂206接合
    'ingame_encounter_bottom': [0.5, 0],
    'ingame_encounter_top': [0.5, 0],
    'ingame_continue_top': [196 / 393, 6 / 12],
    'ingame_findmore_bottom': [241 / 481, 5 / 11],
    'ingame_findmore_top': [240 / 482, 6 / 12],
    'ingame_go_bottom': [36 / 73, 5 / 11],
    'ingame_go_top': [36 / 73, 5 / 11],
    'ingame_mastered_bottom': [266 / 532, 6 / 12],
    'ingame_mastered_top': [267 / 535, 6 / 12],
    'ingame_misscomp_bottom': [213 / 426, 5 / 11],
    'ingame_misscomp_top': [213 / 426, 5 / 11],
    'ingame_missionfail_bottom': [162 / 323, 5 / 11],
    'ingame_missionfail_top': [161 / 323, 5 / 11],
    'ingame_newhero_bottom': [217 / 433, 5 / 11],
    'ingame_newhero_top': [216 / 433, 5 / 11],
    'ingame_progress_bottom': [173 / 346, 5 / 11],
    'ingame_progress_top': [172 / 344, 6 / 12],
    'ingame_ready_bottom': [77 / 154, 5 / 11],
    'ingame_ready_top': [77 / 154, 5 / 11],
    'ingame_timeup_bottom': [107 / 214, 5 / 11],
    'ingame_timeup_top': [109 / 219, 5 / 11],
    'ingame_tryagain_bottom': [125 / 250, 6 / 13],
    'ingame_tryagain_top': [111 / 222, 6 / 12],
  };

  private showHudMessage(name: string, durFrames = 45, sound = true): void {
    const topKey = `ingame_${name}_top`;
    const bottomKey = `ingame_${name}_bottom`;
    // ingame 圖遲到（Boot stall 背景 drain 期間）不可整段遺失：缺圖先以
    // blank-1px 占位建物件、msgState/音效照原時序，圖到達 onLateTexture
    // 就地換真圖（同 allFade 缺圖登記補建）；播完物件銷毀不復活舊訊息
    this.ensureBlankTexture();
    this.clearHudMessage();
    if (sound) {
      if (this.cache.audio.exists('b10_miss_window')) {
        audioMgr(this).playSound('b10_miss_window', (0.8) * 100, PRI.LOW);
      } else {
        this.ensureBgmTrack('b10_miss_window'); // 缺檔主動重載（第134輪，原只登記 pending 不 ensure、冷卻期必遺失）
        this.pendingBannerSfx = { key: 'b10_miss_window', vol: (0.8) * 100,
          expireFrame: this.logicalFrame() + (name === 'go' ? 35 : durFrames) }; // backdate 第127輪
      }
    }
    const isGo = name === 'go';
    const total = isGo ? 35 : durFrames;
    const pos = GameScene.MSG_POS[name] ?? GameScene.MSG_POS.awesome;
    const top = this.add.image(pos.inTop[0], pos.holdTop[1],
      this.textures.exists(topKey) ? topKey : 'blank-1px')
      .setScrollFactor(0).setDepth(9500);
    const bottom = this.add.image(pos.inBot[0], pos.holdBot[1],
      this.textures.exists(bottomKey) ? bottomKey : 'blank-1px')
      .setScrollFactor(0).setDepth(9500);
    const setMsgOrigin = (img: Phaser.GameObjects.Image, key: string) => {
      const r = GameScene.MSG_REG[key];
      if (r) img.setOrigin(r[0], r[1]);
    };
    setMsgOrigin(top, topKey);
    setMsgOrigin(bottom, bottomKey);
    if (name === 'bosslocked') {
      // filmLoop sprite rect 277x11，member 圖 432x11 reg(241,5)：原版把
      // 432 寬圖擠進 277 寬 rect（filmloop-frames.md anim_text_bosslocked）
      top.setDisplaySize(277, 11).setOrigin(241 / 432, 5 / 11);
      bottom.setDisplaySize(277, 11).setOrigin(241 / 432, 5 / 11);
    }
    this.msgTop = top;
    this.msgBottom = bottom;
    this.msgFlash = this.add.image(300, 200,
      this.textures.exists('white_flash') ? 'white_flash' : 'blank-1px')
      .setOrigin(0.5, 0.5).setScrollFactor(0).setDepth(9499);
    const flash = this.msgFlash;
    // alpha = 1 - blend/255（filmloop-frames.md blend 精確值）
    const inAlpha = [77, 125, 166, 212].map((v) => v / 255);
    const flashAlpha = [128, 82, 26, 0].map((v) => v / 255);
    const outAlpha = [255, 222, 189, 153, 115, 77].map((v) => v / 255);
    // continue/tryagain blend 例外：滑入第2f blend132、滑出第3/4f
    // blend68/104（tryagain 僅 top，bottom 標準值）
    const inAlphaTop = [...inAlpha]; const inAlphaBot = [...inAlpha];
    const outAlphaTop = [...outAlpha]; const outAlphaBot = [...outAlpha];
    if (name === 'continue' || name === 'tryagain') {
      inAlphaTop[1] = 123 / 255; outAlphaTop[2] = 187 / 255; outAlphaTop[3] = 151 / 255;
      if (name === 'continue') {
        inAlphaBot[1] = 123 / 255; outAlphaBot[2] = 187 / 255; outAlphaBot[3] = 151 / 255;
      }
    }
    const apply = (frame: number) => {
      if (!top.active || !bottom.active) return;
      if (frame <= 4) {
        const i = frame - 1;
        if (isGo) {
          // anim_text_go 滑入 loc（filmloop-frames.md）
          top.setPosition([125, 169, 213, 256][i], 195).setAlpha(inAlphaTop[i]);
          bottom.setPosition([501, 449, 397, 346][i], 206).setAlpha(inAlphaBot[i]);
        } else {
          top.setPosition(pos.inTop[i], pos.holdTop[1]).setAlpha(inAlphaTop[i]);
          // bossunlock bottom 滑入 1~3f y=205（第4f 起 206，filmLoop loc）
          const botY = name === 'bossunlock' && frame <= 3 ? 205 : pos.holdBot[1];
          bottom.setPosition(pos.inBot[i], botY).setAlpha(inAlphaBot[i]);
        }
        flash?.setAlpha(flashAlpha[i]).setVisible(flashAlpha[i] > 0);
      } else if (frame <= total - 6) {
        // 靜止期；bossunlock 閃爍、go 第 22~30f bigGO 交替
        let alpha = 1;
        if (name === 'bossunlock') alpha = frame % 2 === 1 || frame === 68 ? 1 : 0.4; // 第68f blend0
        if (isGo && frame >= 22 && frame <= 30) {
          // bigGO 幀集合 {22,23,24,26,28,29,30}、white_flash 偶數幀
          // α0.5（filmloop-frames.md anim_text_go，非奇偶交替）
          const big = [22, 23, 24, 26, 28, 29, 30].includes(frame);
          // bigGO 遲到缺席時退回 go 圖顯示（原整段 invisible，go 圖
          // 第28f後抵達也永不顯示；第120輪）
          const bigTop = big && this.textures.exists('ingame_bigGO_top');
          const bigBot = big && this.textures.exists('ingame_bigGO_bottom');
          const tk = bigTop ? 'ingame_bigGO_top' : topKey;
          const bk = bigBot ? 'ingame_bigGO_bottom' : bottomKey;
          if (this.textures.exists(tk)) { top.setTexture(tk); setMsgOrigin(top, tk); }
          if (this.textures.exists(bk)) { bottom.setTexture(bk); setMsgOrigin(bottom, bk); }
          top.setVisible(this.textures.exists(tk));
          bottom.setVisible(this.textures.exists(bk));
          top.setPosition(bigTop ? 306 : 300, bigTop ? 189 : 195);
          bottom.setPosition(294, bigBot ? 211 : 206);
          flash?.setAlpha(frame % 2 === 0 ? 0.5 : 0).setVisible(frame % 2 === 0);
        } else if (isGo) {
          top.setVisible(true); bottom.setVisible(true);
          top.setPosition(300, 195).setAlpha(alpha);
          bottom.setPosition(294, 206).setAlpha(alpha);
          flash?.setVisible(false);
        } else {
          top.setPosition(pos.holdTop[0], pos.holdTop[1]).setAlpha(alpha);
          // bossunlock 第6f bottom (293,207) 例外（filmLoop loc）
          if (name === 'bossunlock' && frame === 6) bottom.setPosition(293, 207).setAlpha(alpha);
          else bottom.setPosition(pos.holdBot[0], pos.holdBot[1]).setAlpha(alpha);
          flash?.setVisible(false);
        }
      } else if (frame <= total) {
        const i = frame - (total - 6) - 1; // 0..5
        flash?.setAlpha(flashAlpha[Math.min(i, 3)]).setVisible(i < 3);
        if (isGo) {
          // 滑出期 bigGO 缺席同退回 go 圖（第120輪）
          const tk = this.textures.exists('ingame_bigGO_top') ? 'ingame_bigGO_top' : topKey;
          const bk = this.textures.exists('ingame_bigGO_bottom') ? 'ingame_bigGO_bottom' : bottomKey;
          if (this.textures.exists(tk)) { top.setTexture(tk); setMsgOrigin(top, tk); }
          if (this.textures.exists(bk)) { bottom.setTexture(bk); setMsgOrigin(bottom, bk); }
          top.setVisible(this.textures.exists(tk));
          bottom.setVisible(this.textures.exists(bk));
          // anim_text_go 滑出 loc（filmloop-frames.md）
          top.setPosition([306, 257, 207, 157, 107, 56][i], 189).setAlpha(outAlphaTop[i]);
          bottom.setPosition([294, 346, 398, 450, 502, 554][i], 211).setAlpha(outAlphaBot[i]);
        } else {
          top.setPosition(pos.outTop[i], pos.holdTop[1]).setAlpha(outAlphaTop[i]);
          // bossunlock bottom 滑出 72~74f y=205（i>=3）
          const botY = name === 'bossunlock' && i >= 3 ? 205 : pos.holdBot[1];
          bottom.setPosition(pos.outBot[i], botY).setAlpha(outAlphaBot[i]);
        }
      } else {
        top.destroy(); bottom.destroy(); flash?.destroy();
        if (this.msgState?.apply === apply) this.msgState = null;
      }
    };
    // _messageStartFrame=gameFrame（1_320.ls）：第 1 幀同步呈現，
    // 之後 updateHudTimers 以 gameFrame 索引推進（popup 凍結自動成立）
    this.msgState = { startFrame: this.logicalFrame(), applied: 1, apply, name, topKey, bottomKey }; // backdate 第127輪：apply(1) 同步呈現後 updateHudTimers 跳至 f=lag+1 邏輯幀
    apply(1);
  }

  /** GAMESTATE_COUNTDOWN（1_158.ls）：ready 45f -> 30f go（b10_big_success vol80）-> 60f PLAY */
  private countdown(): void {
    this.lockInput(60);
    this.showHudMessage('ready', 45);
    this.afterFrames(30, () => {
      this.showHudMessage('go', 35, false);
      if (this.cache.audio.exists('b10_big_success')) {
        audioMgr(this).playSound('b10_big_success', (0.8) * 100, PRI.LOW);
      } else {
        this.ensureBgmTrack('b10_big_success'); // 同上（第134輪）
        this.pendingBannerSfx = { key: 'b10_big_success', vol: (0.8) * 100,
          expireFrame: this.logicalFrame() + 35 }; // 同上（countdown 主步 stepLag=0 不變）
      }
    });
  }

  /** 統一 Y-Sort：所有以腳底為 origin 的物件 depth = 腳底 Y */
  /**
   * updateCollisions + collide（class_Game 1_158.ls:937-1016）：逐敵人交錯
   * 「推玩家 -> 被全部投射物判定 -> 推全部其他敵人」，再投射物對可破壞物、
   * 最後投射物碰玩家；子彈 kill 後當幀仍判定（一發多目標）。
   * diff=(o2-o1)/point(1,VERTICAL_SCALAR=0.8)，
   * minDist=size1+size2（CHAR_SIZE），adjustment=diff*((minDist-dist)/dist)*point(1,0.4)，
   * 雙方皆 solid+movable 時 bias=0.5 各退一半；一方 immobile（變身/變回/勝利
   * action setImmobile(1)，isMovable=not immobile，1_69.ls）時另一方全退、
   * immobile 方不動；雙方皆 immobile 不推。死亡敵人 setSolid(0) 不推（各 dead action）。
   * 敵人對敵人原版雙向各跑一次（o1/o2 互換），照搬。
   */
  private updateCollisions(stepLogical = this.gameFrame): void {
    const cam = this.cameras.main.worldView;
    const onScreen = (x: number, y: number) =>
      x >= cam.x && x <= cam.x + cam.width && y >= cam.y && y <= cam.y + cam.height;
    type Body = { x: number; y: number; size: number; movable: boolean; move: (dx: number, dy: number) => void };
    const collide = (o1: Body, o2: Body) => {
      let diffX = o2.x - o1.x;
      let diffY = (o2.y - o1.y) / 0.8;
      let dist2 = diffX * diffX + diffY * diffY;
      if (dist2 === 0) { diffX = 1; diffY = 0; dist2 = 1; }
      const minDist = o2.size + o1.size;
      if (minDist * minDist <= dist2) return;
      const dist = Math.sqrt(dist2);
      if (dist >= minDist) return;
      const k = (minDist - dist) / dist;
      const adjX = diffX * k;
      const adjY = diffY * k * 0.4; // point(1, VERTICAL_SCALAR*0.5)
      // adjustmentBias（1_158.ls collide）：皆 movable 0.5、僅 o1 movable 1、
      // 僅 o2 movable 0、皆 immobile 不推（走 touched，角色 handleCollision 為空）
      if (!o1.movable && !o2.movable) return;
      const bias = o1.movable && o2.movable ? 0.5 : o1.movable ? 1 : 0;
      o1.move(-adjX * bias, -adjY * bias);
      o2.move(adjX * (1 - bias), adjY * (1 - bias));
    };
    const playerBody: Body = {
      get x() { return 0; }, get y() { return 0; },
      size: CHAR_SIZE[this.player.profileIdOverride ?? this.player.charId] ?? 20,
      // isMovable（1_69.ls）：變身/變回（transform.busy）與勝利 action
      // setImmobile(1)；dead action（含外星人）setImmobile(0)（1_48.ls:10），
      // 死亡期間推擠敵我各退一半。
      movable: !this.transform.busy
        && this.player.actionState !== 'victory',
      move: () => undefined,
    };
    // playerBody 以 getter 綁定即時位置（推擠後下一對用新位置，照原版 pos 即時更新）
    // moveBy（1_70.ls）：推擠位移同樣經 collideWithGrid 夾回牆面
    const moveWithGrid = (
      obj: { x: number; y: number; setPosition: (x: number, y: number) => unknown },
      dx: number, dy: number, mask: number,
    ): void => {
      if (dx === 0 && dy === 0) return; // 原版 adjustment 零的一方不呼叫 moveBy（1_158.ls）
      if (this.levelData && this.navGrid) {
        const startPos: [number, number] = [obj.x, obj.y];
        const endPos: [number, number] = [obj.x + dx, obj.y + dy];
        collideWithGrid(
          this.navGrid, this.levelData.width * TILE_SIZE,
          this.levelData.height * TILE_SIZE, startPos, endPos, mask,
        );
        obj.setPosition(endPos[0], endPos[1]);
      } else {
        obj.setPosition(obj.x + dx, obj.y + dy);
      }
    };
    Object.defineProperties(playerBody, {
      x: { get: () => this.player.x },
      y: { get: () => this.player.y },
      move: {
        value: (dx: number, dy: number) => moveWithGrid(this.player, dx, dy, this.playerPassMask()),
      },
    });
    const bodyOf = (e: Enemy): Body => {
      const b: Body = {
        get x() { return e.x; }, get y() { return e.y; },
        size: e.charSize,
        movable: true, // 敵人各 action 皆 setImmobile(0)，Boss dead 亦然（1_135.ls:10）
        move: (dx, dy) => moveWithGrid(
        e, dx, dy, e.getData('kind') === 'flyingmechbot' ? PASSABLE_FLY : 0),
      };
      return b;
    };
    // isSolid（1_69/1_70.ls）：一般敵人 dead age1 setSolid(0)（aiDead 啟動幀）；
    // Boss dead 全程無 setSolid，70 幀死亡序列都推人、都吃子彈 payoff（1_135.ls）
    const isSolid = (e: Enemy) => !!e.isBoss || !e.aiDead;
    const enemies = [...this.enemies.getChildren()]
      .map((o) => o as Enemy)
      .filter((e) => e.active && !e.getData('pendingSpawn') && isSolid(e));
    // 投射物生成序清單（敵我混排，1_158.ls projectiles）；dead 者當幀仍判定
    type Shot = Phaser.Physics.Arcade.Image & {
      dmg: number; splat?: boolean; payoff?: [string, number]; burstKey?: string;
    };
    const projectiles = [...this.shots.getChildren(), ...this.enemyShots.getChildren()]
      .filter((o) => (((o as Phaser.GameObjects.Image).getData('spawnFrame') as number) ?? -Infinity) <= stepLogical) // 未生成步不判定（第133輪）
      .map((o) => o as Shot)
      .filter((s) => s.active)
      .sort((a, b) => ((a.getData('projSeq') as number) ?? 0)
        - ((b.getData('projSeq') as number) ?? 0));
    const touched = (
      sx: number, sy: number, sSize: number, tx: number, ty: number, tSize: number,
    ): boolean => {
      const dx = tx - sx;
      const dy = (ty - sy) / 0.8;
      const minDist = sSize + tSize;
      return dx * dx + dy * dy < minDist * minDist;
    };
    // triggerPayoff（1_333.ls:114-118）：burst+音效後 kill() 只標 alive=0，
    // 不中斷判定迴圈——同幀後續敵人/物件仍被同一發命中（原版行為）
    const payoffPlayerShot = (shot: Shot, groundY: number) => {
      if (shot.splat) this.diamondheadSplat(shot.x, groundY, shot.y, shot.flipX);
      if (shot.burstKey) {
        this.playCharEffect(shot.burstKey, shot.x, groundY, groundY - shot.y, shot.flipX ? -1 : 1);
      }
      if (shot.payoff) {
        audioMgr(this).playSound(shot.payoff[0], shot.payoff[1], PRI.LOW);
      }
      shot.setData('projAlive', false);
    };
    // 逐敵人交錯（1_158.ls:938-952）：推玩家 -> 被全部投射物判定 -> 推全部
    // 其他敵人，位置即時更新；onScreen 每對即時重查（子彈作 o2 不查）
    for (const e1 of enemies) {
      if (!onScreen(e1.x, e1.y)) continue;
      collide(bodyOf(e1), playerBody);
      for (const shot of projectiles) {
        if ((shot.getData('alignment') as number) < 0) continue; // 敵彈不打敵人
        const groundY = (shot.getData('groundY') as number) ?? shot.y;
        if (!touched(shot.x, groundY, 15, e1.x, e1.y, e1.charSize)) continue;
        payoffPlayerShot(shot, groundY);
        this.damageEnemy(e1, shot.dmg ?? 1, shot.x); // source=投射物本身（1_333.ls:120-127）
      }
      for (const e2 of enemies) {
        if (e1 !== e2 && onScreen(e2.x, e2.y)) collide(bodyOf(e1), bodyOf(e2));
      }
    }
    // objects 迴圈（1_158.ls:953-960）：逐物件依生成序交錯——先碰
    // player（拾取/標記 latch/Boss 門/終點，洞與可破壞物 touched 空
    // 實作），再被全部投射物碰（僅可破壞物有效，1_333.ls:130-137）
    type ObjEntry = {
      seq: number; x: number; y: number;
      kind: 'pickup' | 'marker' | 'door' | 'finish' | 'breakable';
      ref?: Phaser.GameObjects.GameObject; isOrb?: boolean; heroId?: string;
    };
    const objects: ObjEntry[] = [];
    for (const o of this.collectibles.getChildren()) {
      const b = o as Phaser.Physics.Arcade.Image;
      if (b.active) objects.push({
        seq: (b.getData('objSeq') as number) ?? 99999, kind: 'pickup', ref: b,
        x: (b.getData('baseX') as number) ?? b.x, y: (b.getData('baseY') as number) ?? b.y,
      });
    }
    for (const o of this.healOrbs.getChildren()) {
      const b = o as Phaser.Physics.Arcade.Image;
      if (b.active) objects.push({
        seq: (b.getData('objSeq') as number) ?? 99999, kind: 'pickup', ref: b, isOrb: true,
        x: (b.getData('baseX') as number) ?? b.x, y: (b.getData('baseY') as number) ?? b.y,
      });
    }
    for (const o of this.barrels.getChildren()) {
      const b = o as Breakable;
      if (b.active) objects.push({
        seq: (b.getData('objSeq') as number) ?? 99999, kind: 'breakable', ref: b,
        x: b.baseX ?? b.x, y: (b.baseY ?? b.y) - TILE_SIZE / 2,
      });
    }
    for (const meta of this.streamMeta.values()) {
      if (meta.code >= TILE.MISSION_01 && meta.code <= 11 && meta.heroId) {
        const t = this.terminals.get(meta.heroId);
        // 底座缺圖時 term 隱藏但功能須在（安全 fallback）：不要求 visible
        if (t?.active && !t.getData('pendingDestroy')) {
          objects.push({ seq: meta.seq, kind: 'marker', x: meta.x, y: meta.y, heroId: meta.heroId });
        }
      } else if (meta.code === TILE.MISSION_BOSS) {
        objects.push({ seq: meta.seq, kind: 'door', x: meta.x, y: meta.y });
      } else if (meta.code === TILE.MAP_FINISH) {
        objects.push({ seq: meta.seq, kind: 'finish', x: meta.x, y: meta.y });
      }
    }
    // 舊迷宮 fallback 終點（無原版 layout）：exitPos 靜態判定
    if (!this.levelData && this.mission && this.exitPos) {
      objects.push({ seq: 99998, kind: 'finish', x: this.exitPos[0], y: this.exitPos[1] });
    }
    objects.sort((a, b) => a.seq - b.seq);
    // pending DEAD 期間視同 busy 擋門/終點/標記：批次補步 step1 致命、
    // step2 站終點/Boss 門時原 playerBusy=false 會結算/換關清 pending
    // 逃過死亡；邏輯上下一幀死亡已啟動 busy 本應擋住。pending HIT
    // 維持原版同幀可觸發語意不擋（第147輪）
    const playerBusy = this.player.busy || this.transform.busy
      || this.pendingPlayerAction === 'dead'; // isBusy（1_69/1_88.ls）
    for (const o of objects) {
      if (!onScreen(o.x, o.y)) continue; // isOnScreen(o1.pos)（1_158.ls:954）
      if (o.kind === 'pickup') {
        const b = o.ref as Phaser.Physics.Arcade.Image;
        if (this.canPickupItem(b)) {
          this.pickupBlink(b);
          if (o.isOrb) {
            this.player.hp += Math.max(0, Math.min(10, this.player.maxHp - this.player.hp));
            this.score += 50; // class_PickupItem_Energy：awardPoints(50)+awardHealth(10)
            audioMgr(this).playSound('b10_health_pickup', (0.8) * 100, PRI.LOW);
          } else {
            this.badgesGot++;
            this.score += 5000; // class_PickupItem_SumoCard：awardPoints(5000)
            audioMgr(this).playSound('b10_item_pickup', (0.8) * 100, PRI.LOW);
          }
        }
      } else if (o.kind === 'marker' && o.heroId) {
        // handleCollision（1_113.ls:132-148）：not isBusy 才設 touched，
        // IDLE->ACTIVE；開窗在下一幀 markerUpdate（updateObjects）
        if (!this.mission && !this.inBossLevel && !this.encounterActive && !playerBusy
          && this.playerTouched(o.x, o.y, 60)) {
          const l = this.markerLatch.get(o.heroId)
            ?? { state: 'idle' as const, touched: false };
          l.touched = true;
          if (l.state === 'idle') l.state = 'active';
          this.markerLatch.set(o.heroId, l);
        }
      } else if (o.kind === 'door') {
        // class_BossDoor（1_133.ls）：touchedAt 初值 0、無首次豁免，
        // 冷卻 300f；開門只 setState，本幀碰撞跑完才 startBoss
        if (!this.mission && !this.inBossLevel && !this.encounterActive && !playerBusy
          && this.playerTouched(o.x, o.y, 40)
          && this.logicalFrame() - this.levelStartFrame - this.bossDoorMsgAt > 300) { // 讀寫同 logical（第127輪），否則冷卻早 1-2 幀觸發
          // 走動中閒置閘門不套用 resync：觸門前強制同步一次，免他分頁
          // 清檔後以 stale 全破複本繞過門檻（或他分頁全破誤報 bosslocked）。
          // 變身中不強制（型態與新 stage 不一致），改以 stale 擋門；
          // stage 翻轉已 loadMap 傳送回起點，本幀不開門、不吃冷卻。
          // storage 事件漏接的他分頁推進：resync 無旗標只查 epoch、
          // 推進不改 epoch 會回 null 誤報 bosslocked（第118輪）；
          // 觸門前以磁碟比對補設 progress 旗標再同步
          const transformedNow = (this.transform.transformed || this.player.form)
            && !this.transform.busy;
          if (!transformedNow && !this.transform.busy
            && hasUnincorporatedProgress(this.completed, this.score, this.stage)) {
            noteExternalProgress();
          }
          // 變身中同血統同 stage 推進先套用再判門（第125輪）；stale 或
          // stage 將翻轉則擋門且不吃 300f 冷卻、不播假 bosslocked，
          // 變回 resync 後立即觸門（原無條件寫冷卻+以 stale 複本判定）
          if (transformedNow && !this.tryTransformedResync()
            && (isStaleLineage()
              || hasUnincorporatedProgress(this.completed, this.score, this.stage))) {
            continue;
          }
          const flipped = !this.transform.transformed && !this.player.form
            && !this.transform.busy && this.applyLobbyResync();
          // stage 翻轉已 loadMap 銷毀舊串流物件並傳送回起點：本幀
          // objects 快照迴圈須中斷，免舊 marker/pickup 以新位置判定
          if (flipped) break;
          if (!flipped) {
          this.bossDoorMsgAt = this.logicalFrame() - this.levelStartFrame; // 負值（相位差）為 truthy、冷卻數學正確，勿 clamp 0
          if (!isStaleLineage()
            && this.stageAliens().every((a) => this.completed.has(a.id))) {
            this.pendingStartBoss = true;
          } else {
            this.showHudMessage('bosslocked', 45, false); // 唯一不帶 b10_miss_window 的 showMessage（1_133.ls）
          }
          }
        }
      } else if (o.kind === 'finish') {
        // class_MissionFinish（1_117.ls）+ checkMissionFinish（1_158.ls:1539）：
        // 集滿只 setState MISSION_COMPLETE，本幀敵彈仍可扣血；未滿
        // findmoresumocards 45f、冷卻 300f 且首次豁免
        if (this.mission && !playerBusy && this.playerTouched(o.x, o.y, 30)) {
          if (this.badgesGot >= this.badgesPerMission) {
            this.pendingCompleteMission = true;
          } else if (!this.findMoreMsgAt
            || this.logicalFrame() - this.levelStartFrame - this.findMoreMsgAt > 300) { // 同 bossDoor 讀寫同 logical
            this.findMoreMsgAt = this.logicalFrame() - this.levelStartFrame; // 負值勿 clamp（會重開首次豁免）
            this.showHudMessage('findmore', 45);
          }
        }
      } else if (o.kind === 'breakable') {
        const b = o.ref as Breakable;
        if (b.broken || b.getData('pendingSpawn') || b.getData('pendingDestroy')) continue;
        for (const shot of projectiles) {
          if ((shot.getData('alignment') as number) < 0) continue;
          const groundY = (shot.getData('groundY') as number) ?? shot.y;
          if (!touched(shot.x, groundY, 15, o.x, o.y, b.def?.size ?? 25)) continue;
          payoffPlayerShot(shot, groundY);
          this.damageBreakable(b, shot.dmg ?? 1);
          if (b.broken) break; // 已破後 handleCollision 不再觸發（1_333.ls）
        }
      }
    }
    // 最後投射物碰玩家（1_158.ls:961-965）：敵彈同幀在推擠/拾取後才扣血
    for (const shot of projectiles) {
      if ((shot.getData('alignment') as number) >= 0) continue;
      const groundY = (shot.getData('groundY') as number) ?? shot.y;
      if (!onScreen(shot.x, groundY)) continue;
      const pSize = CHAR_SIZE[this.player.profileIdOverride ?? this.player.charId] ?? 20;
      if (!touched(shot.x, groundY, 25, this.player.x, this.player.y, pSize)) continue;
      // triggerPayoff（1_370.ls）：pink_burst_1~5 + b10_taking_damage vol30
      this.playEffectFrames(
        [1, 2, 3, 4, 5].map((i) => `pink_burst_${i}`), shot.x, shot.y, shot.flipX, 1, groundY);
      audioMgr(this).playSound('b10_taking_damage', 30, PRI.LOW);

      shot.setData('projAlive', false); // kill()，當幀仍留在清單
      this.hurtPlayer(shot.dmg ?? 10, shot.x);
    }
    // endMission/startMission 只 setState（1_158.ls:1637-1645）：本幀
    // objects 殘餘與敵彈扣血跑完才進結算/轉場（VICTORY 下一幀 queue）
    if (this.pendingCompleteMission) {
      this.pendingCompleteMission = false;
      this.completeMission();
    }
    if (this.pendingStartBoss) {
      this.pendingStartBoss = false;
      this.startBoss();
    }
  }

  /**
   * class_MissionMarker.update（1_113.ls:94-122）：updateObjects 位置
   * （碰撞之前）處理上一幀 latch——ACTIVE 且 touched 開彈窗轉
   * INACTIVE、ACTIVE/INACTIVE 且 !touched 回 IDLE；幀尾 touched=0。
   * 多標記同幀後者覆寫前者（逐顆處理、最後一顆贏）。
   */
  private markerUpdate(): void {
    let openId: string | null = null;
    for (const [id, l] of this.markerLatch) {
      if (l.state === 'active' && l.touched) { openId = id; l.state = 'inactive'; }
      else if (l.state !== 'idle' && !l.touched) l.state = 'idle';
      l.touched = false;
    }
    // latch 只在碰撞當幀查 playerBusy，下一幀開窗前玩家可能已開輪盤/
    // 吃致命傷/進倒數：開窗再查一次，彈窗不可蓋在輪盤/死亡序列上
    // （gameFrame 凍結會停格死亡、ACCEPT 進任務 loadMap 滿血取消死亡）。
    // 不開時 latch 還原 idle（第120輪）：原轉 inactive 後碰撞只設
    // touched、inactive 不開窗，玩家站著不動永不重開，須離開再回來；
    // 還原 idle 後 busy 結束、仍站標記上者由碰撞重新 idle->active，
    // busy 期間被擊退離開者無 touched 不會在標記外誤開
    if (openId && !this.popupAlien && !this.mission && !this.inBossLevel
      && !this.player.busy && !this.transform.busy && !this.inputLocked()
      && !this.pendingPlayerAction && this.player.hp > 0) {
      // 外部清檔/他分頁推進後走動觸標記（閒置閘門不套 resync）：
      // 比照 Boss 門開窗前強制同步，否則重打舊複本已完成任務時
      // startMission saveGame 的 delta 只疊新增 id、baseline 推進後
      // 該完成紀錄永遠不在 delta 內，結算回大廳被 resync 吞掉。
      // 變身中不強制（型態與新 stage 不一致），stale 血統擋開窗、
      // latch 還原 idle，變回並 resync 後站著不動即可重開；
      // stage 翻轉已 loadMap 傳送回起點，本幀不開窗
      let blocked = false;
      if (this.transform.transformed || this.player.form) {
        // 同血統同 stage 推進先套用（第125輪），不開他分頁已完成英雄；
        // stale/stage 翻轉待套用擋開窗、latch 還原 idle 既有邏輯重開
        blocked = !this.tryTransformedResync()
          && (isStaleLineage()
            || hasUnincorporatedProgress(this.completed, this.score, this.stage));
      } else {
        if (hasUnincorporatedProgress(this.completed, this.score, this.stage)) {
          noteExternalProgress();
        }
        // resync 無旗標時 epoch 檢查有 1 秒 throttle，漏窗期 stale
        // 血統仍須擋（isStaleLineage 無 throttle；第122輪）
        blocked = this.applyLobbyResync() || isStaleLineage();
      }
      const a = blocked ? undefined
        : this.stageAliens().find((al) => al.id === openId);
      if (a) this.openMissionPopup(a);
      else { const l = this.markerLatch.get(openId); if (l) l.state = 'idle'; }
    } else if (openId) {
      const l = this.markerLatch.get(openId);
      if (l) l.state = 'idle';
    }
    // 大廳靠近終端機（250px 內）預載該英雄 popup 圖集，開窗時通常已就緒；
    // ensurePopupFlash 內部去重/失敗記憶，每幀呼叫無成本
    if (!this.mission && !this.inBossLevel && !this.popupAlien && this.player) {
      let bestId: string | null = null; let bestD = 250 * 250;
      for (const [id, t] of this.terminals) {
        if (!t.active) continue; // 底座缺圖隱藏時仍預載 popup 圖集
        const dx = t.x - this.player.x; const dy = t.y - this.player.y;
        const d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; bestId = id; }
      }
      // 遲滯：目前 wanted 仍在 250px 內就不切換（模式 A 終端機間距
      // 約 138px，來回走動跨中點會反覆移除/重載鄰居圖集）
      const cur = this.flashPopupWanted;
      const curT = cur ? this.terminals.get(cur) : undefined;
      if (cur && curT?.active) {
        const dx = curT.x - this.player.x; const dy = curT.y - this.player.y;
        if (dx * dx + dy * dy < 250 * 250) bestId = cur;
      }
      if (bestId && FLASH_POPUP[bestId]) this.ensurePopupFlash(bestId);
    }
  }

  /**
   * per-hero lazy load popup 圖集：只保留一位英雄的圖集在 texture cache
   * （其餘已載入且非載入中/非顯示中者移除，解碼峰值由十張降為一張）。
   * 載入完成時若該英雄彈窗已開且正顯示靜圖 fallback，立即換上動畫
   * （自第 1 幀播；原版 label 段 180f 停末幀，遲到重播不影響流程）。
   * 失敗記入 flashPopupFailed 冷卻 750 主幀（25 秒）後自動重試（暫時性
   * 斷線不整場靜圖；markerUpdate 每幀呼叫、開窗繞過冷卻即重試），
   * 冷卻期間靜圖 fallback 照常（安全 fallback）。
   */
  private ensurePopupFlash(id: string): void {
    this.flashPopupWanted = id;
    const key = `flash-popup-${id}`;
    for (const other of Object.keys(FLASH_POPUP)) {
      if (other === id || this.flashPopupLoading.has(other)) continue;
      // 彈窗英雄圖集不淘汰（含靜圖 fallback 顯示期與遲到換圖瞬間：
      // onPopupFlashReady 先接力載 wanted 再播，popupFlashShown 尚 false
      // 時淘汰會把剛到達的本位圖集移除、整窗停在靜圖）
      if (this.popupAlien?.id === other) continue;
      const k = `flash-popup-${other}`;
      if (this.textures.exists(k)) this.textures.remove(k);
    }
    if (this.textures.exists(key) || this.flashPopupLoading.has(id)) return;
    const failedAt = flashPopupFailedAt.get(id);
    if (failedAt !== undefined) {
      if (performance.now() - failedAt < 25000) return; // 冷卻中不 spam 重試
      flashPopupFailedAt.delete(id); // 冷卻屆滿：本次呼叫即重試
    }
    // 序列化：已有別位圖集載入中只記 wanted，完成/失敗後再載最新
    // wanted（預載 best-effort、開窗有靜圖 fallback）；不序列化時
    // 慢網路連續移動可同時 in-flight 2~3 張、解碼峰值 60~100MiB
    if (this.flashPopupLoading.size > 0) return;
    // 上一場離場時未完成的舊 XHR 仍在下載（shutdown 不 abort）：
    // 不重複 queue，掛 addtexture 等它入 cache 後走同一完成邏輯
    if (flashStillLoading(key, false, this)) {
      this.flashPopupLoading.add(id);
      const attempt = (this.flashPopupAttempt.get(id) ?? 0) + 1;
      this.flashPopupAttempt.set(id, attempt);
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        flashInFlight.delete(key);
        this.flashPopupLoading.delete(id);
        if (ok) this.onPopupFlashReady(id, key);
        else this.loadNextWantedPopupFlash(id);
      };
      this.flashPopupLateCleanup.get(id)?.(); // off 上一 attempt 殘留 once
      const onAddOld = (): void => {
        this.flashPopupLateCleanup.delete(id);
        // stall 逾時放行後遲到入 cache：仍走完成邏輯換圖/清失敗記憶
        if (settled) { flashInFlight.delete(key); this.onPopupFlashReady(id, key); return; }
        finish(true);
      };
      this.flashPopupLateCleanup.set(id,
        () => this.textures.off(`addtexture-${key}`, onAddOld));
      this.textures.once(`addtexture-${key}`, onAddOld);
      // 舊請求其實已在離場期間失敗（無通知）時 addtexture 永不觸發，
      // 同 stall 逾時放行，避免 loading 旗標卡死序列化。圖已入 cache
      // 但同批其他檔案掛住時亦走完成路徑，不可直接 return（旗標殘留
      // 會讓序列化永久卡死、後續英雄全場靜圖）
      this.afterMainFrames(750, () => {
        if (this.flashPopupAttempt.get(id) !== attempt) return; // 已有新 attempt：舊 watchdog 不誤判逾時
        if (!this.flashPopupLoading.has(id)) return;
        if (this.textures.exists(key)) { finish(true); return; }
        // 舊請求已逾 25 秒（離場期間失敗無通知）：不標失敗冷卻，
        // wanted 仍本位就改走新 queue 立即重試，否則接力 wanted
        finish(false);
        if (this.flashPopupWanted === id) this.ensurePopupFlash(id);
      }, true);
      return;
    }
    this.flashPopupLoading.add(id);
    const attempt = (this.flashPopupAttempt.get(id) ?? 0) + 1;
    this.flashPopupAttempt.set(id, attempt);
    const flashRec: { at: number; file?: Phaser.Loader.File } =
      { at: performance.now() };
    flashInFlight.set(key, flashRec);
    evictLoaderFile(this.load, 'spritesheet', key); // stall 掛住舊檔不擋重試
    this.load.spritesheet(key, `assets/flash/mission_popup_${id}.webp`,
      { frameWidth: 495, frameHeight: 220 });
    const myFile = queuedLoaderFile(this.load, 'spritesheet', key);
    flashRec.file = myFile; // flashStillLoading 判死用（第141輪）
    // 完成判定掛單檔 addtexture，不可用 loader complete：complete 是
    // 整批事件，同批 ben/win 或 stall 後接力的舊請求掛住時永不觸發，
    // 本張已入 cache 卻不清 loading、序列化永久卡死。addtexture 亦
    // 涵蓋離場完成（shutdown 清 loader listeners 但不 abort XHR），
    // flashInFlight 記錄不再殘留誤判 in-flight
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      this.load.off('loaderror', onErr);
      flashInFlight.delete(key);
      this.flashPopupLoading.delete(id);
      if (ok && this.textures.exists(key)) this.onPopupFlashReady(id, key);
      else this.loadNextWantedPopupFlash(id);
    };
    const onAdd = (): void => {
      this.flashPopupLateCleanup.delete(id);
      // stall 逾時放行後遲到入 cache：仍走完成邏輯換圖/清失敗記憶
      if (settled) { flashInFlight.delete(key); this.onPopupFlashReady(id, key); return; }
      finish(true);
    };
    const onErr = (file: Phaser.Loader.File): void => {
      if (file.key !== key) return;
      // File 身分判定（第122輪，補齊五處 ensure 之外漏網）：attempt
      // 擋舊 closure，擋不了跨場景舊 XHR 遲到 error 落在新 attempt
      // 的 onErr 上（attempt 相符）誤標冷卻、移除 addtexture once，
      // 新檔抵達無 onAdd 接應、該窗整窗停靜圖 fallback
      if (myFile && file !== myFile) return;
      // stall watchdog 放行後舊 XHR 遲到 error：舊 closure 不可刷新
      // 失敗冷卻（與 watchdog attempt 守衛一致，第113輪）
      if (this.flashPopupAttempt.get(id) !== attempt) {
        this.load.off('loaderror', onErr); // 自清防禦（watchdog finish 本已 off）
        return;
      }
      flashPopupFailedAt.set(id, performance.now());
      // 404 的 addtexture once 永不觸發，不移除則冷卻重試每次多留一個
      // （stall 逾時路徑不經此處，保留 once 等遲到入 cache）
      this.textures.off(`addtexture-${key}`, onAdd);
      console.warn(`[GameScene] Flash popup 圖集載入失敗，已略過並使用 fallback：${key}`);
      finish(false);
    };
    this.load.on('loaderror', onErr);
    this.flashPopupLateCleanup.get(id)?.(); // off 上一 attempt 殘留 once
    this.flashPopupLateCleanup.set(id,
      () => this.textures.off(`addtexture-${key}`, onAdd));
    this.textures.once(`addtexture-${key}`, onAdd);
    // stall watchdog：請求掛住（非 404）時 addtexture 永不觸發，
    // 該英雄整場靜圖且後續圖集序列化一併卡住；750 幀（25 秒）未到
    // 標記失敗放行序列化，遲到完成仍走 addtexture 換圖。圖已入
    // cache（同批檔案掛住拖住 complete 的舊路徑）走完成路徑
    this.afterMainFrames(750, () => {
      if (this.flashPopupAttempt.get(id) !== attempt) return; // 已有新 attempt：舊 watchdog 不誤判逾時/不刪新 loading
      if (!this.flashPopupLoading.has(id)) return;
      if (this.textures.exists(key)) { finish(true); return; }
      flashPopupFailedAt.set(id, performance.now());
      console.warn(`[GameScene] Flash popup 圖集載入逾時，已略過並使用 fallback：${key}`);
      finish(false);
    }, true);
    this.load.start(); // 載入中呼叫為 no-op，queue 會接續處理新檔
  }

  /** 序列化接力：本位完成/失敗後，wanted 已切換別位則接著載那位 */
  private loadNextWantedPopupFlash(doneId: string): void {
    const w = this.flashPopupWanted;
    if (w && w !== doneId && FLASH_POPUP[w]) this.ensurePopupFlash(w);
  }


  /** popup 圖集入 cache 後：非 wanted 者移除保峰值；彈窗已開且正
   * 顯示靜圖 fallback 者立即換上動畫（自第 1 幀播） */
  private onPopupFlashReady(id: string, key: string): void {
    flashPopupFailedAt.delete(id); // stall 後遲到完成不留失敗記憶
    // addtexture 可能在離場（Menu）期間觸發：欄位為上一場殘值，
    // 不在此移除/接力載入，回 Game 後 ensurePopupFlash 會處理
    if (!this.scene.isActive()) return;
    // 完成時已改預載/開啟別位英雄（wanted 已切換且彈窗非本位）：
    // 這張不再需要，移除保峰值
    if (this.flashPopupWanted !== id && this.popupAlien?.id !== id) {
      this.textures.remove(key);
      this.loadNextWantedPopupFlash(id);
      return;
    }
    this.loadNextWantedPopupFlash(id);
    if (this.popupAlien?.id !== id || !this.popupInfoReady
      || this.popupClosing || this.popupFlashShown) return;
    const fb = this.popupFlashFallback;
    if (!fb?.active) return;
    const [ax, ay] = this.ui(300, 136);
    const flash = playFlashAnim(this, ax, ay, key, FLASH_POPUP[id],
      { depth: 10501, scrollFactor0: true, loop: true, loopFrom: POPUP_LOOP_FROM[id], anchorNextFrame: true, origin: [247 / 495, 110 / 220],
        driver: this.mainFrameDriver() });
    if (!flash) return;
    this.popupFlashShown = true;
    this.popupObjs.push(flash);
    this.popupObjs = this.popupObjs.filter((o) => o !== fb);
    fb.destroy();
    this.popupFlashFallback = null;
  }

  /**
   * class_Character.paint（1_69.ls）：依 getGroundType 切換呈現——
   * #AIR：depthSort=1、blend100、影子隱藏；#PHASE：depthSort=0、blend30、
   * locZ=SPRITE_LOCZ_SCREEN_FLASH-1（本專案 SCREEN_FLASH 層約 9000，取 8999，
   * 在牆面 tile 之上、HUD 之下）、影子顯示；otherwise（含 #WALL）：
   * depthSort=1、blend100、影子顯示。原版僅地面類型改變時套用；本專案
   * alpha/depth 每幀可能被序列/Y-Sort 覆寫，故每幀套用等效結果。
   */
  private paintGroundType(): void {
    const gt = this.player.groundType;
    if (gt === 'PHASE') {
      this.player.setAlpha(0.3);
      if (!this.player.depthLocked) this.player.setDepth(8999);
    } else {
      this.player.setAlpha(1);
    }
    this.playerShadow?.setVisible(gt !== 'AIR');
    // class_Character.paint 對所有角色：敵人進 PHASE 格 blend30 + locZ
    // SCREEN_FLASH-1（8999）、AIR 影子隱藏（影子迴圈已處理）；Boss 死亡
    // 淡出 alpha 不覆寫
    if (this.navGrid) {
      this.enemies.getChildren().forEach((obj) => {
        const e = obj as Enemy;
        if (!e.active || e.aiDead) return;
        if (getGroundType(this.navGrid!, e.x, e.y) === 'PHASE') {
          e.setAlpha(0.3).setDepth(8999);
        } else if (e.alpha === 0.3) {
          e.setAlpha(1);
        }
      });
    }
  }

  /**
   * posZ 浮動（各 Ready/Run action update，stop 時 setPosZ(0)）：
   * ghostfreak ready/run（1_170/1_171.ls）、stinkfly run（1_187.ls）與
   * 飛行 ready（1_186.ls，地面非 #normal 才浮）：
   * z = 3 + 3*sin(PI * gameFrame / 15)；flyingmechbot ready/run
   * （1_239/1_240.ls）分母改 10。視覺 loc = pos - posZ（1_62.ls），
   * 以 origin 偏移呈現（PRE_UPDATE 還原，不影響物理/碰撞/影子）。
   */
  private applyPosZ(): void {
    if (!this.player) return;
    const lift = (o: Phaser.GameObjects.Image, z: number) => {
      if (z > 0 && o.displayHeight > 0) {
        const reg = FRAME_REG[o.texture.key];
        const baseY = reg ? reg[1] : 1;
        o.setOrigin(o.originX, baseY + z / o.displayHeight);
      }
    };
    const id = this.player.charId;
    const act = this.player.actionState;
    if (!this.transform?.transforming && (act === 'idle' || act === 'run')
      && (id === 'ghostfreak' || id === 'stinkfly')
      && !(id === 'stinkfly' && act === 'idle' && !this.player.stinkflyFlyingIdle)) {
      lift(this.player, 3 + 3 * Math.sin(Math.PI * (this.gameFrame / 15)));
    }
    this.enemies?.getChildren().forEach((obj) => {
      const e = obj as Enemy;
      if (e.getData('kind') === 'flyingmechbot' && !e.aiDead
        && (e.animAction === 'ready' || e.animAction === 'run')) {
        lift(e, 3 + 3 * Math.sin(Math.PI * (this.gameFrame / 10)));
      }
    });
  }

  private updateYSort(): void {
    this.player.ySort();
    const sortGroup = (group: Phaser.Physics.Arcade.Group | Phaser.Physics.Arcade.StaticGroup) => {
      group.getChildren().forEach((obj) => {
        const o = obj as Phaser.GameObjects.Image;
        if (o.active) o.setDepth(o.y);
      });
    };
    sortGroup(this.enemies);
    // PickupItem pos=basePos 不變、浮動只改 posZ，zSort 依地面 baseY（1_256/1_158.ls）
    const sortPickup = (group: Phaser.Physics.Arcade.Group) => {
      group.getChildren().forEach((obj) => {
        const o = obj as Phaser.Physics.Arcade.Image;
        if (o.active) o.setDepth((o.getData('baseY') as number | undefined) ?? o.y);
      });
    };
    sortPickup(this.collectibles);
    sortPickup(this.healOrbs);
    sortGroup(this.barrels);
    sortGroup(this.obstacleGroup);
    this.npcs.forEach((npc) => npc.setDepth(npc.y));
  }

  /**
   * class_View.update（1_104.ls）：VIEW_SCROLL_EDGE_BUFFER 上下200/左右300，
   * 600x400 下 VIEW_SCROLL_RECT 收斂為中心點，targetViewCenter = focus（玩家位置）；
   * 每幀（tempo 30）viewCenter += (target - viewCenter) / 4，|d| < 1 歸零；
   * viewCenter 夾在 viewCenterBounds（場景內縮半個畫面）內。snap 時直接到位。
   */
  private updateView(delta: number): void {
    if (!this.viewCenter) return;
    this.viewClock = this.capAcc(this.viewClock + delta);
    const stepMs = 1000 / 30;
    let moved = false;
    const b = this.cameras.main.getBounds();
    while (this.viewClock >= stepMs) {
      this.viewClock -= stepMs;
      let dx = (this.player.x - this.viewCenter[0]) / 4;
      let dy = (this.player.y - this.viewCenter[1]) / 4;
      if (Math.abs(dx) < 1) dx = 0;
      if (Math.abs(dy) < 1) dy = 0;
      this.viewCenter[0] += dx;
      this.viewCenter[1] += dy;
      // class_View.update（1_104.ls）：每幀平滑後立即夾 viewCenterBounds，
      // 下一幀的 d 以夾過的值計算（多幀補步時與只夾最後一次不同）。
      this.viewCenter[0] = Phaser.Math.Clamp(
        this.viewCenter[0], Math.min(300, b.width / 2), Math.max(b.width - 300, b.width / 2));
      this.viewCenter[1] = Phaser.Math.Clamp(
        this.viewCenter[1], Math.min(200, b.height / 2), Math.max(b.height - 200, b.height / 2));
      moved = true;
    }
    if (!moved) return;
    this.cameras.main.centerOn(this.viewCenter[0], this.viewCenter[1]);
  }

  /** snapView（1_104.ls）：進關時 viewCenter 直接到位，不平滑滑入 */
  private snapView(x: number, y: number): void {
    const b = this.cameras.main.getBounds();
    this.viewCenter = [
      Phaser.Math.Clamp(x, Math.min(300, b.width / 2), Math.max(b.width - 300, b.width / 2)),
      Phaser.Math.Clamp(y, Math.min(200, b.height / 2), Math.max(b.height - 200, b.height / 2)),
    ];
    // viewClock 不歸零：snap 只到位位置，下一步仍在全域幀邊界（1_104.ls）
    this.cameras.main.centerOn(this.viewCenter[0], this.viewCenter[1]);
  }

  /** 套用外部清檔/他分頁推進 resync（大廳閒置與 Boss 門觸碰共用）；
   * 回傳 stage 是否翻轉（翻轉時已 loadMap 傳送回起點）。無 pending 回 false。 */
  /** 變身中同血統推進套用（第125輪）：peek 同 stage 時 resync 不
   * loadMap、只就地刷新 completed/score/複合視覺，對型態/能量/影格
   * 無副作用，可在 Boss 門/標記觸碰前強制同步；stale 血統或 stage
   * 將翻轉回 false（呼叫端擋門/擋開窗且不吃冷卻，等變回閒置 resync） */
  private tryTransformedResync(): boolean {
    if (isStaleLineage()) return false;
    if (peekDiskStage(this.stage) !== this.stage) return false;
    if (hasUnincorporatedProgress(this.completed, this.score, this.stage)) {
      noteExternalProgress();
    }
    this.applyLobbyResync(); // 同 stage 保證不翻轉、不 loadMap
    return true;
  }
  private applyLobbyResync(): boolean {
    const sess = resyncAfterExternalClear(this.completed, this.score, this.stage);
    if (!sess) return false;
    this.bossDoorMsgAt = 0; // 外部進度已套用：變身中 stale 擋門吃的 300f 冷卻一併解除
    const prevStage = this.stage;
    this.completed = new Set(sess.completed);
    this.score = sess.points;
    this.displayScore = sess.points;
    this.scoreTarget = sess.points;
    this.scoreStart = sess.points;
    this.scoreTicks = 0;
    this.stage = sess.stage;
    // stage 翻轉（外部清檔/他分頁推進）：終端機與串流標記須依新 stage
    // 重建，否則 stage2 名單落地後 markerUpdate 查不到 openId/開舊英雄；
    // 同 stage 一般 resync 不重建、不重置玩家位置
    if (sess.stage !== prevStage) { this.buildTerminals(); this.loadMap('lobby'); return true; }
    this.refreshLobbyCompositeVisuals();
    return false;
  }

  update(time: number, delta: number): void {
    { const pk=(code:string,key:string,down:boolean)=>{const e=new KeyboardEvent(down?'keydown':'keyup',{code,key,bubbles:true});const kc:Record<string,number>={KeyX:88,Space:32,Escape:27};Object.defineProperty(e,'keyCode',{value:kc[code]});Object.defineProperty(e,'which',{value:kc[code]});window.dispatchEvent(e);};
      const gp=navigator.getGamepads?.()[0] ?? Array.from(navigator.getGamepads?.()??[]).find(Boolean);
      if(gp){ const dz=0.35, ax=gp.axes[0]??0, ay=gp.axes[1]??0;
        this.padVX=ax>dz?1:ax<-dz?-1:0; this.padVY=ay>dz?1:ay<-dz?-1:0;
        const x=!!gp.buttons[2]?.pressed, rt=(gp.buttons[7]?.value??0)>0.3;
        if(x&&!this.padPrevX) pk('KeyX','x',true);
        if(!x&&this.padPrevX) pk('KeyX','x',false);
        if(rt&&!this.padPrevRT&&(this.screenWait||this.popupAlien)) pk('Space',' ',true);
        const a=!!gp.buttons[0]?.pressed, b=!!gp.buttons[1]?.pressed;
        if(a&&!this.padPrevA) pk('Space',' ',true);
        if(!a&&this.padPrevA) pk('Space',' ',false);
        if(b&&!this.padPrevB) pk('Escape','Escape',true);
        this.padPrevA=a; this.padPrevB=b;
        this.padPrevX=x; this.padPrevRT=rt; this.padAttack=rt;
      } else { this.padVX=0; this.padVY=0; this.padAttack=false; } }
    updateMinimap(this.player.x, this.player.y); // 小地圖紅點即時跟隨玩家
    this.stepLag = 0; this.fxDrainLag = 0; // 防呆：fxAfter 中央減 lag 的不變量（第125/134輪）
    // 多分頁外部清檔/他分頁推進即時同步：僅大廳閒置時套用（任務/Boss/結算/彈窗/
    // 載入期間不碰複本，pending 保留、回大廳自動生效；期間 saveGame
    // 已由 SaveManager delta 模式保護）。同 stage 不 buildTerminals/loadMap，
    // 改 refreshLobbyCompositeVisuals 就地刷新 check/Boss 門/終端機 tint；
    // 左上完成數與分數數字每幀自動跟隨。
    if (this.currentMap.kind === 'lobby' && !this.mission && !this.inBossLevel
      && !this.settlingMission && !this.popupAlien && !this.screenWait
      && !this.worldFrozen && !this.changeLevelPhase
      && !this.transform.busy && !this.transform.transformed && !this.player.form
      && !this.player.busy && !this.pendingPlayerAction && !this.inputLocked()
      && !this.attackQueued && !this.keys.SPACE.isDown && this.skillCd <= 0
      && !this.keys.LEFT.isDown && !this.keys.A.isDown
      && !this.keys.RIGHT.isDown && !this.keys.D.isDown
      && !this.keys.UP.isDown && !this.keys.W.isDown
      && !this.keys.DOWN.isDown && !this.keys.S.isDown
      && !this.transform.nameOverlayActive) { // 走動中 stage 翻轉 resync 會 loadMap 把玩家傳送回起點：等停下再套用，pending 保留 // 輪盤/SELECT/變身中 stage 翻轉會使 selected 改指他人、已變身型態與新 stage 不一致；攻擊/死亡序列/INTRO 倒數/TIME_UP/DEACTIVATE 中翻 stage 會 loadMap 重置位置但序列與 countdown 回呼未取消（死亡序列在起點續播、ready/go 與鎖定重疊）；pending 保留、閒置後自動 resync
      this.applyLobbyResync();
    }
    // 載入/WIN 畫面停留期間 Flash 圖集重試：入口 ensure 若正值失敗
    // 冷卻或載入掛死逾 25 秒，原無 recheck、整段停留維持靜圖
    // fallback；ensure 自帶 exists/in-flight/冷卻守衛，每幀呼叫不
    // spam，遲到圖由既有 lateScreen 換上（第147輪）
    if (this.screenWait) {
      if (this.screenIsWin) this.ensureWinFlash();
      else this.ensureBenLoadingFlash();
    }
    // popup 判定在原版 update 入口（1_158.ls:303）：本 render 內開窗
    // （markerUpdate）不回頭閘掉 HUD/能量；入口旗標供 transform 兩域用
    const popupAtEntry = !!this.popupAlien;
    const screenWaitAtEntry = !!this.screenWait;
    const inputLockedAtEntry = this.inputLocked();
    // despawn 延遲執行：下一個 !popup update 開頭統一 kill（1_158.ls:303-310）
    if (!this.popupAlien && this.pendingDestroy.size) {
      const keys = [...this.pendingDestroy];
      this.pendingDestroy.clear();
      keys.forEach((k) => this.despawnStreamItem(k));
    }
    // getGroundType（1_92.ls）：先更新，玩家 idle/death 選序列與變回檢查要用
    this.player.groundType = this.navGrid
      ? getGroundType(this.navGrid, this.player.x, this.player.y) : 'normal';
    // skillCd 與 player 影格改以 gameFrame 步數扣減（見下方 playerSteps），
    // 與 fxAfter 判定同相位，不用牆鐘 ms
    // gameFrame（tempo 30fps）：AI 決策以幀推進
    this.frameClock = this.capAcc(this.frameClock + delta);
    // popup 分支只跑 popup.update、gameFrame 不遞增（1_158.ls:303-311）；
    // CHANGE_LEVEL/載入畫面 Game 已銷毀同理。audioMgr 為 actorList
    // stepFrame（1_111.ls），全程照跑
    // gameFrame：popup 停、CHANGE_LEVEL 照走、載入/WIN 停（Game 銷毀，
    // 1_158.ls:302-311,425-441）；worldFrozen 混同後兩者須以 changeLevelPhase 分
    let gameSteps = 0;
    let mainSteps = 0; // main 域步數（綠光 filmLoop 整數步，TransformSystem）
    // 子系統逐歩凍結計數（第132輪，feedClock 用）：world=fx/ai/proj
    // 共用凍結集（wheel/popup/worldFrozen/screenWait）、move 另含
    // inputLock、score 為 HUD 域（CHANGE_LEVEL 照跑）
    let worldFrozenSteps = 0;
    let moveFrozenSteps = 0;
    let scoreFrozenSteps = 0;
    // player action 步數：與 updateState 呼叫條件同凍結（popup/CHANGE_LEVEL/
    // 載入畫面不推進；CHANGE_LEVEL 期間 gameFrame 照跑但 player 不計）
    let playerSteps = 0;
    // 彈窗期間每 render 最多 1 主步（第143輪）：批次補步（delta
    // 67-100ms cap3）中間步的 frame 永不上畫面，四手霸王句尾
    // equals 只在 seq 最後 2 幀、跨 loop 邊界批次會整段跳過
    // 從未畫出（第142輪開窗取樣異常成因）。彈窗期 gameFrame
    // 本就凍結，main 域全體一致慢放不跳繪製；關窗回呼在 drain
    // 內使 popupAlien 變 null 後同批後續步恢復正常補步
    // 第145輪擴及 screenWait/worldFrozen：載入/WIN/CHANGE_LEVEL 的
    // ben_loading/win_screen/allFade 同為 1 幀/格短幀視覺，批次補步
    // 中間幀同樣整段跳過從未畫出；逐步重算，狀態翻轉自動接續
    while (this.frameClock >= 1000 / 30
      && !((this.popupAlien || this.screenWait || this.worldFrozen)
        && mainSteps >= 1)) {
      this.frameClock -= 1000 / 30;
      // 逐步重算凍結：排空回呼改旗標（關 popup 進 CHANGE_LEVEL、
      // CHANGE_LEVEL 15f 開載入畫面）須影響同批後續步
      const frameFrozen = !!this.popupAlien || !!this.screenWait
        || (this.worldFrozen && !this.changeLevelPhase);
      if (!frameFrozen) { this.gameFrame++; gameSteps++; }
      if (!this.popupAlien && !this.worldFrozen && !this.screenWait) playerSteps++;
      if (this.transform.wheelHeld || this.popupAlien || this.worldFrozen
        || this.screenWait) worldFrozenSteps++;
      if (this.popupAlien || this.worldFrozen || this.screenWait
        || this.inputLocked()) moveFrozenSteps++;
      if (this.popupAlien || this.screenWait
        || (this.worldFrozen && !this.changeLevelPhase)) scoreFrozenSteps++;
      this.mainFrame++; mainSteps++;
      // main 域視覺 ticker 先於事件排空（固定序：delayFrames 註冊的
      // ticker 下一 main 幀才首步，不與同 tick 事件搶序）
      [...this.mainTickers].forEach((cb) => cb());
      audioMgr(this).stepFrame();
      // 橫幅音效遲到補播：cache 到達且橫幅未播完才補，過期清除
      if (this.pendingBannerSfx) {
        if (this.gameFrame > this.pendingBannerSfx.expireFrame) {
          this.pendingBannerSfx = null;
        } else if (this.cache.audio.exists(this.pendingBannerSfx.key)) {
          audioMgr(this).playSound(this.pendingBannerSfx.key,
            this.pendingBannerSfx.vol, PRI.LOW);
          this.pendingBannerSfx = null;
        } else this.ensureBgmTrack(this.pendingBannerSfx.key); // 冷卻屆滿後 expire 前重試（第134輪）
      }
      // 一次性長音效遲到補播（第132輪）：cache 到達且未過期才補
      if (this.pendingSfx.length) {
        this.pendingSfx = this.pendingSfx.filter((e) => {
          if (this.mainFrame > e.expireMain) return false;
          if (!this.cache.audio.exists(e.key)) { this.ensureBgmTrack(e.key); return true; } // 冷卻/inFlight 邊界屆滿重試（第136輪）
          audioMgr(this).playSound(e.key, e.vol, e.pri);
          return false;
        });
      }
      if (this.pendingCountertickExpire) { // 密技 countertick 遲到補播（第136輪）
        if (this.mainFrame > this.pendingCountertickExpire) this.pendingCountertickExpire = 0;
        else if (this.cache.audio.exists('b10_countertick')) {
          this.pendingCountertickExpire = 0;
          audioMgr(this).playSound('b10_countertick', (0.9) * 100, PRI.LOW);
        } else this.ensureBgmTrack('b10_countertick');
      }
      // BGM 音檔遲到補播：pending 且 cache 已有該曲才播（toggle 關閉已清 pending，不違反關音樂）
      if (this.bgmPending && this.bgmKey) {
        if (this.cache.audio.exists(this.bgmKey)) {
          this.bgmPending = false;
          this.playBgm(this.bgmKey, true);
        } else this.ensureBgmTrack(this.bgmKey); // 失敗冷卻/stall 逾時後自動重試，不整場無 BGM
      }
      if (this.introMusicPending) {
        if (this.cache.audio.exists('music_intro')) {
          // 先播後清：8 聲道全 UNINTERRUPTIBLE 時 playSound 回 0，
          // 先清 pending 會永久遺失補播（第112輪）
          if (audioMgr(this).isPlaying('music_intro')
            || audioMgr(this).playSound('music_intro', 30, PRI.UNINTERRUPTIBLE, true)) {
            this.introMusicPending = false;
          }
        } else this.ensureBgmTrack('music_intro'); // 冷卻/stall 後自動重試
      }
      // 模式 A 地圖圖失敗/掛住/離場清 queue 後本關內重試（in-flight 與
      // 失敗冷卻守衛防 spam；原版關卡 levelData 非空不觸發）
      if (!this.levelData && this.mapBg && !this.mapBg.visible
        && !this.textures.exists(`map-${this.currentMap.id}`)) {
        this.ensureModeAMap(this.currentMap.id);
      }
      // 事件在 update 前段觸發，早於同 update 輸入/AI/碰撞消費
      // （countdown lockInput 同幀接續上鎖，不留可輸入空檔）
      this.drainFrameQueue(!frameFrozen);
    }
    // 彈窗/載入/WIN/CHANGE_LEVEL 慢放丟棄多餘整步、保留餘數相位
    // （第143/145輪，見上；防次 render 追趕 defeats cap）
    if (this.popupAlien || this.screenWait || this.worldFrozen) {
      this.frameClock %= 1000 / 30;
    }
    // skillCd 以 player 步數扣減（wheelHeld 期間 player 影格凍結，同步不扣）；
    // 在 useSkill 輪詢前扣，總長=攻擊幀數+1（原版連發間隔，1_89/1_158.ls）
    if (!this.transform.wheelHeld) {
      this.skillCd -= playerSteps * (1000 / 30);
      // 浮點 epsilon 歸零：totalF*F 逐幀扣 F，10/11/12/17 幀殘留正
      // epsilon 會多擋一幀（連發間隔變 durF+2）；合法最小正值為 F=33.3ms
      if (this.skillCd < 1) this.skillCd = 0;
    }
    this.updateFxQueue(delta, worldFrozenSteps, mainSteps); // effects/objects/action age 排程凍結守衛（fx 切幀同條件）
    // transform 拆兩域：玩家域（抖動/變身序列）在移動後、updateState 前；
    // HUD 域（錶盤/綠光/能量）在 collisions 後（見下方），照原版順序

    this.aiTargetX = this.player.x; this.aiTargetY = this.player.y;
    // 攻擊鍵輪詢（class_KeyController.updateKeys 1_76.ls + class_PlayerKeyController
    // 1_89.ls）：KEYSTATE_ATTACK 由 keyPressed 每幀重設、canAttack 恆 1（1_69.ls），
    // 故按住 Space 在 busy 結束後自動再攻擊（連發節奏=攻擊 action 長度），
    // busy 中按住不放開亦會在結束時觸發；放開（keyUp clearState）則不緩衝。
    // 攻擊優先於移動：useSkill 成功後 player.busy，下方移動區塊自動跳過。
    if ((this.keys.SPACE.isDown || this.padAttack || this.attackQueued) && !this.screenWait && !this.popupAlien) this.useSkill();
    this.attackQueued = false;

    if (!this.transform.busy && !this.player.busy && !this.popupAlien && !this.inputLocked()) {
      // 原版每幀（30fps）算 delta 後 moveBy 即時夾牆（1_89/1_70.ls）；
      // 輸入取樣粒度回到原版，不隨 render 刷新率變
      this.playerClock = this.feedClock(this.playerClock, delta, moveFrozenSteps, mainSteps);
      let stepped = false;
      while (this.playerClock >= 1000 / 30) {
        this.playerClock -= 1000 / 30;
        stepped = true;
        const vx = this.padVX ||
          (this.keys.RIGHT.isDown || this.keys.D.isDown ? 1 : 0) -
          (this.keys.LEFT.isDown || this.keys.A.isDown ? 1 : 0);
        const vy = this.padVY ||
          (this.keys.DOWN.isDown || this.keys.S.isDown ? 1 : 0) -
          (this.keys.UP.isDown || this.keys.W.isDown ? 1 : 0);
        if (vx || vy) {
          const [mdx, mdy] = this.player.move(vx, vy, delta);
          this.moveByChar(this.player, mdx, mdy, this.playerPassMask());
        } else this.player.stopMoving();
      }
      if (!stepped && !(this.keys.RIGHT.isDown || this.keys.D.isDown
        || this.keys.LEFT.isDown || this.keys.A.isDown
        || this.keys.DOWN.isDown || this.keys.S.isDown
        || this.keys.UP.isDown || this.keys.W.isDown)) {
        this.player.stopMoving();
      }
    } else {
      this.playerClock = this.feedDiscard(this.playerClock, delta); // 恆餵丟步保相位
      if (this.player.actionState !== 'attack' && this.player.actionState !== 'death') {
        // 攻擊/死亡序列中不每幀硬停，避免干擾序列收尾；
        // popup/CHANGE_LEVEL/載入畫面凍結當前幀（1_158.ls），不切 idle
        this.player.stopMoving(!!this.popupAlien || this.worldFrozen || !!this.screenWait);
      }
    }
    // 原版地圖：tile 池跟隨攝影機（牆面碰撞已在 moveBy 當下夾，1_70/1_92.ls）
    if (this.levelData) {
      this.refreshTiles();
      // Boss 門/終點 touched 在 updateCollisions objects 迴圈（1_158.ls:953-960）
    }
    // transform 玩家域（原版 updatePlayer 位置）：finishTransform 同幀
    // 恢復脆弱性、序列影格在 updateState 前套用
    if (!popupAtEntry) this.transform.updatePlayerDomain(playerSteps);
    // popup/CHANGE_LEVEL/載入畫面：player action 不 update（1_158.ls）；
    // pending HIT/DEAD 在此消費（transformKey 時 player 照跑，1_158.ls）
    if (!this.popupAlien && !this.worldFrozen && !this.screenWait) {
      this.consumePlayerPending();
      this.player.updateState(playerSteps);
    }

    // 敵人 AI（class_AIController 1_64.ls + class_Pathfinder 1_86.ls）：
    // 狀態機 idle/waiting/approaching/avoiding，決策延遲以幀計；
    // 狀態機鎖定期間（INTRO/COUNTDOWN/結算）原版不跑 updateAI，敵人靜止。
    // AI 凍結條件：INTRO/COUNTDOWN/結算（inputLocked）、transformKey、
    // popup、CHANGE_LEVEL/載入。玩家致命傷後 dead action 45f 仍為
    // GAMESTATE_PLAY，updateAI 照跑（1_158.ls:442-469；age45 才
    // playerDead 切 PLAYER_DEAD 停 AI，續作同圖重生不建模 120f）。
    // updateEnemies（動畫）僅 transformKey/popup/CHANGE_LEVEL 凍結。
    const aiFrozen = this.inputLocked() || this.transform.wheelHeld
      || !!this.popupAlien || this.worldFrozen || !!this.screenWait;
    const animFrozen = this.transform.wheelHeld || !!this.popupAlien
      || this.worldFrozen || !!this.screenWait;
    if (aiFrozen) {
      this.enemies.getChildren().forEach((obj) => {
        (obj as Enemy).setVelocity(0, 0);
      });
      if (!animFrozen) {
        this.aiClock = this.feedClock(this.aiClock, delta, worldFrozenSteps, mainSteps);
        let animSteps = 0;
        while (this.aiClock >= 1000 / 30) { this.aiClock -= 1000 / 30; animSteps++; }
        for (let step = 0; step < animSteps; step++) {
          this.stepLag = animSteps - 1 - step;
          [...this.enemies.getChildren()].forEach((obj) => {
            const e = obj as Enemy;
            if (e.active && e.isBoss && !e.aiDead) this.bossActionOnlyStep(e);
            else if (e.active && !e.isBoss) {
              if (e.getData('pendingSpawn')) { e.setData('pendingSpawn', false); e.setVisible(true); }
              this.consumeEnemyPending(e); // AI 凍結期角色 update 照跑（1_158.ls）
              this.updateEnemyAnim(e);
            }
            // Boss 見 bossActionOnlyStep（action-only 步進，1_64/1_158.ls）
          });
        }
      }
      else this.aiClock = this.feedDiscard(this.aiClock, delta); // 恆餵丟步保相位
    } else {
      // 牆面碰撞已在各 moveBy 當下夾（1_70/1_92.ls），無事後夾牆
      // AI 以 30fps 幀推進（與原版 tempo 一致，累積器避免 60fps 下加倍）
      this.aiClock = this.feedClock(this.aiClock, delta, worldFrozenSteps, mainSteps);
      let aiSteps = 0;
      while (this.aiClock >= 1000 / 30) { this.aiClock -= 1000 / 30; aiSteps++; }
      // aiFrozen 逐歩化（第131輪，同第130輪 collideRun）：inputLock
      // 批次中段到期時，鎖定期內的步只跑 pending/動畫（原版凍結語意）、
      // 不跑 AI，避免整批以批次末判定早啟動 1-2 步。步邏輯幀為
      // gameFrame-aiSteps+1..gameFrame，鎖定條件 logical<inputLockFrame；
      // gameSteps!==aiSteps 異例不套公式、維持現行行為
      const frozenSteps = gameSteps === aiSteps
        ? Phaser.Math.Clamp(this.inputLockFrame - (this.gameFrame - aiSteps + 1), 0, aiSteps)
        : 0;
      if (frozenSteps > 0) {
        this.enemies.getChildren().forEach((obj) => {
          (obj as Enemy).setVelocity(0, 0);
        });
        for (let step = 0; step < frozenSteps; step++) {
          this.stepLag = aiSteps - 1 - step; // 總步數算 lag，backdate 不足防雙減
          [...this.enemies.getChildren()].forEach((obj) => {
            const e = obj as Enemy;
            if (e.active && e.isBoss && !e.aiDead) this.bossActionOnlyStep(e);
            else if (e.active && !e.isBoss) {
              if (e.getData('pendingSpawn')) { e.setData('pendingSpawn', false); e.setVisible(true); }
              this.consumeEnemyPending(e);
              this.updateEnemyAnim(e);
            }
          });
        }
      }
      [...this.enemies.getChildren()].forEach((obj) => {
        const e = obj as Enemy;
        if (e.active && e.isBoss && !e.aiDead) this.updateBoss(e, aiSteps - frozenSteps);
      });
      for (let step = frozenSteps; step < aiSteps; step++) {
        this.stepLag = aiSteps - 1 - step;
        [...this.enemies.getChildren()].forEach((obj) => {
          const e = obj as Enemy;
          if (!e.active || e.isBoss) return;
          if (e.getData('pendingSpawn')) { e.setData('pendingSpawn', false); e.setVisible(true); }
          if (!e.aiDead) this.updateEnemyAI(e);
          this.consumeEnemyPending(e);
          this.updateEnemyAnim(e); // 死亡序列亦逐幀（minion 30f / bots 15f）
        });
      }
    }

    this.stepLag = 0; // AI 後歸零，碰撞步另設（下）；fxQueue drain 期間恆 0
    // 投射物+碰撞單一步進逐幀交錯（1_158.ls:465-468 updateProjectiles
    // 後 updateCollisions）：popup/載入畫面/transformKey 全凍結；
    // INTRO/COUNTDOWN（inputLocked）投射物只移動、collisions 不跑；
    // PLAY/PLAYER_DEAD/MISSION_COMPLETE/WIN_GAME 兩者照跑
    if (this.transform.wheelHeld || this.popupAlien || this.screenWait || this.worldFrozen) {
      this.projClock = this.feedDiscard(this.projClock, delta); // 恆餵丟步保相位
    } else {
      this.projClock = this.feedClock(this.projClock, delta, worldFrozenSteps, mainSteps);
      // 先算本批步數供 stepLag（第125輪）：碰撞步同步排程（pickupBlink/
      // burst/damageBreakable/pendingDue）截止 backdate 至邏輯幀；
      // 逐歩扣 clock，popup break 餘數保留語意不變
      const projSteps = Math.floor(this.projClock / (1000 / 30));
      for (let step = 0; step < projSteps; step++) {
        this.projClock -= 1000 / 30;
        this.stepLag = projSteps - 1 - step;
        this.markerUpdate(); // updateObjects（1_158.ls:459）：開窗當步碰撞照跑
        const stepLogical = this.gameFrame - projSteps + 1 + step;
        this.updateProjectiles(stepLogical);
        // collideRun 逐歩判定（第130輪）：原批次外以批次末判定，
        // inputLock 批次中段到期時碰撞早 1-2 步啟動（COUNTDOWN
        // 未結束先結算拾取/敵彈）；inputLocked 為 logicalFrame
        // 讀取，逐歩即精確邏輯幀判定，settlePhase/hp 中段變化
        // 逐歩重算亦更貼原版逐幀語意（結算/死亡碰撞照跑）
        if (!this.inputLocked() || this.settlePhase || this.player.hp <= 0) {
          this.updateCollisions(stepLogical);
        }
        // popup 開窗或碰撞步中段進 CHANGE_LEVEL/WIN（worldFrozen/
        // screenWait）後剩餘批次步不可再跑投射物/碰撞：changeLevel
        // 已清 pending，敵彈在此窗登記的 HIT/DEAD 會在 Boss 關
        // INTRO 被消費、拾取物灌分回血（第126輪；餘數保留同 popup）
        if (this.popupAlien || this.worldFrozen || this.screenWait) break;
      }
      this.stepLag = 0; // 碰撞後歸零：transform/HUD/fx drain 期間恆 0
    }

    // transform HUD 域（原版 HUD.update + 能量檢查在 collisions 後，
    // 1_158.ls:483-504）：到期當 render 先以型態結算碰撞才變回；
    // hp 以碰撞後值判定（致命傷當幀壓制到期），其餘守衛用入口旗標
    // 能量到期同幀 pending HIT：原版到期只登記 transformPlayerToID，
    // 下一幀先消費 HIT age1（後退一步）幀末才變回（1_158.ls:489-494,
    // 706-707）；本幀將到期時不扣能量，延後一幀到期
    this.transform.energyCounting = !popupAtEntry && !screenWaitAtEntry
      && !inputLockedAtEntry && this.player.hp > 0
      && this.pendingPlayerAction !== 'dead' // 補血後 pending DEAD 不可被到期變回抹消（第148輪）
      && !(this.pendingPlayerAction === 'hit'
        && this.transform.energyLeft <= gameSteps);
    this.transform.updateHudDomain(delta, !popupAtEntry, gameSteps, mainSteps);
    this.updateHudTimers(); // 訊息/allFade 與 HUD.update 同位置（1_73.ls）

    // 影子跟隨（class_Shadow.update：setPos(owner pos + offset)；玩家寬=CHAR_SIZE*2）
    // watchdog 遲到圖：create 時缺圖為 null，圖到後補建
    if (!this.playerShadow) this.playerShadow = this.makeShadow(40);
    if (this.playerShadow) {
        // 影子尺寸：變身 age<22 小班、變回 age<13 外星人（Transform action reset/update）
      // 任務變體（greymatterzoom 20/ripjawswim 40，1_158.ls）影子寬同查變體鍵
      const w = (CHAR_SIZE[this.transform.shadowFormId
        ?? this.player.profileIdOverride ?? this.player.charId] ?? 20) * 2;
      this.playerShadow.setPosition(this.player.x, this.player.y)
        .setDisplaySize(w, w * 0.8 * 0.75)
        // 影子 SCREEN_FLASH+1：綠光之上、HUD 之下（1_128.ls）
        .setDepth(this.transform.greenBgVisible ? 9051 : -400);
    }
    this.shadows = this.shadows.filter(({ owner, img }) => {
      const o = owner as Phaser.GameObjects.Image;
      if (!o.active) { img.destroy(); return false; }
      const bx = (o.getData?.('baseX') as number | undefined) ?? o.x;
      const by = (o.getData?.('baseY') as number | undefined) ?? o.y;
      img.setPosition(bx, by);
      // class_Character.paint（1_69.ls）：#AIR 影子隱藏（飛行敵人越過 AIR 格）
      const kind = o.getData?.('kind') as string | undefined;
      if (kind && kind !== 'boss' && this.navGrid) {
        img.setVisible(getGroundType(this.navGrid, o.x, o.y) !== 'AIR');
      }
      return true;
    });
    // 拾取物浮動（class_PickupItem 1_256.ls）：WAITING posZ 22 幀循環；
    // launch 後先 SPAWN posZ 23 幀（stateAge 1..23）再進 WAITING
    if (!this.popupAlien && !this.worldFrozen && !this.screenWait
      && !this.transform.wheelHeld) { // transformKey 期間 objects 不 update（1_158.ls）
      const WAIT_Z = [25,26,27,29,32,35,38,40,42,44,45,45,44,43,41,38,36,33,30,28,26,25];
      const SPAWN_Z = [48,51,75,89,91,113,124,134,141,144,146,144,141,134,124,113,101,89,75,61,58,34,20];
      const bob = (obj: Phaser.GameObjects.GameObject) => {
        const o = obj as Phaser.Physics.Arcade.Image;
        const baseY = o.getData('baseY') as number | undefined;
        if (baseY === undefined || !o.active || o.getData('pickedUp')) return;
        // 每物件相位：age=fxFrame-pickupFx0；WAITING index=age mod 22
        // （(stateAge mod 22)+1 對應 WAIT_Z，1_256.ls:36-93）；launch 先
        // SPAWN age1..23，age24 起 WAITING stateAge=age-23
        const age = this.fxFrame - ((o.getData('pickupFx0') as number) ?? 0);
        if (age < 1) return; // 生成幀不 update
        let z: number;
        if (o.getData('launch') && age <= SPAWN_Z.length) {
          z = SPAWN_Z[age - 1];
        } else {
          const waitAge = o.getData('launch') ? age - SPAWN_Z.length : age;
          z = WAIT_Z[waitAge % WAIT_Z.length];
        }
        o.setPosition(o.getData('baseX') as number, baseY - z);
      };
      this.collectibles.getChildren().forEach(bob);
      this.healOrbs.getChildren().forEach(bob);
    }

    this.updateYSort();
    // ROTATE 期間玩家在 transformBG 之上、HUD 之下（SCREEN_FLASH+2，1_128.ls）
    if (this.transform.greenBgVisible && !this.player.depthLocked) {
      this.player.setDepth(9052);
    }
    this.paintGroundType();

    // HUD（原版 600x400 基準座標換算）
    const formName = this.player.form ? this.player.form.nameEn : 'BEN';
    this.updateHealthBar(formName);
    this.updateTopHud();
    // 分數滾動（class_HUDPoints 1_146.ls）：set 時 deltaTicks=10，每幀
    // displayed = target - deltaTicks*(target-start)/30（原版公式照搬）
    if (this.score !== this.scoreTarget) {
      this.scoreStart = this.displayScore;
      this.scoreTarget = this.score;
      this.scoreTicks = 10;
    }
    if (!this.popupAlien && !this.screenWait && (!this.worldFrozen || this.changeLevelPhase)) this.scoreClock = this.feedClock(this.scoreClock, delta, scoreFrozenSteps, mainSteps); // HUD 域：popup/載入停、CHANGE_LEVEL 照跑（1_146/1_158.ls）
    else this.scoreClock = this.feedDiscard(this.scoreClock, delta); // 恆餵丟步保相位（不遞減 scoreTicks）
    while (this.scoreClock >= 1000 / 30) {
      this.scoreClock -= 1000 / 30;
      if (this.scoreTicks > 0) {
        this.scoreTicks--;
        // displayedPoints 為浮點、逐位取數字等效截斷（1_146.ls），不四捨五入
        this.displayScore =
          this.scoreTarget - (this.scoreTicks * (this.scoreTarget - this.scoreStart)) / 30;
      } else {
        this.displayScore = this.scoreTarget;
      }
    }
    // 分數數字圖渲染：固定位置（buildHealthBar），個位數永遠顯示、高位無數字隱藏、
    // 逗號在更高位有數字時才顯示（updateOverlays 1_146.ls）
    {
      const str = String(Math.max(0, Math.floor(this.displayScore)));
      this.scoreDigits.forEach((d, i) => {
        const ch = str[str.length - 1 - i];
        const key = ch ? `omn_score_${ch}` : '';
        d.setVisible(!!ch && this.textures.exists(key));
        if (ch && this.textures.exists(key) && d.texture.key !== key) {
          d.setTexture(key);
          // omn_score_* reg（hud Members.csv）：4->(6,4) 6->(8,4) 7->(4,4) 其餘 (7,4)
          const regX = ch === '4' ? 6 : ch === '6' ? 8 : ch === '7' ? 4 : 7;
          this.setRegOrigin(d, regX, 4);
        }
      });
      this.scoreCommas.forEach((c, i) => {
        // 遲到圖：建立時缺圖為 __MISSING，圖到後換上真圖（+reg origin）
        if (this.textures.exists('omn_score_comma') && c.texture.key !== 'omn_score_comma') {
          c.setTexture('omn_score_comma');
          this.setRegOrigin(c, 6, -1);
        }
        c.setVisible(str.length > (i + 1) * 3 && this.textures.exists('omn_score_comma'));
      });
    }
    // 原版 HUD 無能量條（class_HUD 1_73.ls；clock 的 showClock 從未被呼叫，不呈現）
    // 任務標記 latch/開窗見 markerUpdate + updateCollisions（1_113.ls）
    // view.update + scene.update + 串流在狀態 case 之後無條件執行
    // （1_158.ls:715-773）：popup/CHANGE_LEVEL 期間鏡頭繼續滑行、串流照常
    // spawn/despawn；僅載入/WIN 畫面（Game 已銷毀）不跑
    this.updateView(delta);
    if (this.levelData) this.refreshTiles();
    if (this.levelData && !this.screenWait && (!this.worldFrozen || this.changeLevelPhase)) {
      this.updateStreaming();
    }
  }


  /**
   * Boss AI 照搬 class_AIController_Boss（1_387.ls）+ 三招動作：
   * 決策 CHOICE_DELAY_NORMAL 實際 3~10f（1_64/1_387.ls）（初始 2~24f）；angry（受擊且血<50% 1/3）
   * 直接旋轉；否則近戰範圍內（range100 公式）出拳、雷射範圍內
   * （|dx|<=300 且 |dy|<=25）雷射、都不在則隨機選一招接近。
   * 近戰 class_Action_Boss_Attack（1_78.ls）：19f、第10f 判定
   * meleeAttackCheck(range=CHAR_RANGE 150, power=CHAR_POWER 20)、
   * 命中 b10_punch2 vol80 / 未命中 miss_low vol80。
   * 雷射 class_Action_Boss_LaserAttack（1_140.ls）：START 10f 抖動 +-2
   * +b10_laser2 vol50；FIRE_1~4 各 8f、age1/3 各發一顆（共8顆，
   * 落點見 LASER_POINTS，class_Effect_BossLaser1a~4b 1_378~386.ls）、
   * 後座 -10*Dir/+10、每段 age1 b10_laser1 vol100；END 34f。
   * 每顆落地 splashAttackCheck(range70, damage5)；bossbullet/boss_burst 圖屬
   * char_Boss 已填入（bossbullet/boss_burst 原圖+reg），缺圖才 explosionFlash。
   * 旋轉 class_Action_Boss_SpinAttack（1_139.ls）：START 13f
   * （age6 boss_spin vol60）、SPIN 持續 60+150*(1-血量比) f、
   * 加速度 (1*dirX, 0.5*dirY)/f、上限16、結束 vel/10 衰減；
   * 每幀 splash 玩家 range150 damage10（命中冷卻15f）、
   * 可破壞物 range150 damage100；END 34f。旋轉期間不受傷。
   */

  /**
   * 敵人 AI 初始化（class_AIController.new/reset，1_64.ls）：
   * CHOICE_DELAY_INITIAL random(24-2)+2（Lingo random 回 1..n，即 3~24 幀），
   * state=IDLE。usesRangedAttack 由 CHAR_RANGE>100 決定（minion2/mechbot/flying）。
   */
  private initEnemyAI(e: Enemy): void {
    e.aiState = 'idle';
    e.aiLastChoiceAt = this.gameFrame - this.stepLag; // 批次補步 backdate（第125輪）；串流生成 stepLag=0 不變
    e.aiChoiceDelay = Phaser.Math.Between(1, 22) + 2;
    e.aiPath = newNavPath();
    e.aiPathFindDelay = 0;
    e.aiBusyUntil = 0;
    e.aiWasHit = false;
    e.aiDead = false;
  }

  /** resetDelays（1_64.ls）：prevAction=HIT 用 REBOUND 20~30，否則 NORMAL 10~20（random 換算） */
  private aiResetDelays(e: Enemy): void {
    e.aiChoiceDelay = e.aiWasHit
      ? Phaser.Math.Between(1, 10) + 20
      : Phaser.Math.Between(1, 10) + 10;
    e.aiWasHit = false;
  }

  private aiSetState(e: Enemy, state: NonNullable<Enemy['aiState']>): void {
    e.aiState = state;
    e.aiLastChoiceAt = this.gameFrame - this.stepLag; // 批次補步 backdate（第125輪）；串流生成 stepLag=0 不變
  }

  private aiStartIdle(e: Enemy): void {
    this.aiSetState(e, 'idle');
    this.aiResetDelays(e);
    e.setVelocity(0, 0); // queueAction(#ACTION_READY)
  }

  /** isOpponentIsInAttackRange（1_64.ls）：distY 先乘 2；遠程 |dx|<=300 且 |2dy|<=50 */
  private aiInAttackRange(e: Enemy): boolean {
    const distX = e.x - this.aiTargetX;
    const distY = (e.y - this.aiTargetY) * 2;
    if (e.charRange > 100) {
      return Math.abs(distX) <= 300 && Math.abs(distY) <= 50;
    }
    return distX * distX + distY * distY - e.charSize * e.charSize
      <= e.charRange * e.charRange;
  }

  /** moveTowardPos（1_64.ls）：delta 夾在 speed 內，雙軸夾住時斜向乘 0.7143 */
  private aiMoveToward(e: Enemy, tx: number, ty: number, diagonalScalar = true): void {
    const speedX = e.charSpeed;
    const speedY = e.charSpeed * 0.8; // VERTICAL_SCALAR
    let deltaX = tx - e.x;
    let deltaY = ty - e.y;
    let xClipped = false;
    let yClipped = false;
    if (deltaX > speedX) { deltaX = speedX; xClipped = true; }
    else if (deltaX < -speedX) { deltaX = -speedX; xClipped = true; }
    if (deltaY > speedY) { deltaY = speedY; yClipped = true; }
    else if (deltaY < -speedY) { deltaY = -speedY; yClipped = true; }
    if (diagonalScalar && xClipped && yClipped) {
      deltaX *= 0.7143;
      deltaY *= 0.7143;
    }
    this.moveByChar(e, deltaX, deltaY, this.enemyMask(e)); // moveBy 即時位移（1_64/1_70.ls）
    // moveTowardGoal/Opponent/Pos（1_64.ls）：Dir 改變時 getAction().reset()
    // （RUN 序列 age 歸零）；faceOpponent 不 reset，見 aiSelectAction。
    if (deltaX > 0 && e.flipX) { e.setFlipX(false); e.animAge = 0; }
    else if (deltaX < 0 && !e.flipX) { e.setFlipX(true); e.animAge = 0; }
  }

  /** startApproach（1_64.ls）：遠程先找玩家側面 25*tileDist 的可見點再尋路 */
  private aiStartApproach(e: Enemy): void {
    e.aiPathFindDelay = 10;
    this.aiSetState(e, 'approaching');
    const mask = e.getData('kind') === 'flyingmechbot' ? PASSABLE_FLY : 0;
    if (!this.navGrid || !this.levelData) {
      // 舊迷宮 fallback 無 navigationGrid：直接朝玩家移動
      e.aiPath = newNavPath();
      this.aiResetDelays(e);
      return;
    }
    if (e.charRange > 100) {
      const preferredSide = this.aiTargetX - e.x >= 0 ? -1 : 1;
      let chosen: [number, number] | null = null;
      for (let tileDist = 1; tileDist <= 6; tileDist++) {
        const p: [number, number] = [this.aiTargetX + 25 * tileDist * preferredSide, this.aiTargetY];
        if (isPosVisible(this.levelData, p[0], p[1])) chosen = p;
        else break;
      }
      if (!chosen) {
        // 原版第二迴圈與第一迴圈完全相同（同側），照搬
        for (let tileDist = 1; tileDist <= 6; tileDist++) {
          const p: [number, number] = [this.aiTargetX + 25 * tileDist * preferredSide, this.aiTargetY];
          if (isPosVisible(this.levelData, p[0], p[1])) chosen = p;
          else break;
        }
      }
      if (chosen && findPath(this.navGrid, e.aiPath!, e.x, e.y, chosen[0], chosen[1], mask, 100)) {
        this.aiResetDelays(e); // queueAction(#ACTION_RUN)
      } else {
        this.aiStartIdle(e);
      }
    } else if (findPath(this.navGrid, e.aiPath!, e.x, e.y, this.aiTargetX, this.aiTargetY, mask, 100)) {
      this.aiResetDelays(e);
    } else {
      this.aiStartIdle(e);
    }
  }

  /** updateApproach（1_64.ls）：沿 path 前進，每 30 幀重算路徑（朝玩家位置） */
  private aiUpdateApproach(e: Enemy): void {
    if (!this.navGrid) {
      this.aiMoveToward(e, this.aiTargetX, this.aiTargetY);
      if (this.aiInAttackRange(e)) this.aiStartIdle(e);
      return;
    }
    const [nx, ny] = getNextPos(e.aiPath!, e.x, e.y);
    this.aiMoveToward(e, nx, ny);
    if (e.aiPath!.status === 'FINISHED') {
      this.aiStartApproach(e);
    } else {
      e.aiPathFindDelay = (e.aiPathFindDelay ?? 0) - 1;
      if (e.aiPathFindDelay <= 0) {
        const mask = e.getData('kind') === 'flyingmechbot' ? PASSABLE_FLY : 0;
        if (!findPath(this.navGrid, e.aiPath!, e.x, e.y, this.aiTargetX, this.aiTargetY, mask, 100)) {
          this.aiStartIdle(e);
        }
        e.aiPathFindDelay = 30;
      }
    }
    if (this.aiInAttackRange(e)) this.aiStartIdle(e);
  }

  /** startAvoid（1_64.ls）：隨機場景點，moveTowardGoal（無斜向係數） */
  private aiStartAvoid(e: Enemy): void {
    this.aiSetState(e, 'avoiding');
    const w = this.levelData ? this.levelData.width * TILE_SIZE : WORLD_W;
    const h = this.levelData ? this.levelData.height * TILE_SIZE : WORLD_H;
    e.aiGoalX = Phaser.Math.Between(1, w);
    e.aiGoalY = Phaser.Math.Between(1, h);
    this.aiResetDelays(e);
  }

  /** selectAction（1_64.ls）：onScreen = viewRect.inflate(200,150) 內才決策 */
  private aiSelectAction(e: Enemy): void {
    const cam = this.cameras.main.worldView;
    const onScreen = e.x >= cam.x - 200 && e.x <= cam.x + cam.width + 200
      && e.y >= cam.y - 150 && e.y <= cam.y + cam.height + 150;
    if (!onScreen) {
      this.aiStartIdle(e);
      return;
    }
    if (this.aiInAttackRange(e)) {
      const diff = this.aiTargetX - e.x;
      if (diff !== 0) e.setFlipX(diff < 0); // faceOpponent
      this.aiStartAttack(e);
    } else {
      this.aiStartApproach(e);
    }
  }

  /**
   * startAttack（1_64.ls）+ 各敵人 attack action：
   * 近戰 age1 判定（bugbot 1_215/nosebot 1_210/largebugbot 1_220：8 幀、
   * zap_01 vol60、抖動 ±2/±5；minion1 1_57：6 幀、punch4/miss_med vol80）；
   * 遠程 minion2 17f（1_129.ls）、mechbot 單幀 repeat15 雙發（1_231.ls）；
   * flyingmechbot 動畫僅 10 幀（1_236.ls），age12/13 第二發不可達、只打一發。
   * busy 幀數：OneTime advance 先於 action age（1_62/1_46/1_69.ls），
   * repeat 型影格停 N 幀、startIdle 落在 +N+1（waiting 嚴格大於釋放）；
   * mechbot repeat15 影格 15 幀、+16 startIdle。
   * 判定照 meleeAttackCheck（1_158.ls）。
   */
  private aiStartAttack(e: Enemy): void {
    // pending HIT/DEAD 優先於 ATTACK（1_69.ls queue 仲裁 HIT3/DEAD6
    // >ATTACK2）：投射物登記 pending 後、consume 前 AI choice 到期
    // 原照常選招，近戰死前打一拳、遠程新 token 子彈在 hit 後照射
    // （第150輪）；移動(controller 域)不擋，consume 後 busy 接手
    if (e.getData('pendingAction')) return;
    this.aiSetState(e, 'waiting');
    this.aiResetDelays(e);
    e.setVelocity(0, 0);
    const kind = e.getData('kind') as string;
    const dir = e.flipX ? -1 : 1;
    const eid = (e.getData('placeholderId') as string) ?? e.texture.key.split('_')[0];
    e.setData('animBusyAction', 'attack');
    const atkToken = ((e.getData('attackToken') as number) ?? 0) + 1;
    e.setData('attackToken', atkToken); // 被 HIT/DEAD 中斷時遞增取消未發射回呼
    // bugbot/nosebot/largebugbot 單幀 repeat8（1_210/1_215/1_220.ls）、
    // mechbot repeat15：done 於 age8/15 快取（1_145/1_46.ls），次幀切
    // READY、再一幀 updateWait startIdle（1_64.ls）——aiBusyUntil=frame+8/15
    // 使影格停 8/15 幀、waiting 嚴格大於釋放落在 +9/16，與 minion 同式
    const durFrames = kind === 'minion2' ? 17
      : kind === 'flyingmechbot' ? 10
      : kind === 'mechbot' ? 15
      : kind === 'minion1' ? 6 : 8;
    e.aiBusyUntil = this.fxFrame + durFrames - this.stepLag; // 影格由 updateEnemyAnim 依 attack 序列呈現
    if (e.charRange > 100) {
      const spec = kind === 'minion2'
        ? { fires: [9], offset: 60, z: 56, sfx: 'b10_laser3', vol: 1 }
        : kind === 'flyingmechbot'
          ? { fires: [7], offset: 74, z: 48, sfx: 'b10_laser1', vol: 0.6 }
          : { fires: [7, 13], offset: 74, z: 48, sfx: 'b10_laser1', vol: 0.6 };
      spec.fires.forEach((fireAge) => {
        this.fxAfter(fireAge - 2, () => { // burst age=fireAge-1，距 age1 再 -1
          if (!e.active || e.aiDead || e.getData('attackToken') !== atkToken) return;
          this.moveByChar(e, dir * -5, 0, this.enemyMask(e)); // 後座 moveBy(-5*Dir)
          // class_Effect_EnemyBulletAttackBurst（1_372.ls）：enemy_bullet_01~04、blend 60
          this.playEffectFrames(
            [1, 2, 3, 4].map((i) => `enemy_bullet_0${i}`),
            // burst 於後座 moveBy(-5*Dir) 之前生成（1_129/1_231/1_236.ls）：
            // 以後座後座標計須 +5*dir 補回，實際落點 pos+56/70*Dir
            e.x + dir * (spec.offset - 4) + 5 * dir, e.y - spec.z, dir < 0, 0.6, e.y);
          audioMgr(this).playSound(spec.sfx, (spec.vol) * 100, PRI.LOW);
        });
        this.fxAfter(fireAge - 1, () => { // 子彈 age=fireAge
          if (!e.active || e.aiDead || e.getData('attackToken') !== atkToken) return;
          this.moveByChar(e, dir * 5, 0, this.enemyMask(e));
          const key = this.textures.exists('enemy_bullet_05') ? 'enemy_bullet_05'
            : this.textures.exists(`${eid}_bullet`) ? `${eid}_bullet` : 'enemy-shot';
          const shot = this.enemyShots.create(
            e.x + dir * spec.offset, e.y - spec.z, key,
          ) as Phaser.Physics.Arcade.Image & { dmg: number };
          shot.dmg = 10; // 1_370.ls 固定 CHAR_POWER[#CHAR_MINION2]=10
          if (key !== 'enemy_bullet_05') shot.setData('lateKey', 'enemy_bullet_05');
          shot.setDepth(e.y).setFlipX(dir < 0);
          // reg(51,5)/62x10 僅 enemy_bullet_05 本圖；fallback 占位圖無 reg 依據維持中心
          if (key === 'enemy_bullet_05') {
            shot.setOrigin(dir < 0 ? 11 / 62 : 51 / 62, 0.5); // flip 鏡像（paint loc=pos 1_62.ls）
          }
          this.launchProjectile(shot, e.y, dir * 35 * 30); // vel 35/幀（1_370.ls）
        });
      });
      return;
    }
    // 近戰：age1 判定 + 音效；bugbot/nosebot/largebugbot 抖動 ±2（large ±5）共 8 幀
    // 攻擊特效 age1 生成：nosebot 1_210 +50,+1/posZ35、bugbot 1_215
    // +27,+1/posZ13（原版怪癖：用 NosebotAttack 特效）、largebugbot
    // 1_220 +55,+1/posZ22；minion1 無特效（1_57.ls）。
    const botEffect: Record<string, [string, number, number]> = {
      nosebot: ['nosebotEffect', 50, 35],
      bugbot: ['nosebotEffect', 27, 13],
      largebugbot: ['largebugbotEffect', 55, 22],
    };
    const be = botEffect[kind];
    const hit = this.meleeAttackCheck(e.x, e.y, dir, e.charRange, e.charPower);
    if (kind === 'minion1') {
      const sfx = hit ? 'b10_punch4' : 'miss_med';
      audioMgr(this).playSound(sfx, (0.8) * 100, PRI.LOW);
    } else {
      audioMgr(this).playSound('zap_01', (0.6) * 100, PRI.LOW);
      const amp = kind === 'largebugbot' ? 5 : 2;
      for (let age = 1; age <= 8; age++) {
        this.fxAfter(age - 1, () => {
          // 抖動在 attack action update 內（1_210/1_215/1_220.ls），HIT 優先權
          // 3>2 中斷後即停（attackToken 遞增，見 damageEnemy）
          if (e.active && !e.aiDead && e.getData('attackToken') === atkToken) {
            this.moveByChar(e, (age % 2 === 1 ? amp : -amp) * dir, 0, this.enemyMask(e));
          }
        });
      }
    }
    // 特效建立移至抖動排程後（第136輪）：age1 抖動 fxAfter(0) 同步執行
    // 到位、批次補步同步 showAt 亦讀抖動後淨位置；原先建立時首幀
    // 同步 showAt 讀抖動前位置、age1 特效落後 owner 一個 amp（2~5px）
    if (be) {
      // 特效 age1~8 每幀 setPos(owner.pos+偏移) 跟隨抖動（1_210/1_215/
      // 1_220.ls），第9幀（1_374/1_375.ls）停在 age8 位置不跟隨：
      // follow 前 8 次回傳座標、第 9 次回 null 凍結
      let fxFollowAge = 0;
      this.playCharEffect(be[0], e.x + be[1] * dir, e.y + 1, be[2], dir,
        () => (++fxFollowAge <= 8 && e.active ? [e.x + be[1] * dir, e.y + 1] : null));
    }
  }

  /**
   * meleeAttackCheck（1_158.ls）對玩家：方向須朝向玩家、
   * dist = dx^2 + (dy/0.8)^2 - playerSize^2 <= range^2、lineOfSight 通。
   * playerSize = CHAR_SIZE（ben 20 / diamondhead 35 / 其餘依表）。
   */
  private meleeAttackCheck(
    srcX: number, srcY: number, dir: number, range: number, damage: number,
  ): boolean {
    const distX = this.player.x - srcX; // action 判定用即時位置，非 AI 快照
    if (Math.sign(distX) !== Math.sign(dir)) return false;
    const distY = (this.player.y - srcY) / 0.8;
    const size = CHAR_SIZE[this.player.profileIdOverride ?? this.player.charId] ?? 20;
    const dist = distX * distX + distY * distY - size * size;
    if (dist > range * range) return false;
    if (this.levelData && !lineOfSight(this.levelData, srcX, srcY, this.player.x, this.player.y)) {
      return false;
    }
    return this.hurtPlayer(damage, srcX); // isAttackable 假回傳 0（miss 音）
  }

  /**
   * 敵人/Boss action 影格呈現（actionSequences.ts，30fps 逐幀）：
   * 影格已填入 -> 原尺寸 1:1 不拉伸；未填入 -> 占位狀態圖（安全 fallback）。
   * 敵人皆單向影格，面向左 flipX（原版 paint flipH=Dir<0，1_62.ls）。
   */
  /** 影格 origin 照 Members.csv reg point（frameReg.ts）；無 reg 維持腳底 (0.5,1) */
  private setFrameOrigin(o: Phaser.GameObjects.Image): void {
    const reg = FRAME_REG[o.texture.key];
    if (reg) o.setOrigin(o.flipX ? 1 - reg[0] : reg[0], reg[1]);
    else o.setOrigin(0.5, 1);
  }

  private applyEnemyFrame(e: Enemy, action: ActionName, fixedAge?: number): void {
    if (e.animAction !== action) { e.animAction = action; e.animAge = 0; }
    const age = fixedAge ?? (e.animAge ?? 0);
    if (fixedAge === undefined) e.animAge = age + 1;
    const kind = (e.getData('kind') as string) ?? 'boss';
    const seq = ACTION_SEQUENCES[kind]?.[action];
    const frames = seq ? expandActionSeq(seq, 1) : [];
    const frame = frames.length
      ? frames[seq!.loop ? age % frames.length : Math.min(age, frames.length - 1)] : '';
    if (frame && this.textures.exists(frame)) {
      if (e.texture.key !== frame) { e.setTexture(frame); e.setScale(1); }
      this.setFrameOrigin(e); // flipX 改變時 originX 亦須鏡像
      e.setVisible(true);
      return;
    }
    if (frame === '' && frames.length) { e.setVisible(false); return; } // member(0) 空幀
    e.setVisible(true);
    const eid = (e.getData('placeholderId') as string) ?? 'dnalien';
    const state = action === 'attack' || action === 'spinattack' || action === 'laserattack'
      ? 'attack' : action === 'hit' ? 'hurt'
      : action === 'run' ? (Math.floor(age / 4) % 2 ? 'run_2' : 'run_1') : 'default';
    const key = resolveStateTextureKey(this.textures, eid, state as never);
    if (e.texture.key !== key) {
      e.setTexture(key);
      const ph = e.isBoss ? 160 : 84; e.setDisplaySize(ph * e.frame.width / e.frame.height, ph); // 占位等比
      e.setOrigin(0.5, 1);
    }
  }

  private updateEnemyAnim(e: Enemy): void {
    const busy = this.logicalFxFrame() < (e.aiBusyUntil ?? 0);
    // moveBy 即時位移後 velocity 恆零，run/ready 依 AI 狀態（RUN/READY action）
    const action: ActionName = e.aiDead ? 'dead'
      : busy ? ((e.getData('animBusyAction') as ActionName) ?? 'attack')
      : e.aiState === 'approaching' || e.aiState === 'avoiding' ? 'run' : 'ready';
    this.applyEnemyFrame(e, action);
  }

  /** Boss 影格：melee=attack 19f、laser=shoot_1~4（FIRE 各 8f）、spin=spin_1~5（1_139/1_140.ls setIndex） */
  private updateBossAnim(e: Enemy, age: number): void {
    switch (e.bossState) {
      case 'melee': this.applyEnemyFrame(e, 'attack', Math.max(0, age - 1)); break;
      case 'laserStart': this.applyEnemyFrame(e, 'laserattack', 0); break;
      case 'laserFire':
        this.applyEnemyFrame(e, 'laserattack', Math.min(4, Math.floor((age - 1) / 8) + 1)); break;
      case 'laserEnd': this.applyEnemyFrame(e, 'laserattack', 0); break;
      case 'spinStart': // setIndex: age2->2,4->3,5->4,6->5,7起 4/5 交替（1_139.ls）
        this.applyEnemyFrame(e, 'spinattack',
          age < 2 ? 0 : age < 4 ? 1 : age < 5 ? 2 : age < 6 ? 3 : age % 2 ? 3 : 4);
        break;
      case 'spin': this.applyEnemyFrame(e, 'spinattack', age % 2 ? 4 : 3); break;
      case 'spinEnd': // setIndex: age1->3,30->2,32->1（1_139.ls STATE_END）
        this.applyEnemyFrame(e, 'spinattack', age < 30 ? 2 : age < 32 ? 1 : 0);
        break;
      case 'approach': this.applyEnemyFrame(e, 'run'); break;
      case 'avoid': this.applyEnemyFrame(e, 'run'); break;
      case 'hit': this.applyEnemyFrame(e, 'hit', Math.max(0, age - 1)); break;
      default: this.applyEnemyFrame(e, 'ready'); break;
    }
  }

  /** update（1_64.ls）：busy 且非 WAITING -> WAITING；決策計時；狀態更新 */
  private updateEnemyAI(e: Enemy): void {
    if (!e.aiState) this.initEnemyAI(e);
    const busy = this.logicalFxFrame() < (e.aiBusyUntil ?? 0);
    if (busy && e.aiState !== 'waiting') {
      this.aiSetState(e, 'waiting');
      e.setVelocity(0, 0);
    }
    if (e.aiState === 'idle') {
      if (this.logicalFrame() >= (e.aiLastChoiceAt ?? 0) + (e.aiChoiceDelay ?? 0)) {
        this.aiSelectAction(e);
      }
    } else if (e.aiState === 'approaching' || e.aiState === 'avoiding') {
      if (this.logicalFrame() >= (e.aiLastChoiceAt ?? 0) + (e.aiChoiceDelay ?? 0)) {
        if (Phaser.Math.Between(1, 100) > 75) this.aiStartAvoid(e);
        else this.aiSelectAction(e);
      }
    }
    switch (e.aiState) {
      case 'waiting':
        // updateAI 先於 updateEnemies（1_158.ls）：busy 結束幀 AI 仍見 busy，
        // 下一幀才 startIdle（嚴格大於；動畫該幀已切 ready 不受影響）
        if (this.logicalFxFrame() > (e.aiBusyUntil ?? 0)) this.aiStartIdle(e);
        break;
      case 'approaching':
        this.aiUpdateApproach(e);
        break;
      case 'avoiding':
        this.aiMoveToward(e, e.aiGoalX ?? e.x, e.aiGoalY ?? e.y, false);
        // updateAvoid（1_64.ls:306-311）：移動後精確相等才到達
        if (e.x === (e.aiGoalX ?? e.x) && e.y === (e.aiGoalY ?? e.y)) {
          this.aiStartIdle(e);
        }
        break;
      default:
        break;
    }
  }

  /** Boss AI 初始化：lastChoiceAt=gameFrame、choiceDelay=INITIAL 3~24f（1_64.ls:37-42） */
  private initBossAI(e: Enemy): void {
    e.bossState = 'idle';
    e.bossAge = 0;
    e.bossLastChoiceAt = this.gameFrame - this.stepLag; // 同上
    e.bossChoiceDelay = Phaser.Math.Between(3, 24); // random(22)+2，Lingo random 回 1..n
  }

  /**
   * AI 凍結期（INTRO/COUNTDOWN/結算）Boss action-only 步進：
   * updateEnemies 推進 action、updateAI 不跑（1_158.ls）。idle/approach/avoid
   * 只播 ready/run 不決策不移動；
   * melee/laser/spin/hit 走完整 bossFrame 副作用、結束轉 idle 停 ready 不 select。
   */
  private bossActionOnlyStep(e: Enemy): void {
    if (e.getData('pendingSpawn')) { e.setData('pendingSpawn', false); e.setVisible(true); }
    if (!e.bossState) this.initBossAI(e);
    this.consumeEnemyPending(e);
    // 結算期已發射子彈致死：pending DEAD 消費後死亡首幀已套，
    // 不可再被 ready/run 覆蓋或多跑一幀 bossFrame（同 updateBoss 守衛）
    if (e.aiDead) return;
    if (e.bossState === 'idle' || e.bossState === 'approach' || e.bossState === 'avoid') {
      (e.body as Phaser.Physics.Arcade.Body).setVelocity(0, 0);
      const run = e.bossState !== 'idle';
      this.applyEnemyFrame(e, run ? 'run' : 'ready');
      return;
    }
    this.bossFrame(e, true);
  }

  private updateBoss(e: Enemy, aiSteps: number): void {
    // 用戶新增遭遇戰落下期間：不決策不攻擊（tween 落地後清除旗標）
    if (e.getData('encounterDrop')) {
      if (e.getData('pendingSpawn')) { e.setData('pendingSpawn', false); e.setVisible(true); }
      e.setVelocity(0, 0);
      return;
    }
    // 與一般敵人共用 aiClock 步數（原版 updateAI/updateEnemies 同一邏輯幀
    // 1_158.ls）；自有累積器相位會與 aiClock 永久錯位，故不另設 bossClock
    if (e.getData('pendingSpawn')) { e.setData('pendingSpawn', false); e.setVisible(true); }
    if (!e.bossState) this.initBossAI(e);
    for (let step = 0; step < aiSteps && e.active; step++) {
      this.stepLag = aiSteps - 1 - step;
      this.consumeEnemyPending(e);
      if (e.active && !e.aiDead) this.bossFrame(e);
    }
  }

  private bossSetState(e: Enemy, state: string): void {
    e.bossState = state;
    e.bossAge = 0;
    e.bossLastChoiceAt = this.gameFrame - this.stepLag; // 同上 // setState（1_64.ls:60-63）
    (e.body as Phaser.Physics.Arcade.Body).setVelocity(0, 0);
  }

  /** resetDelays（1_64.ls + Boss 參數 1_387.ls）：NORMAL random(8)+2=3~10f、REBOUND random(1)+1=2f */
  private bossResetDelays(e: Enemy, rebound = false): void {
    e.bossChoiceDelay = rebound ? 2 : Phaser.Math.Between(1, 8) + 2;
  }

  /** startIdle（1_64.ls）：setState IDLE + resetDelays（prevAction=HIT 走 rebound） */
  private bossStartIdle(e: Enemy, rebound = false): void {
    this.bossSetState(e, 'idle'); // lastChoiceAt=gameFrame（1_64.ls:60-63）
    this.bossResetDelays(e, rebound); // 決策截止 = lastChoiceAt+choiceDelay
  }

  /**
   * startApproach（1_64.ls:214-264）：Boss usesRangedAttack=0（1_158.ls），
   * findPath(mask=0, depth=100) 朝玩家位置尋路，失敗轉 idle。
   * 不可重用 aiStartApproach（charRange150 會誤入遠程側面點邏輯）。
   */
  private bossStartApproach(e: Enemy): void {
    e.aiPathFindDelay = 10;
    this.bossSetState(e, 'approach');
    if (!e.aiPath) e.aiPath = newNavPath();
    if (this.navGrid && this.levelData
      && !findPath(this.navGrid, e.aiPath, e.x, e.y, this.aiTargetX, this.aiTargetY, 0, 100)) {
      this.bossStartIdle(e);
      return;
    }
    this.bossResetDelays(e); // queueAction(#ACTION_RUN) + resetDelays
  }

  /** startAvoid（1_64.ls:299-304）：goal=場景內隨機點，直線 moveTowardGoal */
  private bossStartAvoid(e: Enemy): void {
    this.bossSetState(e, 'avoid');
    const w = this.levelData ? this.levelData.width * TILE_SIZE : WORLD_W;
    const h = this.levelData ? this.levelData.height * TILE_SIZE : WORLD_H;
    e.aiGoalX = Phaser.Math.Between(1, w);
    e.aiGoalY = Phaser.Math.Between(1, h);
    this.bossResetDelays(e);
  }

  /** selectAction（class_AIController_Boss 1_387.ls:62-92）：無 onScreen 檢查 */
  private bossSelectAction(e: Enemy, inMelee: boolean, inLaser: boolean, dir: number): void {
    if (e.bossAngry) {
      e.bossAngry = false;
      e.bossVelX = 0; e.bossVelY = 0; e.bossSpinHitAge = -99;
      e.bossSpinDur = 60 + 150 * (1 - e.hp / (e.maxHp ?? 1000));
      // queueAction 同幀 updateEnemies 即處理（1_69.ls），直接進 spinStart；
      // angry 已消耗不返還
      e.setData('bossSpinSoundStarted', false);
      this.bossSetState(e, 'spinStart');
    } else if (inMelee) {
      e.setFlipX(dir < 0); // faceOpponent
      this.bossSetState(e, 'melee');
      this.bossResetDelays(e); // startAttack resetDelays（1_387.ls:58）
    } else if (inLaser) {
      e.setFlipX(dir < 0);
      this.bossSetState(e, 'laserStart');
      this.bossResetDelays(e);
      audioMgr(this).playSound('b10_laser2', (0.5) * 100, PRI.LOW);
    } else {
      e.bossChoice = Phaser.Math.Between(1, 2) === 1 ? 'melee' : 'laser'; // random(2)
      this.bossStartApproach(e);
    }
  }

  /**
   * selectAction 後同幀補跑新 action age1（原版 queueAction 在同幀
   * updateEnemies 處理、action age1 即選招幀，1_69/1_387.ls；approach
   * 同幀 updateApproach 移動一步，1_64.ls 雙段 case）
   */
  private bossSelectAndStep(
    e: Enemy, inMelee: boolean, inLaser: boolean, dir: number, actionOnly = false,
  ): void {
    this.bossSelectAction(e, inMelee, inLaser, dir);
    if (e.bossState === 'melee' || e.bossState === 'laserStart'
      || e.bossState === 'spinStart' || e.bossState === 'approach') {
      this.bossFrame(e, actionOnly);
    }
  }

  /**
   * action 結束 -> idle 的等待（actionDone 快取 + READY 切換 + updateAI
   * 次幀 startIdle，1_46/1_62/1_69/1_64.ls）：melee/hit 等 2 幀、
   * laser/spin Manual END setDone 再 +1 共 3 幀；期間播 ready。
   * angryPending：hit 結束後 angry select（不經 choice delay）；
   * fromSpin：waitReady 前 2 幀仍不可受擊（currAction 仍 spin）。
   */
  private bossEnterWaitReady(
    e: Enemy, frames: number, opts: { angryPending?: boolean; fromSpin?: boolean; rebound?: boolean } = {},
  ): void {
    e.setData('waitReadyFrames', frames);
    e.setData('waitAngryPending', !!opts.angryPending);
    e.setData('waitFromSpin', !!opts.fromSpin);
    e.setData('waitRebound', !!opts.rebound);
    this.bossSetState(e, 'waitReady');
  }

  private bossFrame(e: Enemy, actionOnly = false): void {
    const dx = this.aiTargetX - e.x;
    const dy = this.aiTargetY - e.y;
    const dir = dx >= 0 ? 1 : -1;
    e.bossAge = (e.bossAge ?? 0) + 1;
    const age = e.bossAge;
    const body = e.body as Phaser.Physics.Arcade.Body;
    this.updateBossAnim(e, age);
    // isOpponentIsInAttackRange（1_387.ls）：distY=(target-opp)*2
    const inMelee = dx * dx + (dy * 2) * (dy * 2) - e.charSize * e.charSize <= 100 * 100;
    const inLaser = Math.abs(dx) <= 300 && Math.abs(dy * 2) <= 50;
    switch (e.bossState) {
      case 'idle': { // updateIdle：gameFrame>=lastChoiceAt+choiceDelay 才 selectAction
        body.setVelocity(0, 0);
        if (this.logicalFrame() < (e.bossLastChoiceAt ?? 0) + (e.bossChoiceDelay ?? 0)) break;
        this.bossSelectAndStep(e, inMelee, inLaser, dir, actionOnly);
        break;
      }
      case 'hit': { // ACTION_HIT repeat4：影格 age1-4、busy 可見 5f（1_136/1_46.ls）
        body.setVelocity(0, 0);
        // age>=2（第130輪）：pending 逾期 2 幀消費時 bossAge 直接
        // 對齊 2、bossFrame 先 ++ 成 3，age===2 永不成立整段遺失
        // angry 擲骰；latch 擲後即清、age>=4 亦清，無重擲風險
        if (age >= 2 && e.bossHitLatch) {
          e.bossHitLatch = false;
          if (e.hp / (e.maxHp ?? 1000) < 0.5 && Phaser.Math.Between(1, 3) === 1) {
            e.bossAngry = true;
          }
        }
        if (age >= 4) {
          e.bossHitLatch = false;
          // age4 done 快取、waitReady 2 幀（READY 切換+updateWait 次幀）才 idle；
          // angry 不經 choice delay、否則 REBOUND 2f（1_387.ls:105-112）；
          // actionOnly 期滿不 select，angry 保留至 PLAY 決策
          this.bossEnterWaitReady(e, 2, { angryPending: e.bossAngry, rebound: true });
        }
        break;
      }
      case 'approach':
      case 'avoid': {
        // 週期重決策（1_64.ls:397-405）：到期 25% avoid、75% selectAction，
        // 在當幀移動之前執行；重決策後若已離開 approach/avoid 不再移動
        if (this.logicalFrame() >= (e.bossLastChoiceAt ?? 0) + (e.bossChoiceDelay ?? 0)) {
          if (Phaser.Math.Between(1, 100) > 75) this.bossStartAvoid(e);
          else {
            this.bossSelectAndStep(e, inMelee, inLaser, dir, actionOnly);
            break; // age1 已同幀執行（approach 亦已移動一步）
          }
          if (e.bossState !== 'approach' && e.bossState !== 'avoid') break;
        }
        if (e.bossState === 'avoid') {
          // updateAvoid（1_64.ls:306-311）：moveTowardGoal 無斜向係數，到達轉 idle
          this.aiMoveToward(e, e.aiGoalX ?? e.x, e.aiGoalY ?? e.y, false);
          if (e.x === (e.aiGoalX ?? e.x) && e.y === (e.aiGoalY ?? e.y)) {
            this.bossStartIdle(e);
          }
          break;
        }
        // updateApproach（1_64.ls:266-287）：先沿 path 移動（moveTowardPos
        // 雙軸 clipped 才乘 0.7143，aiMoveToward 已照搬）、FINISHED 重啟、
        // pathFindFrameDelay 10 起每 30f 朝玩家現位置重算、失敗轉 idle；
        // 最後才判進入所選招式範圍（range 依 bossChoice，1_387.ls:30-46）
        if (this.navGrid && e.aiPath) {
          const [nx, ny] = getNextPos(e.aiPath, e.x, e.y);
          this.aiMoveToward(e, nx, ny);
          if (e.aiPath.status === 'FINISHED') {
            this.bossStartApproach(e);
          } else {
            e.aiPathFindDelay = (e.aiPathFindDelay ?? 0) - 1;
            if (e.aiPathFindDelay <= 0) {
              if (!findPath(this.navGrid, e.aiPath, e.x, e.y,
                this.aiTargetX, this.aiTargetY, 0, 100)) {
                this.bossStartIdle(e);
                break;
              }
              e.aiPathFindDelay = 30;
            }
          }
        } else {
          this.aiMoveToward(e, this.aiTargetX, this.aiTargetY);
        }
        if (e.bossState === 'approach'
          && ((e.bossChoice === 'melee' && inMelee) || (e.bossChoice === 'laser' && inLaser))) {
          this.bossStartIdle(e);
        }
        break;
      }
      case 'melee': { // 19f，age10 判定 + boss_punch_swipe 特效（1_78/1_376.ls）
        if (age === 10) {
          this.playCharEffect('bossSwipe', e.x, e.y, 0, e.flipX ? -1 : 1);
          const ddx = this.aiTargetX - e.x;
          const ddy = (this.aiTargetY - e.y) / 0.8;
          const pSize = CHAR_SIZE[this.player.profileIdOverride ?? this.player.charId] ?? 20;
          const hit = Math.sign(ddx) === (e.flipX ? -1 : 1)
            && ddx * ddx + ddy * ddy - pSize * pSize <= e.charRange * e.charRange
            && (!this.levelData
              || lineOfSight(this.levelData, e.x, e.y, this.aiTargetX, this.aiTargetY));
          const landed = hit && this.hurtPlayer(e.charPower, e.x);
          const sfx = landed ? 'b10_punch2' : 'miss_low';
          audioMgr(this).playSound(sfx, (0.8) * 100, PRI.LOW);
        }
        if (age >= 19) this.bossEnterWaitReady(e, 2); // age19 done +2 幀 idle
        break;
      }
      case 'laserStart': { // 10f 抖動 +-2
        if (age <= 7) this.moveByChar(e, [-2, 2, -2, 2, -2, 2, 2][age - 1], 0, 0); // 重複 case 6: 不執行，age7=+2（1_140.ls）
        if (age >= 10) this.bossSetState(e, 'laserFire');
        break;
      }
      case 'laserFire': { // FIRE_1~4 各8f，age1/3 發射，後座 -10Dir/+10
        // [落點 x 偏移, y 隨機上限, splash age]（class_Effect_BossLaser1a~4b
        // 1_378~386.ls：各 effect 於自身 age 才 splashAttackCheck）
        const LASER_POINTS: [number, number, number][] = [
          [120, 0, 2], [168, 10, 3], [185, 20, 3], [212, 30, 3],
          [188, -5, 3], [244, -15, 4], [271, -25, 5], [304, -35, 5],
        ];
        // 飛行圖逐幀軌跡 [member, [x偏移*Dir, posZ]...]（1_378~386.ls；
        // origPos=後座後 Boss pos+(0,-1)，loc=pos-posZ、flipH=Dir<0）
        const LASER_TRACKS: [string, [number, number][]][] = [
          ['bossbullet_01', [[62, 62], [102, 22]]],
          ['bossbullet_01', [[80, 64], [115, 39], [146, 17]]],
          ['bossbullet_01', [[86, 67], [126, 41], [162, 18]]],
          ['bossbullet_04', [[88, 71], [137, 44], [185, 17]]],
          ['bossbullet_01', [[97, 93], [132, 58], [167, 23]]],
          ['bossbullet_01', [[103, 102], [143, 73], [183, 45], [222, 17]]],
          ['bossbullet_03', [[105, 108], [142, 84], [178, 61], [211, 40], [245, 18]]],
          ['bossbullet_04', [[115, 106], [157, 82], [198, 59], [236, 38], [276, 16]]],
        ];
        const seg = Math.floor((age - 1) / 8); // 0~3
        const segAge = ((age - 1) % 8) + 1;
        const d = e.flipX ? -1 : 1;
        if (segAge === 1 || segAge === 3) {
          this.moveByChar(e, -10 * d, 0, 0);
          if (segAge === 1) {
            audioMgr(this).playSound('b10_laser1', (1) * 100, PRI.LOW);
          }
          const [ox, oy, splashAge] = LASER_POINTS[seg * 2 + (segAge === 3 ? 1 : 0)];
          const px = e.x + d * ox;
          // 落點 y = origPos.y-1+random(n)（random 回 1..n，1_378~386.ls）；
          // origPos 為後座後 Boss pos+(0,-1)，故 oy=0 時 py=e.y-1
          const py = e.y - 1 + (oy > 0 ? Phaser.Math.Between(1, oy)
            : oy < 0 ? -Phaser.Math.Between(1, -oy) : 0);
          const bx = e.x; const by = e.y;
          // bossbullet 飛行圖（圖未填入不呈現，落點仍 splash）
          const [bulletKey, track] = LASER_TRACKS[seg * 2 + (segAge === 3 ? 1 : 0)];
          // 缺圖但背景補載中：blank 占位照軌跡排程，抵達即換真圖顯示
          // （永久缺檔維持不呈現，splash 獨立排程不受影響；第122輪）
          if (this.textures.exists(bulletKey) || isBootPendingActive(bulletKey)) {
            if (!this.textures.exists(bulletKey)) this.ensureBlankTexture();
            const bullet = this.add.image(bx + d * track[0][0], by - 1 - track[0][1],
              this.textures.exists(bulletKey) ? bulletKey : 'blank-1px')
              .setFlipX(d < 0).setDepth(by - 1); // depth 依地面 posY=by-1（1_140.ls initPos）
            if (bullet.texture.key === bulletKey) this.setFrameOrigin(bullet);
            else bullet.setVisible(false);
            this.trackEffect(bullet);
            track.forEach(([tx, tz], i) => {
              if (i === 0) return;
              this.fxAfter(i, () => {
                if (!bullet.active) return;
                bullet.setPosition(bx + d * tx, by - 1 - tz);
                if (bullet.texture.key !== bulletKey
                  && this.textures.exists(bulletKey)) {
                  bullet.setTexture(bulletKey).setVisible(true);
                  this.setFrameOrigin(bullet); // reg point（char_Boss Members.csv）
                }
              });
            });
            this.fxAfter(track.length, () => bullet.destroy());
          }
          // 獨立 effect：同幀 age1，splash 在生成後 splashAge-1 幀；
          // 與 Boss 生死無關（1_378~386.ls）
          this.fxAfter(splashAge - 1, () => {
            // class_Effect_BossLaserExplosion（1_348.ls）：boss_burst_01~07、
            // pos=落點 p、posZ0；圖未填入 explosionFlash 占位
            if (this.textures.exists('boss_burst_01') || isBootPendingActive('boss_burst_01')) {
              this.playEffectFrames(
                [1, 2, 3, 4, 5, 6, 7].map((i) => `boss_burst_0${i}`),
                px, py, d < 0, 1, py);
            } else this.explosionFlash(px, py - 10);
            // splashAttackCheck(range70, damage5)：距離自落點、LOS 自 source(Boss)、
            // 減 target CHAR_SIZE^2（1_158.ls）
            const sx = this.player.x - px;
            const sy = (this.player.y - py) / 0.8;
            const pSize = CHAR_SIZE[this.player.profileIdOverride ?? this.player.charId] ?? 20;
            if (sx * sx + sy * sy - pSize * pSize <= 70 * 70
              && (!this.levelData
                || lineOfSight(this.levelData, bx, by, this.player.x, this.player.y))) {
              // takeDamage source=Boss（1_140/1_158.ls）：面向/擊退背離 Boss，
              // 落點 px 只用於距離計算
              this.hurtPlayer(5, bx);
            }
          });
        } else if (segAge === 2 || segAge === 4) {
          this.moveByChar(e, 10 * d, 0, 0);
        }
        if (age >= 32) this.bossSetState(e, 'laserEnd');
        break;
      }
      case 'laserEnd':
        if (age >= 34) this.bossEnterWaitReady(e, 3); // Manual END setDone +3 幀 idle
        break;
      case 'spinStart': {
        // whirl 特效 START age5 生成（1_139.ls），blend80、Dir 每幀反轉
        // （1_377.ls）；跟隨 pos+(0,20)/posZ20（即畫面 y = boss y）
        // age>=5 補建：圖遲到（watchdog 缺圖後 ensure 補齊）不整段 spin 無特效
        if (age >= 5 && this.textures.exists('boss_spin_effect')
          && !e.getData('whirl')) {
          const whirl = this.add.image(e.x, e.y, 'boss_spin_effect')
            .setAlpha(0.8).setDepth(e.y + 20); // 地面 posY=e.y+20
          this.setFrameOrigin(whirl); // reg(106,131)/213x164
          this.trackEffect(whirl); // unloadLevel 一併銷毀，不留孤兒
          e.setData('whirl', whirl);
          // Dir 初值=Boss Dir，update 首幀即反轉（1_377.ls）：朝右首幀 flip；
          // 遲到補建依 age 奇偶對齊相位（age5 首幀、之後每幀反轉）
          e.setData('whirlFlip', (age - 5) % 2 === 0 ? !e.flipX : e.flipX);
          e.setData('whirlBornAge', age);
        }
        // age>=6 補播：音檔遲到不整段 spin 無 loop（旗標於進 spinStart 重置）
        if (age >= 6 && !e.getData('bossSpinSoundStarted')) {
          // 先播後設旗標：8 聲道全滿 playSound 回 0 時下一幀重試，
          // 不整段 spin 無 loop 音（同第112輪 intro 補播）
          if (audioMgr(this).playSound('boss_spin', (0.6) * 100, PRI.LOW, true)) {
            e.setData('bossSpinSoundStarted', true); // member loop（1_139.ls spin 2-7 秒、wav 僅 0.4 秒）
          }
        }
        // whirl 生成後每幀跟隨 pos+(0,20) 且 Dir 反轉，START 期間亦然（1_377.ls）
        const whirl0 = e.getData('whirl') as Phaser.GameObjects.Image | undefined;
        if (whirl0?.active) {
          // 每幀 Dir=-Dir 連續交替（相位與 Boss 面向綁定、跨 START/SPIN 連續）；
          // depth 依地面 posY=e.y+20（pos+(0,20)/posZ20）
          if (age > 5 && age !== e.getData('whirlBornAge')) e.setData('whirlFlip', !(e.getData('whirlFlip') as boolean));
          whirl0.setPosition(e.x, e.y).setDepth(e.y + 20)
            .setFlipX(e.getData('whirlFlip') as boolean);
          this.setFrameOrigin(whirl0);
        }
        if (age >= 13) this.bossSetState(e, 'spin');
        break;
      }
      case 'spin': {
        // 圖/音遲到跨過 spinStart 亦補建/補播（同 spinStart age>= 閘門）
        if (!e.getData('whirl') && this.textures.exists('boss_spin_effect')) {
          const w = this.add.image(e.x, e.y, 'boss_spin_effect')
            .setAlpha(0.8).setDepth(e.y + 20);
          this.setFrameOrigin(w);
          this.trackEffect(w);
          e.setData('whirl', w);
          e.setData('whirlFlip', e.flipX); // 下方每幀反轉後首幀 !flipX
        }
        if (!e.getData('bossSpinSoundStarted')) {
          if (audioMgr(this).playSound('boss_spin', (0.6) * 100, PRI.LOW, true)) {
            e.setData('bossSpinSoundStarted', true); // 先播後設旗標，聲道全滿下一幀重試
          }
        }
        const whirl = e.getData('whirl') as Phaser.GameObjects.Image | undefined;
        let vx = e.bossVelX ?? 0;
        let vy = e.bossVelY ?? 0;
        if (age < (e.bossSpinDur ?? 60)) {
          vx += Math.sign(dx);
          vy += 0.5 * Math.sign(dy);
          if (vx * vx + vy * vy * 0.8 > 256) {
            const m = 16 / Math.sqrt(vx * vx + vy * vy);
            vx *= m; vy *= m;
          }
        } else {
          vx /= 10; vy /= 10;
          if (vx * vx + vy * vy < 1) {
            e.bossVelX = 0; e.bossVelY = 0;
            audioMgr(this).stopSound('boss_spin'); // 1_139.ls
            this.bossSetState(e, 'spinEnd');
            break;
          }
        }
        // moveBy(vel) 後 vel=pos-prevPos 回授（1_139.ls:126-128）：夾牆
        // 截斷直接回寫 vel，衰減/再加速皆以截斷後值計
        const [actualVx, actualVy] = this.moveByChar(e, vx, vy, 0);
        e.bossVelX = actualVx; e.bossVelY = actualVy;
        if (whirl?.active) {
          e.setData('whirlFlip', !(e.getData('whirlFlip') as boolean));
          whirl.setPosition(e.x, e.y).setDepth(e.y + 20)
            .setFlipX(e.getData('whirlFlip') as boolean);
          this.setFrameOrigin(whirl);
        }
        // attack() 在移動後以新位置判定：玩家 splash150/10 冷卻15f；可破壞物 splash150/100
        if (age - (e.bossSpinHitAge ?? -99) > 15) {
          const sx = this.player.x - e.x;
          const sy = (this.player.y - e.y) / 0.8;
          const pSize = CHAR_SIZE[this.player.profileIdOverride ?? this.player.charId] ?? 20;
          if (sx * sx + sy * sy - pSize * pSize <= 150 * 150
            && (!this.levelData
              || lineOfSight(this.levelData, e.x, e.y, this.player.x, this.player.y))) {
            // splashAttackCheck 成功才 playerHitAt=gameFrame（1_139.ls）：
            // 不可受擊（victory/變身）不消耗 15f 冷卻
            if (this.hurtPlayer(10, e.x)) e.bossSpinHitAge = age;
          }
        }
        [...this.barrels.getChildren()].forEach((obj) => {
          const b = obj as Breakable;
          if (!b.active || b.broken) return;
          const sx = b.baseX - e.x;
          const by = b.baseY - TILE_SIZE / 2; // basePos 中心（非腳底）
          const sy = (by - e.y) / 0.8;
          const bSize = b.def?.size ?? 25; // splashAttackCheck 減 target size^2（1_158.ls）
          if (sx * sx + sy * sy - bSize * bSize <= 150 * 150
            && (!this.levelData || lineOfSight(this.levelData, e.x, e.y, b.baseX, by))) {
            this.damageBreakable(b, 100);
          }
        });
        break;
      }
      case 'spinEnd': {
        // END 首幀 whirlEffect.kill()（1_139.ls）
        const whirl = e.getData('whirl') as Phaser.GameObjects.Image | undefined;
        if (whirl) { whirl.destroy(); e.setData('whirl', undefined); }
        if (age >= 34) this.bossEnterWaitReady(e, 3, { fromSpin: true });
        break;
      }
      case 'waitReady': {
        body.setVelocity(0, 0);
        if (age >= ((e.getData('waitReadyFrames') as number) ?? 2)) {
          const angryPending = !!e.getData('waitAngryPending');
          e.setData('waitAngryPending', false);
          e.setData('waitFromSpin', false);
          if (angryPending && e.bossAngry && !actionOnly) {
            this.bossSelectAndStep(e, inMelee, inLaser, dir, actionOnly);
          } else {
            // actionOnly：angry 保留（bossAngry 不清）至 PLAY 決策
            this.bossStartIdle(e, !!e.getData('waitRebound'));
          }
        }
        break;
      }
      default:
        e.bossState = 'idle';
    }
  }

  /**
   * 切換地圖（雙模式）：
   * - 有 tiledMapKey 且 Tiled JSON 已載入 → 模式 B：tilemap 的 Ground / Walls 層
   * - 否則 → 模式 A：整張背景圖 + map.json 牆面 + core-crate 障礙物
   * 兩種模式都清掉敵人/勳章/子彈，終端機只在大廳顯示，玩家回到地圖起點。
   */
  private loadMap(id: string): void {
    this.pendingBenRespawn = false; // 防呆：非法地面死亡旗標不跨關
    // 新 class_Game init 語意（prepareForceJump 先例）：hp<=0 帶進
    // 新關（結算/popup accept 撞致命傷）還原滿血，正常跨關血量延續不變
    if (this.player.hp <= 0) this.player.hp = this.player.maxHp;
    // 新 HUD health 初值 10、20 格建置全亮（1_73.ls:9-12,210-219）：bucket
    // 落在 10 時維持全亮怪癖，其餘由 updateHealthBar 依 bucket 改變重繪
    this.lastHealthBucket = 10;
    {
      // omn 圖缺席時 hb fallback 亦須全亮重置（bucket 恰 10 時
      // updateHealthBar 不重繪、會保留上一關圖案）；換圖重套 reg
      // origin（遲到 omn 圖入 cache 後 loadMap 先於重繪，hb 圖
      // origin 分數沿用會偏約 2.8px 至 bucket 改變）
      const onKey = this.textures.exists('omn_healthbar_on')
        ? 'omn_healthbar_on' : 'hb-segment-full';
      this.hbSegments.forEach((seg) => {
        if (this.textures.exists(onKey)) seg.setTexture(onKey);
        seg.setVisible(this.textures.exists(onKey));
        this.setRegOrigin(seg, 8, 8);
      });
    }
    this.currentMap = MAPS[id];
    const levelID = LEVEL_BY_MAP[id];
    // showWaterOverlay（1_73/1_158.ls）：LEVEL_DEFAULT_CHARS=CHAR_RIPJAW 的關卡（levelID 7）
    // water_overlay rect 600x400、blend 20、SPRITE_LOCZ_SCREEN_FLASH（HUD 之下）
    if (levelID === 7 && this.textures.exists('water_overlay')) {
      if (!this.waterOverlay) {
        this.waterOverlay = this.add.image(300, 200, 'water_overlay')
          .setDisplaySize(600, 400).setAlpha(0.2).setScrollFactor(0).setDepth(9000);
      }
      this.waterOverlay.setVisible(true);
    } else {
      this.waterOverlay?.setVisible(false);
    }
    const level = levelID ? (this.cache.json.get(`level-${levelID}`) as LevelData | undefined) : undefined;
    if (level) {
      this.loadOriginalLevel(id, level);
      return;
    }
    this.levelData = null;
    this.navGrid = null;
    this.tilePoolBg.forEach((t) => t.setVisible(false));
    this.tilePoolEdge.forEach((t) => t.setVisible(false));
    this.levelObjects.forEach((o) => o.destroy());
    this.levelObjects = [];
    this.streamGroups.forEach((g) => g.forEach((o) => o.destroy()));
    this.streamGroups.clear();
    // streamObjs 含無 physics group 的裝飾物（水下泡泡 1_134.ls），
    // group clear 連帶不到，換關須逐一 destroy，否則殘留下一張地圖
    this.streamObjs.forEach((o) => { if (o.scene) o.destroy(); });
    this.streamObjs.clear();
    this.streamMeta.clear();
    [...this.effectObjs].forEach((o) => o.destroy()); // 複本迭代：destroy 回呼 splice 自己，邊迭代邊刪會跳過半數成孤兒 // unloadLevel 銷毀全部 effects
    this.effectObjs = [];
    this.fxQueue = []; // 舊關 effects/objects 排程一併取消
    this.fxAnimObjs.clear(); // 舊關切幀物件一併除名（凍結期不殘留待 prune）
    this.pendingReveal = []; this.pendingDestroy.clear();
    this.exitPos = null;
    this.physics.world.setBounds(0, 0, WORLD_W, WORLD_H);
    this.cameras.main.setBounds(0, 0, WORLD_W, WORLD_H);
    this.clearTilemap();
    this.wallGroup.clear(true, true);
    this.obstacleGroup.clear(true, true);
    this.barrels.clear(true, true);

    // 模式 B 停用死碼守衛：ENABLE_TILED_MODE=false 永遠走模式 A（見 maps.ts）
    const useTilemap =
      ENABLE_TILED_MODE &&
      !!this.currentMap.tiledMapKey && this.cache.tilemap.exists(tiledMapKeyOf(id));
    if (useTilemap) {
      this.buildTilemap(id);
    } else {
      this.ensureModeAMap(id); // lazy load 本關整張地圖圖，遲到 onLateTexture 補貼
      if (this.textures.exists(`map-${id}`)) this.mapBg.setTexture(`map-${id}`).setVisible(true);
      else this.mapBg.setVisible(false); // 缺圖露出背景色，不露 __MISSING 棋盤
      for (const [x, y, w, h] of this.currentMap.walls) {
        const wall = this.add.rectangle(x + w / 2, y + h / 2, w, h, 0x000000, 0);
        this.physics.add.existing(wall, true);
        this.wallGroup.add(wall);
      }
      this.currentMap.obstacles.forEach((o, i) => {
        // 有原版木箱圖就用 core-crate 原尺寸 34x59 不拉伸（用戶定案），
        // 沒有就用共用占位圖 obstacle-placeholder
        const obstacleKey = `obstacle-${id}-${i + 1}`;
        const useCrate = this.textures.exists('core-crate');
        const ob = this.obstacleGroup.create(
          o.x,
          o.y,
          // obstacle_*.png 已停載（BootScene），缺 core-crate 時用共用占位圖
          useCrate ? 'core-crate'
            : this.textures.exists(obstacleKey) ? obstacleKey : 'obstacle-placeholder',
        ) as Phaser.Physics.Arcade.Image;
        ob.setOrigin(0.5, 1).setDepth(o.y);
        ob.setData('latePickup', 'core-crate'); // 占位遲到換圖登記
        ob.refreshBody();
      });
    }

    this.enemies?.clear(true, true);
    this.collectibles?.clear(true, true);
    this.healOrbs?.clear(true, true);
    this.shots?.clear(true, true);
    this.enemyShots?.clear(true, true);
    const inLobby = id === 'lobby';
    if (inLobby) {
      // 模式 A 大廳（level_01.json 缺檔/損壞/watchdog 遲到）：終端機重建
      // 回 core-terminal 圖與固定座標（原版關卡串流曾改其 texture/origin），
      // 並比照串流登記 marker/door meta，updateCollisions 的 touched 判定
      // 與 markerUpdate 開彈窗才有入口，否則進度軟鎖（只能走路/變身）；
      // streamItems 為空不會 despawn，換關既有 clear 路徑清掉 meta
      this.markerLatch.clear(); this.objSeqCounter = 0; // 登記前清，勿登記後抹掉
      this.buildTerminals();
      const heroCode = new Map(
        Object.entries(MISSION_TILE_HERO).map(([c, h]) => [h, Number(c)]),
      );
      for (const a of this.stageAliens()) {
        const t = this.terminals.get(a.id);
        if (!t) continue;
        this.streamMeta.set(`modeA-marker-${a.id}`, {
          code: heroCode.get(a.id) ?? TILE.MISSION_01,
          x: t.x, y: t.y, heroId: a.id, seq: 90000 + this.objSeqCounter++,
        });
        this.markerLatch.set(a.id, { state: 'idle', touched: false });
      }
      const [doorX, doorY] = this.currentMap.exit;
      this.streamMeta.set('modeA-boss-door', {
        code: TILE.MISSION_BOSS, x: doorX, y: doorY, seq: 90000 + this.objSeqCounter++,
      });
      const allDone = this.stageAliens().every((a) => this.completed.has(a.id));
      const doorKey = allDone ? 'obj-boss_door_02' : 'obj-boss_door_01';
      if (this.textures.exists(doorKey)) {
        const doorReg = BREAKABLE_REG[doorKey];
        this.levelObjects.push(
          this.add.image(doorX, doorY - 24, doorKey)
            .setOrigin(doorReg[0], doorReg[1]).setDepth(doorY),
        );
      }
    } else {
      for (const t of this.terminals.values()) {
        t.setOrigin(0.5, 1).setVisible(false).setActive(false);
      }
      this.terminalLabels.forEach((t) => t.setVisible(false));
    }
    this.exitMarker
      .setPosition(this.currentMap.exit[0], this.currentMap.exit[1] - 52)
      .setVisible(!inLobby);
    // 出口人孔蓋（core-exit-manhole）：地板層 depth -500，保留 EXIT 文字；
    // 圖未放入時不顯示，維持純文字提示
    if (this.textures.exists('core-exit-manhole')) {
      if (!this.exitManhole) {
        this.exitManhole = this.add
          .image(0, 0, 'core-exit-manhole')
          .setOrigin(0.5, 0.5)
          
          .setDepth(-500);
      }
      this.exitManhole
        .setPosition(this.currentMap.exit[0], this.currentMap.exit[1])
        .setVisible(!inLobby);
    } else {
      this.exitManhole?.setVisible(false);
    }
    this.levelStartPos = this.currentMap.start;
    // 模式 A 終點：exitPos 須指向 currentMap.exit，否則 updateCollisions 的
    // finish 物件永不登記（stage2 任務/JSON fallback 迷宮集滿勳章也無法完成）
    this.exitPos = this.currentMap.exit;
    // 與 loadOriginalLevel 相同重置：findmore 冷卻/首次豁免、marker latch、
    // 串流登記不可跨模式 A 任務殘留
    this.levelStartFrame = this.logicalFrame(); // backdate 第127輪（resync 翻轉碰撞步 loadMap）
    this.bossDoorMsgAt = 0;
    this.findMoreMsgAt = 0;
    // markerLatch/streamMeta 已於上方模式 A 大廳登記，不可在此 clear 抹掉
    // （原版關卡路徑的 clear 在 loadOriginalLevel 內）；非大廳時清殘留
    if (!inLobby) this.markerLatch.clear();
    this.streamItems = [];
    this.streamState.clear();
    this.streamSeq.clear();
    if (!inLobby) this.objSeqCounter = 0;
    this.pendingCompleteMission = false; this.pendingStartBoss = false;
    this.prevSpawnRect = null;
    this.player.setPosition(this.currentMap.start[0], this.currentMap.start[1]);
    this.player.stopMoving();
    this.snapView(this.currentMap.start[0], this.currentMap.start[1]);
    { // startMusic（INTRO init，1_158.ls；未解鎖時 playBgm 只記曲目）
      // 原版 1_158 startMusic：大廳(levelID=1)=bg3；任務依 tileset factory/micro=bg1、rafters=bg2、sewer=mainfloor
      const theme = this.currentMap.theme;
      this.playBgm(inLobby ? 'music_bg3'
        : theme === 'rafters' ? 'music_bg2'
        : theme === 'sewer' ? 'music_mainfloor' : 'music_bg1');
    }
    this.fadeAllFromBlack(20); // GAMESTATE_INTRO：HUD.fadeAllFromBlack(20)
    this.events.emit('map-changed', id);
    // 測試模式（ENCOUNTER_TEST_MODE）：一進大廳立即觸發遭遇戰；
    // tryStartEncounter 會等彈窗/選單/輸入鎖結束才登場
    if (ENCOUNTER_TEST_MODE && id === 'lobby') this.tryStartEncounter(0, true);
  }

  /**
   * 原版關卡載入（class_Game.loadLevel / spawnObject，1_158.ls）：
   * 世界尺寸 = width*50 x height*50；LAYER_ITEMS 逐格生成任務標記/Boss 門/相撲卡/
   * 能量球/敵人/可破壞物；背景與 edges 由 tile 池依攝影機位置動態繪製（1_92.ls）。
   * 可破壞物照 class_BreakableObject_* 參數生成（health/footprint/hilite/after/音效）。
   */
  private loadOriginalLevel(id: string, level: LevelData): void {
    this.levelStartFrame = this.logicalFrame(); // gameFrame/touchedAt/sumoCardMsgAt 每關歸零（backdate 第127輪）
    this.bossDoorMsgAt = 0;
    this.findMoreMsgAt = 0;
    this.markerLatch.clear();
    this.levelData = level;
    setMinimapLevel(level.levelID); // 畫面外小地圖隨地圖切換（2026-12-24 用戶要求）
    this.navGrid = buildNavigationGrid(level); // class_Scene navigationGrid（1_92.ls）
    this.clearTilemap();
    this.wallGroup.clear(true, true);
    this.obstacleGroup.clear(true, true);
    this.barrels.clear(true, true);
    this.enemies?.clear(true, true);
    this.collectibles?.clear(true, true);
    this.healOrbs?.clear(true, true);
    this.shots?.clear(true, true);
    this.enemyShots?.clear(true, true);
    this.levelObjects.forEach((o) => o.destroy());
    this.levelObjects = [];
    this.streamGroups.forEach((g) => g.forEach((o) => o.destroy()));
    this.streamGroups.clear();
    // streamObjs 含無 physics group 的裝飾物（水下泡泡 1_134.ls），
    // group clear 連帶不到，換關須逐一 destroy，否則殘留下一張地圖
    this.streamObjs.forEach((o) => { if (o.scene) o.destroy(); });
    this.streamObjs.clear();
    this.streamMeta.clear();
    [...this.effectObjs].forEach((o) => o.destroy()); // 複本迭代：destroy 回呼 splice 自己，邊迭代邊刪會跳過半數成孤兒 // unloadLevel 銷毀全部 effects
    this.effectObjs = [];
    this.fxQueue = []; // 舊關 effects/objects 排程一併取消
    this.fxAnimObjs.clear(); // 舊關切幀物件一併除名（凍結期不殘留待 prune）
    this.pendingReveal = []; this.pendingDestroy.clear();
    this.exitPos = null;
    this.tileOriginX = -999;
    this.tileOriginY = -999;
    this.mapBg.setVisible(false);
    // 原版關不用模式 A 整張地圖圖：已入 cache 者移除不跨關常駐
    // 約 7.3MiB/張（遲到抵達者由 onLateTexture 移除，第116輪）
    for (const k of this.textures.getTextureKeys()) {
      if (k.startsWith('map-')) { this.textures.remove(k); mapInFlight.delete(k); }
    }
    this.exitMarker.setVisible(false);
    this.exitManhole?.setVisible(false);

    const worldW = level.width * TILE_SIZE;
    const worldH = level.height * TILE_SIZE;
    this.physics.world.setBounds(0, 0, worldW, worldH);
    this.cameras.main.setBounds(0, 0, worldW, worldH);

    const inLobby = id === 'lobby';
    // 任務標記參與串流 spawn/despawn（1_158.ls spawnObject 分派含四類，
    // 無靜態例外）：終端機先隱藏，標記 spawn 時才定位顯示
    for (const t of this.terminals.values()) t.setVisible(false).setActive(false);
    this.terminalLabels.forEach((t) => t.setVisible(false));

    let start: [number, number] = [TILE_SIZE, TILE_SIZE];
    const breakables = BREAKABLES[level.tileset] ?? {};
    // 串流（1_158.ls:719-773）：敵人/可破壞物/拾取物不全圖生成，登記
    // itemsState 後由 updateStreaming 依 spawnRect 差分 spawn/despawn
    this.streamItems = [];
    this.streamState.clear();
    this.streamObjs.clear();
    this.streamGroups.clear();
    this.streamMeta.clear();
    this.streamSeq.clear();
    this.objSeqCounter = 0;
    this.pendingCompleteMission = false; this.pendingStartBoss = false;
    this.prevSpawnRect = null;
    for (let tx = 1; tx <= level.width; tx++) {
      for (let ty = 1; ty <= level.height; ty++) {
        const code = level.items[tx - 1][ty - 1];
        if (!code) continue;
        const [x, y] = gridToPos(tx, ty);
        if (code === TILE.MAP_START) {
          start = [x, y];
        } else if (code === TILE.MAP_FINISH) {
          this.exitPos = [x, y]; // touched 判定含 isOnScreen，靜態座標不誤觸
          this.streamItems.push({ tx, ty, code });
          this.streamState.set(`${tx},${ty}`, 'default');
        } else if (code >= TILE.MISSION_01 && code <= 11 && inLobby) {
          // 任務標記（class_MissionMarker 1_113.ls，size 60）：串流生成見 spawnStreamItem
          this.streamItems.push({ tx, ty, code });
          this.streamState.set(`${tx},${ty}`, 'default');
        } else if (code === TILE.MISSION_BOSS && inLobby) {
          // Boss 門（class_BossDoor 1_133.ls）：串流生成見 spawnStreamItem
          this.streamItems.push({ tx, ty, code });
          this.streamState.set(`${tx},${ty}`, 'default');
        } else if (code === TILE.MISSION_HOLE) {
          // 洞（class_MissionHole 1_131.ls）：串流生成見 spawnStreamItem
          this.streamItems.push({ tx, ty, code });
          this.streamState.set(`${tx},${ty}`, 'default');
        } else if (code === TILE.PICKUP_SUMOCARD || code === TILE.PICKUP_ENERGY
          || ENEMY_TILE_KIND[code] || breakables[code]) {
          // 串流登記（spawnObject 分派見 spawnStreamItem）；Boss（code 60）
          // 同為串流敵人 tile，生成即 itemsState=VOID（1_158.ls:1159,1305）
          this.streamItems.push({ tx, ty, code });
          this.streamState.set(`${tx},${ty}`, 'default');
        }
      }
    }

    // objects 生成序 = LAYER_ITEMS 掃描序（tx 外層、ty 內層，1_158.ls:748-772）
    this.streamItems.forEach((it, i) => this.streamSeq.set(`${it.tx},${it.ty}`, i));
    this.objSeqCounter = this.streamItems.length;
    this.levelStartPos = start;
    this.player.setPosition(start[0], start[1]);
    this.player.stopMoving();
    this.snapView(start[0], start[1]); // snapView（1_104.ls）
    this.refreshTiles(true);
    // 首幀 update 結尾才 updateStreaming（prevSpawnRect=VOID 全生成，1_158.ls），
    // 生成物件首幀不可見、下一 update 幀顯示
    { // startMusic（INTRO init，1_158.ls；未解鎖時 playBgm 只記曲目）
      // startMusic（1_158.ls）：大廳 bg3；factory/micro bg1、rafters bg2、sewer mainfloor
      this.playBgm(inLobby ? 'music_bg3'
        : level.tileset === 'rafters' ? 'music_bg2'
        : level.tileset === 'sewer' ? 'music_mainfloor' : 'music_bg1');
    }
    this.fadeAllFromBlack(20); // GAMESTATE_INTRO：HUD.fadeAllFromBlack(20)
    this.events.emit('map-changed', id);
    // 測試模式（ENCOUNTER_TEST_MODE）：一進大廳立即觸發遭遇戰；
    // tryStartEncounter 會等彈窗/選單/輸入鎖結束才登場
    if (ENCOUNTER_TEST_MODE && id === 'lobby') this.tryStartEncounter(0, true);
  }

  /** 依原版 tile 位置生成敵人（參數照 CHAR_*，生成即真影格 ready 首幀） */
  private spawnEnemyAt(kind: EnemyKind, x: number, y: number): void {
    const enemyId = this.stage === 1 ? 'dnalien' : 'aggrebot';
    // 生成即用真影格 ready 首幀原尺寸（原版關卡路徑不經占位拉伸），缺幀才占位
    const readySeq = ACTION_SEQUENCES[kind].ready;
    const readyFrame = readySeq ? expandActionSeq(readySeq, 1)[0] : '';
    const useReal = !!readyFrame && this.textures.exists(readyFrame);
    const key = useReal ? readyFrame : resolveStateTextureKey(this.textures, enemyId, 'default');
    const e = this.enemies.create(x, y, key) as Enemy;
    e.setOrigin(0.5, 1).setCollideWorldBounds(true).setDepth(y);
    if (!useReal) e.setDisplaySize(84 * e.frame.width / e.frame.height, 84); // 占位等比（missing-placeholder 亦不拉伸）
    const prm = ENEMY_PARAMS[kind];
    e.hp = prm.health; e.maxHp = prm.health;
    e.charSpeed = prm.speed; e.charPower = prm.power;
    e.charRange = prm.range; e.charSize = prm.size;
    e.atkCd = 0;
    e.setData('kind', kind);
    e.setData('placeholderId', enemyId);
    if (Phaser.Math.Between(1, 2) === 1) e.setFlipX(true); // spawnEnemy 50% 朝左（1_158.ls:1282）
    if (useReal) this.setFrameOrigin(e); // reg origin（含 flipX 鏡像）
    this.initEnemyAI(e); // AI 於進入 spawnRect 時建立，初始延遲 3~24f 自此起算
    e.setVisible(false).setData('pendingSpawn', true); // 生成幀不 update/不顯示，影子照常
    this.attachShadow(e, prm.size * 2); // class_Character：影子寬=CHAR_SIZE*2
  }

  /**
   * 串流生成/銷毀（class_Game.update 1_158.ls:719-773 + spawnObject
   * 1113-1172 / despawnObject 1174-1176）：spawnRect = drawRect（14x10，
   * 左上 tile = tileOrigin+1）inflate(4,4) = 22x18 tile；與 prevSpawnRect
   * 差分，新進入 spawn、離開 despawn（kill）。無間隔、無上限。
   * 敵人生成即 itemsState=VOID（spawnEnemy 1_158.ls:1305）：永不 despawn、
   * 永不重生。可破壞物未破 despawn 後重生血量全滿；persistent 已破以
   * after 圖重生並重新 markFootprint。拾取物未撿 despawn/respawn，
   * 已撿 VOID。任務標記/Boss 門/終點/洞同走串流（spawnObject 分派
   * 1_158.ls:1115-1144，itemsState 永遠 STATE_DEFAULT、重生不還原狀態）：
   * 標記/洞 spawn mark、despawn unmark footprint；Boss 門重生 touchedAt
   * 歸 0（冷卻清除）；終點冷卻在 game 層（sumoCardMsgAt）不受影響。
   */
  private updateStreaming(): void {
    const level = this.levelData;
    if (!level || !this.streamItems.length) return;
    const rect = {
      l: this.tileOriginX + 1 - 4, t: this.tileOriginY + 1 - 4,
      r: this.tileOriginX + 14 + 4, b: this.tileOriginY + 10 + 4,
    };
    const prev = this.prevSpawnRect;
    if (prev && prev.l === rect.l && prev.t === rect.t
      && prev.r === rect.r && prev.b === rect.b) return;
    for (const it of this.streamItems) {
      const key = `${it.tx},${it.ty}`;
      const st = this.streamState.get(key);
      if (!st || st === 'void') continue;
      const inRect = it.tx >= rect.l && it.tx <= rect.r && it.ty >= rect.t && it.ty <= rect.b;
      const inPrev = !!prev && it.tx >= prev.l && it.tx <= prev.r
        && it.ty >= prev.t && it.ty <= prev.b;
      if (inRect === inPrev) continue;
      if (inRect) this.spawnStreamItem(it.tx, it.ty, it.code, st);
      else {
        // despawn 延遲：保留可見與 footprint、標記不可互動，下一個
        // !popup update 開頭才 kill（1_158.ls:303-310,1174-1176）
        this.pendingDestroy.add(key);
        const o = this.streamObjs.get(key) as Phaser.GameObjects.Image | undefined;
        o?.setData('pendingDestroy', true);
        const meta = this.streamMeta.get(key);
        if (meta?.heroId) this.terminals.get(meta.heroId)?.setData('pendingDestroy', true);
      }
    }
    this.prevSpawnRect = rect;
  }

  private despawnStreamItem(key: string): void {
    const meta = this.streamMeta.get(key);
    if (meta) {
      this.streamMeta.delete(key);
      // removeObject unmarkFootprint（1_158.ls:1403-1407）；Boss 門/終點
      // footprint rect(0,0,0,0) 不擋路、不需解除
      if (this.navGrid && meta.code >= TILE.MISSION_01 && meta.code <= 11) {
        markFootprint(this.navGrid, meta.x, meta.y, [-2, -1, 2, 1], -1);
      } else if (this.navGrid && meta.code === TILE.MISSION_HOLE) {
        markFootprint(this.navGrid, meta.x, meta.y, [-2, -2, 2, 2], -1);
      }
      if (meta.heroId) {
        // 標記 despawn：新實例 objectState=IDLE（1_113.ls），popup 重新武裝；
        // 終端機跨關重用，隱藏/停用而非 destroy
        this.markerLatch.delete(meta.heroId);
        this.terminals.get(meta.heroId)?.setVisible(false).setActive(false);
      }
      this.streamGroups.get(key)?.forEach((o) => o.destroy());
      this.streamGroups.delete(key);
      return;
    }
    const obj = this.streamObjs.get(key);
    if (!obj) return;
    this.streamObjs.delete(key);
    const b = obj as Breakable;
    if (b.def && this.navGrid) {
      // removeObject unmarkFootprint（1_158.ls）；respawn 時重新標記
      markFootprint(this.navGrid, b.baseX, b.baseY - TILE_SIZE / 2, b.def.footprint, -1);
    }
    const shadow = (obj as Phaser.GameObjects.Image).getData?.('shadowImg') as
      Phaser.GameObjects.Image | undefined;
    shadow?.destroy();
    obj.destroy(); // despawnObject: o.kill()（1_158.ls:1175）
  }

  /** 英雄牌靜電 overlay（spawn 與遲到圖補件共用，fx ticker 只註冊一份） */
  private makeMarkerOverlay(x: number, y: number): Phaser.GameObjects.Image {
    const ov = this.add.image(x + 0.5, y - 35.5, 'obj-mission_marker_static_overlay')
      .setOrigin(0.5, 0.5).setDepth(y + 3).setAlpha(0.4);
    // objects 域（fxFrame）：popup/wheel/CHANGE_LEVEL/載入凍結時
    // fxFrame 不推進，alpha 自然停格（1_158.ls updateObjects）
    const fx0 = this.fxFrame;
    const unsub = this.onMainTick(() => {
      if (!ov.active) { unsub(); return; }
      const f = (this.fxFrame - fx0) % 4;
      ov.setAlpha(f % 2 === 0 ? 0.4 : 0.2); // blend 153/204
    });
    return ov;
  }

  /**
   * 串流複合物件遲到圖補件（Boot watchdog）：生成當下缺圖建空 group，
   * 玩家停在 spawnRect 內差分不重觸發、整段缺席。掃 streamMeta
   * （meta 存在即在 spawnRect 內）只補尚缺且圖已抵達的件、冪等；
   * 勿 despawn+respawn（會重置 markerLatch/bossDoorMsgAt/footprint）。
   */
  /**
   * 占位物件遲到換圖（Boot watchdog）：生成當下缺圖以占位圖生成者，
   * 真圖入 cache 後就地換圖，玩家停在 spawnRect 內不必走出再回來
   * despawn/respawn。種類由生成時 latePickup 登記（texture 無法反推
   * 相撲卡/能量球）；可破壞物由 b.def 推導。fx 切幀保相位：
   * 已啟動者 animFx0 不動、重套當幀即換真圖；占位生成未啟動者
   * 以 age = fxFrame - pickupFx0 為起始幀序啟動
   */
  private repairLateStreamPlaceholders(key: string): void {
    const relevant = key.startsWith('obj-card_') || key === 'badge'
      || key.startsWith('energy_') || key === 'core-orb-heal'
      || key === 'core-barrel' || key === 'core-crate'
      || key.startsWith('obj-bubble_') || key.startsWith('obj-');
    if (!relevant) return;
    const replay = (obj: Phaser.GameObjects.Image, kind: FxAnimKind) => {
      if (obj.getData('animKind') === kind) { this.applyFxAnimFrame(obj); return; }
      const age = this.fxFrame - ((obj.getData('pickupFx0') as number) ?? this.fxFrame);
      this.startFxAnim(obj, kind, age);
    };
    for (const grp of [this.collectibles, this.healOrbs]) {
      for (const o of [...(grp?.getChildren() ?? [])]) {
        const obj = o as Phaser.Physics.Arcade.Image;
        if (!obj.active || obj.getData('pickedUp') || obj.getData('pendingDestroy')) continue;
        const sk = obj.getData('streamKey') as string | undefined;
        if (sk && this.streamObjs.get(sk) !== obj) continue; // 已移除登記者不換
        const kind = obj.getData('latePickup') as string | undefined;
        if (kind === 'sumo') {
          if (this.textures.exists('obj-card_01')
            && (obj.texture.key !== 'obj-card_01' || key.startsWith('obj-card_'))) {
            obj.setTexture('obj-card_01').setScale(1).setOrigin(0.5, 0.5);
            replay(obj, 'sumo-card');
          } else if (key === 'badge' && obj.texture.key === 'missing-placeholder') {
            obj.setTexture('badge').setScale(1);
          }
        } else if (kind === 'energy') {
          if (this.textures.exists('energy_01')
            && (obj.texture.key !== 'energy_01' || key.startsWith('energy_'))) {
            obj.setTexture('energy_01').setScale(1).setOrigin(0.5, 0.5);
            replay(obj, 'energy-orb');
          } else if (key === 'core-orb-heal' && obj.texture.key === 'orb-heal') {
            obj.setTexture('core-orb-heal').setScale(1);
          }
        } else if (kind === 'badge' && key === 'badge'
          && obj.texture.key === 'missing-placeholder') {
          obj.setTexture('badge').setScale(1); // origin (0.5,1) 維持不改
        }
      }
    }
    for (const o of [...(this.barrels?.getChildren() ?? [])]) {
      const b = o as Breakable;
      if (!b.active || b.getData('pendingDestroy')) continue;
      if (b.getData('latePickup') === 'core-barrel' && key === 'core-barrel'
        && b.texture.key === 'barrel') {
        b.setTexture('core-barrel').setScale(1).refreshBody();
        continue;
      }
      if (!b.def) continue;
      if (!b.broken && b.def.key === key
        && b.texture.key === 'missing-placeholder') {
        // 清 footprint displaySize 的 scale 殘留是關鍵，否則真圖被拉伸
        b.setTexture(b.def.key).setScale(1);
        this.applyBreakableReg(b);
        b.refreshBody();
      } else if (b.broken && b.def.persistent && b.def.after === key
        && b.getData('keepHidden')) {
        b.setTexture(b.def.after).setScale(1);
        this.applyBreakableReg(b);
        b.setData('keepHidden', false);
        b.setVisible(!b.getData('pendingSpawn'));
        // 不 refreshBody：body 已 disableBody，勿重新啟用
      }
    }
    if (key === 'core-crate') {
      for (const o of [...(this.obstacleGroup?.getChildren() ?? [])]) {
        const ob = o as Phaser.Physics.Arcade.Image;
        if (ob.active && ob.getData('latePickup') === 'core-crate'
          && ob.texture.key !== 'core-crate') {
          ob.setTexture('core-crate').setScale(1).refreshBody();
        }
      }
    }
    // 泡泡缺幀佔幀者：onLateTexture 已重套當幀換真圖，此處不需處理
  }

  /** 外部清檔/他分頁 resync 同 stage：複合物件視覺就地刷新（不重建、
   *  不重置玩家位置）。check 依 completed 增刪、Boss 門換圖不疊門、
   *  模式 A 終端機重套 tint、全完成補預載 win 圖集。資料與解鎖判定
   *  本就讀 this.completed，此處只修視覺 stale 誤導。 */
  private refreshLobbyCompositeVisuals(): void {
    for (const [k, meta] of this.streamMeta) {
      if (this.pendingDestroy.has(k)) continue;
      const { code, x, y } = meta;
      if (code >= TILE.MISSION_01 && code <= 11 && meta.heroId && !k.startsWith('modeA-')) {
        const group = this.streamGroups.get(k);
        if (!group) continue;
        const checkIdx = group.findIndex(
          (o) => (o as Phaser.GameObjects.Image).texture?.key === 'obj-check');
        if (this.completed.has(meta.heroId) && checkIdx < 0
          && this.textures.exists('obj-check')) {
          group.push(this.add.image(x + 1.5, y - 34.5, 'obj-check')
            .setOrigin(0.5, 0.5).setDepth(y + 2).setAlpha(0.65));
        } else if (!this.completed.has(meta.heroId) && checkIdx >= 0) {
          group[checkIdx].destroy(); group.splice(checkIdx, 1);
        }
      } else if (code === TILE.MISSION_BOSS) {
        const allDone = this.stageAliens().every((a) => this.completed.has(a.id));
        const doorKey = allDone ? 'obj-boss_door_02' : 'obj-boss_door_01';
        if (!this.textures.exists(doorKey)) continue;
        const doorReg = BREAKABLE_REG[doorKey];
        if (k === 'modeA-boss-door') {
          const existing = this.levelObjects.find((o) =>
            (o as Phaser.GameObjects.Image).texture?.key?.startsWith('obj-boss_door_')
          ) as Phaser.GameObjects.Image | undefined;
          if (existing) existing.setTexture(doorKey).setOrigin(doorReg[0], doorReg[1]);
          else {
            this.levelObjects.push(this.add.image(x, y - 24, doorKey)
              .setOrigin(doorReg[0], doorReg[1]).setDepth(y));
          }
        } else {
          const group = this.streamGroups.get(k);
          const existing = group?.find((o) =>
            (o as Phaser.GameObjects.Image).texture?.key?.startsWith('obj-boss_door_')
          ) as Phaser.GameObjects.Image | undefined;
          if (existing) existing.setTexture(doorKey).setOrigin(doorReg[0], doorReg[1]);
          else if (group && group.length === 0) {
            group.push(this.add.image(x, y - 24, doorKey)
              .setOrigin(doorReg[0], doorReg[1]).setDepth(y));
          }
        }
      }
    }
    if (!this.levelData) { // 模式 A 終端機 tint 依 completed 重套（原版大廳底座 clearTint 不碰）
      for (const a of this.stageAliens()) {
        this.terminals.get(a.id)?.setTint(
          this.completed.has(a.id) ? 0x4a7a3a : this.isUnlocked(a) ? 0xffffff : 0x555555);
      }
    }
    if (this.stageAliens().every((a) => this.completed.has(a.id))) this.ensureWinFlash();
  }

  private repairLateStreamComposite(key: string): void {
    const relevant = key.startsWith('obj-finish_light_')
      || key.startsWith('obj-mission_marker') || key === 'obj-check'
      || key.startsWith('obj-boss_door_') || key === 'obj-mission_hole';
    if (!relevant) return;
    for (const [k, meta] of this.streamMeta) {
      if (this.pendingDestroy.has(k)) continue;
      const { code, x, y } = meta;
      if (code === TILE.MAP_FINISH) {
        let group = this.streamGroups.get(k);
        if (!group) { group = []; this.streamGroups.set(k, group); }
        if (group.length === 0 && this.textures.exists('obj-finish_light_1')) {
          for (const [dx, dy] of [[-55, -57.5], [55, -57.5], [-55, 57.5], [55, 57.5]] as const) {
            group.push(this.add.sprite(x + dx, y + dy,
              this.textures.exists('obj-finish_light_4')
                ? 'obj-finish_light_4' : 'obj-finish_light_1')
              .setOrigin(10 / 20, 8 / 18).setDepth(-500));
          }
        }
        // 四燈 fx 切幀同步：已啟動者保留 animFx0 相位重套當幀
        // （遲到一張圖不跳回 frame0）；補建/未啟動者以首燈相位啟動
        if (key.startsWith('obj-finish_light_') && group.length) {
          const first = group.find(
            (o) => (o as Phaser.GameObjects.Image).getData?.('animKind') === 'finish-lights',
          ) as Phaser.GameObjects.Image | undefined;
          const age = first
            ? this.fxFrame - ((first.getData('animFx0') as number) ?? this.fxFrame) : 0;
          for (const o of group) {
            const img = o as Phaser.GameObjects.Image;
            if (img.getData('animKind') === 'finish-lights') this.applyFxAnimFrame(img);
            else this.startFxAnim(img, 'finish-lights', age);
          }
        }
      } else if (code >= TILE.MISSION_01 && code <= 11 && meta.heroId) {
        if (k.startsWith('modeA-')) continue; // 模式 A 標記為 terminal 本體、無 group
        let group = this.streamGroups.get(k);
        if (!group) { group = []; this.streamGroups.set(k, group); }
        const have = new Set(group.map(
          (o) => (o as Phaser.GameObjects.Image).texture?.key));
        const markerKey = `obj-mission_marker_${meta.heroId === 'greymatter' ? 'graymatter' : meta.heroId}`;
        if (!have.has(markerKey) && this.textures.exists(markerKey)) {
          group.push(this.add.image(x + 0.5, y - 35.5, markerKey)
            .setOrigin(0.5, 0.5).setDepth(y + 1));
        }
        if (!have.has('obj-check') && this.completed.has(meta.heroId)
          && this.textures.exists('obj-check')) {
          group.push(this.add.image(x + 1.5, y - 34.5, 'obj-check')
            .setOrigin(0.5, 0.5).setDepth(y + 2).setAlpha(0.65));
        }
        // 外部清檔後 completed 翻轉：check 只增不刪會殘留假完成
        if (!this.completed.has(meta.heroId)) {
          for (let i = group.length - 1; i >= 0; i--) {
            if ((group[i] as Phaser.GameObjects.Image).texture?.key === 'obj-check') {
              group[i].destroy(); group.splice(i, 1);
            }
          }
        }
        if (!have.has('obj-mission_marker_static_overlay')
          && this.textures.exists('obj-mission_marker_static_overlay')) {
          group.push(this.makeMarkerOverlay(x, y));
        }
      } else if (code === TILE.MISSION_BOSS) {
        const allDone = this.stageAliens().every((a) => this.completed.has(a.id));
        const doorKey = allDone ? 'obj-boss_door_02' : 'obj-boss_door_01';
        if (!this.textures.exists(doorKey)) continue;
        const doorReg = BREAKABLE_REG[doorKey];
        if (k === 'modeA-boss-door') {
          // 已有任一版本門圖就換圖，勿疊第二扇（resync 翻轉後遲到圖抵達）
          const existing = this.levelObjects.find((o) =>
            (o as Phaser.GameObjects.Image).texture?.key?.startsWith('obj-boss_door_')
          ) as Phaser.GameObjects.Image | undefined;
          if (existing) existing.setTexture(doorKey).setOrigin(doorReg[0], doorReg[1]);
          else {
            this.levelObjects.push(this.add.image(x, y - 24, doorKey)
              .setOrigin(doorReg[0], doorReg[1]).setDepth(y));
          }
        } else {
          let group = this.streamGroups.get(k);
          if (!group) { group = []; this.streamGroups.set(k, group); }
          const existing = group.find((o) =>
            (o as Phaser.GameObjects.Image).texture?.key?.startsWith('obj-boss_door_')
          ) as Phaser.GameObjects.Image | undefined;
          if (existing) existing.setTexture(doorKey).setOrigin(doorReg[0], doorReg[1]);
          else if (group.length === 0) {
            group.push(this.add.image(x, y - 24, doorKey)
              .setOrigin(doorReg[0], doorReg[1]).setDepth(y));
          }
        }
      } else if (code === TILE.MISSION_HOLE) {
        let group = this.streamGroups.get(k);
        if (!group) { group = []; this.streamGroups.set(k, group); }
        if (group.length === 0 && this.textures.exists('obj-mission_hole')) {
          group.push(this.add.image(x, y, 'obj-mission_hole')
            .setOrigin(0.5, 0.5).setDepth(-500));
        }
      }
    }
  }

  /** spawnObject（1_158.ls:1113-1172）分派：拾取物/敵人/可破壞物 */
  private spawnStreamItem(
    tx: number, ty: number, code: number, state: 'default' | 'broken',
  ): void {
    const level = this.levelData!;
    const key = `${tx},${ty}`;
    if (this.pendingDestroy.has(key)) { // 防呆：同 key 待銷毀先執行再生成
      this.pendingDestroy.delete(key);
      this.despawnStreamItem(key);
    }
    const [x, y] = gridToPos(tx, ty);
    if (code === TILE.MAP_FINISH) {
      // class_MissionFinish（1_117.ls）：anim_finish_lights filmLoop 四角
      // 相對中心 (±55, ±57.5)，原尺寸 20x18 不拉伸；spawn 時重播
      this.streamMeta.set(key, { code, x, y, seq: this.streamSeq.get(key) ?? 0 });
      const group: Phaser.GameObjects.GameObject[] = [];
      if (this.textures.exists('obj-finish_light_1')) {
        for (const [dx, dy] of [[-55, -57.5], [55, -57.5], [-55, 57.5], [55, 57.5]] as const) {
          const fl = this.add.sprite(x + dx, y + dy, this.textures.exists('obj-finish_light_4') ? 'obj-finish_light_4' : 'obj-finish_light_1')
            .setOrigin(10 / 20, 8 / 18).setDepth(-500); // finish_light reg (10,8)/20x18
          this.startFxAnim(fl, 'finish-lights');
          group.push(fl);
        }
      }
      this.streamGroups.set(key, group);
      return;
    }
    if (code >= TILE.MISSION_01 && code <= 11) {
      // class_MissionMarker（1_113.ls）：checked 圖建構時依 missionCompleted
      // 選（重生重選）；footprint rect(-2,-1,2,1) addObject markFootprint。
      // filmLoop reg 換算（filmloop-frames.md）：底座 mission_marker 73x100
      // 左上角相對 objPos (-36,-74)（paint offset (0,-24)），英雄牌/overlay
      // 中心 (x+0.5,y-35.5)、check 中心 (x+1.5,y-34.5) alpha 0.65
      const heroId = MISSION_TILE_HERO[code];
      this.streamMeta.set(key, { code, x, y, heroId, seq: this.streamSeq.get(key) ?? 0 });
      this.markerLatch.set(heroId, { state: 'idle', touched: false }); // 新實例 STATE_IDLE（1_113.ls）
      if (this.navGrid) markFootprint(this.navGrid, x, y, [-2, -1, 2, 1], 1);
      const group: Phaser.GameObjects.GameObject[] = [];
      const term = this.terminals.get(heroId);
      const markerKey = `obj-mission_marker_${heroId === 'greymatter' ? 'graymatter' : heroId}`;
      if (term) {
        // 底座缺圖不拿英雄牌充當（會與上方英雄牌重複）、不殘留上一狀態貼圖：
        // 隱藏 term 視覺，body 維持 active 供 touched 判定（安全 fallback）
        const hasBase = this.textures.exists('obj-mission_marker');
        if (hasBase) term.setTexture('obj-mission_marker');
        term.clearTint();
        // origin 使底座左上角落在 (x-36,y-74)，term 座標維持 objPos 供 touched 判定
        term.setData('pendingDestroy', false);
        term.setPosition(x, y).setOrigin(36 / 73, 74 / 100).setDepth(y)
          .setVisible(hasBase).setActive(true).refreshBody();
        if (this.textures.exists(markerKey)) {
          group.push(
            this.add.image(x + 0.5, y - 35.5, markerKey).setOrigin(0.5, 0.5).setDepth(y + 1),
          );
        }
        if (this.completed.has(heroId) && this.textures.exists('obj-check')) {
          group.push(
            this.add.image(x + 1.5, y - 34.5, 'obj-check').setOrigin(0.5, 0.5)
              .setDepth(y + 2).setAlpha(0.65),
          );
        }
        if (this.textures.exists('obj-mission_marker_static_overlay')) {
          group.push(this.makeMarkerOverlay(x, y));
        }
      }
      this.streamGroups.set(key, group);
      return;
    }
    if (code === TILE.MISSION_BOSS) {
      // class_BossDoor（1_133.ls）：門圖建構時依 bossDoorOpen 選（全任務
      // 完成 boss_door_02）、paint offset (0,-24)；touchedAt 為實例欄位，
      // 重生歸 0 等於冷卻清除（gameFrame 早已 >300，碰門立即觸發）
      this.streamMeta.set(key, { code, x, y, seq: this.streamSeq.get(key) ?? 0 });
      this.bossDoorMsgAt = 0;
      const group: Phaser.GameObjects.GameObject[] = [];
      const allDone = this.stageAliens().every((a) => this.completed.has(a.id));
      const doorKey = allDone ? 'obj-boss_door_02' : 'obj-boss_door_01';
      if (this.textures.exists(doorKey)) {
        const doorReg = BREAKABLE_REG[doorKey];
        group.push(this.add.image(x, y - 24, doorKey).setOrigin(doorReg[0], doorReg[1]).setDepth(y));
      }
      this.streamGroups.set(key, group);
      return;
    }
    if (code === TILE.MISSION_HOLE) {
      // class_MissionHole（1_131.ls）：handleCollision 為空，唯一作用
      // footprint rect(-2,-2,2,2) 擋路 + mission_hole 圖（locZ BACKGROUND_EFFECT）
      this.streamMeta.set(key, { code, x, y, seq: this.streamSeq.get(key) ?? 0 });
      if (this.navGrid) markFootprint(this.navGrid, x, y, [-2, -2, 2, 2], 1);
      const group: Phaser.GameObjects.GameObject[] = [];
      if (this.textures.exists('obj-mission_hole')) {
        group.push(this.add.image(x, y, 'obj-mission_hole').setOrigin(0.5, 0.5).setDepth(-500));
      }
      this.streamGroups.set(key, group);
      return;
    }
    if (code === TILE.PICKUP_SUMOCARD) {
      const k = this.textures.exists('obj-card_01') ? 'obj-card_01'
        : this.textures.exists('badge') ? 'badge' : 'missing-placeholder'; // 兩者皆缺不露 __MISSING 棋盤
      const b = this.collectibles.create(x, y, k) as Phaser.Physics.Arcade.Image;
      b.setOrigin(0.5, 0.5).setDepth(y);
      if (k === 'obj-card_01') this.startFxAnim(b, 'sumo-card');
      this.setupPickup(b, x, y);
      this.hidePendingSpawn(b);
      b.setData('streamKey', key);
      b.setData('objSeq', this.streamSeq.get(key) ?? 0);
      b.setData('latePickup', 'sumo'); // 占位遲到換圖登記（texture 無法反推種類）
      (b.body as Phaser.Physics.Arcade.Body).setAllowGravity(false);
      this.streamObjs.set(key, b);
      return;
    }
    if (code === TILE.PICKUP_ENERGY) {
      const k = this.textures.exists('energy_01') ? 'energy_01' : this.coreTexture('orb-heal');
      const orb = this.healOrbs.create(x, y, k) as Phaser.Physics.Arcade.Image;
      orb.setOrigin(0.5, 0.5).setDepth(y);
      this.setupPickup(orb, x, y);
      this.hidePendingSpawn(orb);
      orb.setData('streamKey', key);
      orb.setData('objSeq', this.streamSeq.get(key) ?? 0);
      orb.setData('latePickup', 'energy'); // 占位遲到換圖登記
      if (k === 'energy_01') this.startFxAnim(orb, 'energy-orb');
      (orb.body as Phaser.Physics.Arcade.Body).setAllowGravity(false);
      this.streamObjs.set(key, orb);
      return;
    }
    if (ENEMY_TILE_KIND[code]) {
      // spawnEnemy：生成即 itemsState=VOID，永不 despawn/重生（1_158.ls:1305）
      this.streamState.set(key, 'void');
      if (ENEMY_TILE_KIND[code] === 'boss') this.spawnBossAt(x, y);
      else this.spawnEnemyAt(ENEMY_TILE_KIND[code] as EnemyKind, x, y);
      return;
    }
    const def = (BREAKABLES[level.tileset] ?? {})[code];
    if (!def) return;
    // 缺圖（watchdog 強制完成/檔案未放入）改占位圖生成：footprint 標記、
    // 可破壞判定與 500 分照常（class_BreakableObject 1_242.ls footprint
    // 於 addObject 標記），不整顆跳過造成可穿牆+拿不到分；裝飾泡泡缺圖
    // 無判定需求，維持跳過。遲到圖檔入 cache 後 despawn 重生自動換真圖
    const defKeyMissing = !this.textures.exists(def.key);
    if (defKeyMissing && def.decorative) return;
    if (def.decorative) {
      // class_UnderwaterBubbles（1_134.ls）：80 幀 Looped、random 起始幀、無碰撞
      const bub = this.add.sprite(x, y, def.key).setDepth(y); // depth=baseY y-sort，pos=objPos
      // random 起始幀（1_134.ls random(vis.count)）；逐幀 reg 由 applyFxAnimFrame 套
      this.startFxAnim(bub, 'underwater-bubbles', Phaser.Math.Between(0, 100));
      this.hidePendingSpawn(bub);
      this.streamObjs.set(key, bub);
      return;
    }
    const bx = x + def.offset[0];
    const by = y + TILE_SIZE / 2 + def.offset[1];
    // 有 reg 者 sprite 放原版 pos（bx, by-25）以 reg 為 origin，depth=posY
    // （zSort 500+posY*10）；baseX/baseY 語意不變（判定/footprint 靠它）。
    // 無 reg（map cast）維持腳底 origin 貼 by。
    const reg = BREAKABLE_REG[def.key];
    const b = this.barrels.create(
      bx, reg ? by - TILE_SIZE / 2 : by,
      defKeyMissing ? 'missing-placeholder' : def.key,
    ) as Breakable;
    if (reg) b.setOrigin(reg[0], reg[1]).setDepth(by - TILE_SIZE / 2);
    else b.setOrigin(0.5, 1).setDepth(by);
    if (defKeyMissing) {
      // 占位尺寸依 footprint（半格 25px）近似原物佔地，非拉伸真圖
      b.setDisplaySize(
        Math.max(32, (def.footprint[2] - def.footprint[0]) * (TILE_SIZE / 2)),
        Math.max(32, (def.footprint[3] - def.footprint[1]) * (TILE_SIZE / 2)),
      );
    }
    b.def = def;
    b.hp = def.health; // despawn/respawn 血量全滿（全新實例）
    b.baseX = bx;
    b.baseY = by;
    b.broken = false;
    b.streamKey = key;
    b.setData('objSeq', this.streamSeq.get(key) ?? 0);
    b.refreshBody();
    if (this.navGrid) markFootprint(this.navGrid, bx, by - TILE_SIZE / 2, def.footprint, 1);
    this.hidePendingSpawn(b);
    if (state === 'broken') {
      // setState(#STATE_BROKEN)（1_158.ls:1167-1171）：after 圖、footprint 已重標
      b.broken = true;
      if (def.after && this.textures.exists(def.after)) { b.setTexture(def.after).setScale(1); this.applyBreakableReg(b); }
      else { b.setVisible(false); b.setData('keepHidden', true); } // after 缺圖不留未破圖 stale（安全 fallback），pendingReveal 亦不可顯示
      b.disableBody(false, false); // 同上保留 active（broken 重生語意一致）
    }
    this.streamObjs.set(key, b);
  }

  /** tile 池刷新（class_Scene.updateTiles 1_92.ls）：攝影機左上 tile 改變才重排 */
  private refreshTiles(force = false): void {
    const level = this.levelData;
    if (!level) return;
    const cam = this.cameras.main.worldView;
    const originX = Math.floor(cam.x / TILE_SIZE);
    const originY = Math.floor(cam.y / TILE_SIZE);
    if (!force && originX === this.tileOriginX && originY === this.tileOriginY) return;
    this.tileOriginX = originX;
    this.tileOriginY = originY;
    let i = 0;
    for (let dy = 0; dy < 10; dy++) {
      for (let dx = 0; dx < 14; dx++, i++) {
        const tx = originX + dx; // 0-based 索引
        const ty = originY + dy;
        const bg = this.tilePoolBg[i];
        const edge = this.tilePoolEdge[i];
        if (tx < 0 || ty < 0 || tx >= level.width || ty >= level.height) {
          const hasTile0 = this.textures.exists('tile-game-0');
          bg.setPosition(tx * TILE_SIZE, ty * TILE_SIZE)
            .setDepth(-1000).setVisible(hasTile0);
          if (hasTile0) bg.setTexture('tile-game-0');
          // 地圖外 edge 改顯示 tile_0 且不重置 depth（1_92.ls:281-284 怪癖）
          edge.setPosition(tx * TILE_SIZE, ty * TILE_SIZE).setVisible(hasTile0);
          if (hasTile0) edge.setTexture('tile-game-0');
          continue;
        }
        // MAP_HEIGHT locZ（1_92.ls updateTiles）：height=0 在 BACKGROUND 層；
        // height>0 進 ACTORS 層，z=500+((tileY+height-1)*500)，tileY=ty+1。
        // 本專案 actor depth=腳底 y（原版 500+posY*10），換算 tile depth=(ty+height)*50，
        // 牆面因此能遮擋站在其後（上方）的角色；edge 為 z+1 -> +0.1。
        const h = level.heightMap[tx][ty];
        const tileDepth = h === 0 ? -1000 : (ty + h) * TILE_SIZE;
        const bgCode = level.background[tx][ty];
        const bgKey = bgCode >= 65 ? `tile-${level.tileset}-${bgCode}` : 'tile-game-0';
        const useBgKey = this.textures.exists(bgKey) ? bgKey
          : this.textures.exists('tile-game-0') ? 'tile-game-0' : null;
        if (useBgKey) bg.setTexture(useBgKey);
        bg.setPosition(tx * TILE_SIZE, ty * TILE_SIZE).setDepth(tileDepth)
          .setVisible(!!useBgKey);
        const edgeCode = level.edges[tx][ty];
        const edgeKey = `tile-game-${edgeCode}`;
        if (edgeCode && this.textures.exists(edgeKey)) {
          // edge tile reg 偏移（game cast reg）：tile_18 y+1、tile_19 x+1，其餘 0
          edge.setTexture(edgeKey).setPosition(
            tx * TILE_SIZE + (edgeCode === 19 ? 1 : 0),
            ty * TILE_SIZE + (edgeCode === 18 ? 1 : 0))
            .setDepth(h === 0 ? -999 : tileDepth + 0.1).setVisible(true);
        } else {
          edge.setVisible(false); // tile_40/41/43/46 未匯出，缺圖不崩潰
        }
      }
    }
  }

  /** 玩家 collisionMask：鬼影 PHASE+FLY（1_168.ls）、臭酸怪 FLY（1_191.ls）、其餘 0 */
  private playerPassMask(): number {
    const id = this.player.charId;
    if (id === 'ghostfreak') return PASSABLE_PHASE + PASSABLE_FLY;
    if (id === 'stinkfly') return PASSABLE_FLY;
    return 0;
  }

  /** 模式 B：以 Tiled JSON 建地圖，Ground 地板層 + Walls 碰撞層，圖塊來自 tilesets/<theme>/ */
  private buildTilemap(id: string): void {
    const theme = this.currentMap.theme ?? 'factory';
    this.mapBg.setVisible(false);
    this.tilemap = this.make.tilemap({ key: tiledMapKeyOf(id) });
    // Tiled 裡 tileset 名稱須與 theme 相同（factory / micro / rafters / sewer）
    const tileset = this.tilemap.addTilesetImage(theme, tilesetTextureKey(theme));
    if (!tileset) return;
    const ground = this.tilemap.createLayer('Ground', tileset, 0, 0);
    const walls = this.tilemap.createLayer('Walls', tileset, 0, 0);
    ground?.setDepth(-1000);
    walls?.setDepth(-900);
    if (walls) {
      walls.setCollisionByExclusion([-1]); // Walls 層有圖塊處即碰撞
      this.physics.add.collider(this.player, walls);
      this.physics.add.collider(this.enemies, walls);
      this.physics.add.collider(this.shots, walls, (shot) => shot.destroy());
      this.physics.add.collider(this.enemyShots, walls, (shot) => shot.destroy());
      this.tileLayers.push(walls);
    }
    if (ground) this.tileLayers.push(ground);
  }

  private clearTilemap(): void {
    this.tileLayers.forEach((layer) => layer.destroy());
    this.tileLayers = [];
    this.tilemap?.destroy();
    this.tilemap = null;
  }

  /** 原版座標換算：基準 600x400 → 目前畫布 */
  private ui(x: number, y: number): [number, number] {
    return [(x * this.scale.width) / 600, (y * this.scale.height) / 400];
  }

  /** hud Members.csv Registration Point：Director sprite loc 對準 reg 點，
   *  Phaser origin = reg / 圖尺寸（reg 可在圖外，如 omn_time_1 (25,45)/71x78） */
  private setRegOrigin(img: Phaser.GameObjects.Image, regX: number, regY: number): void {
    const f = this.textures.getFrame(img.texture.key);
    if (f && f.width > 0 && f.height > 0) img.setOrigin(regX / f.width, regY / f.height);
  }

  /** 底部金屬底條+HEALTH 字圖 lazy 補建：Boot watchdog 遲到圖入 cache 後
   *  整場 Game 不再缺席；fg 獨立判定不巢狀在 bg 內（安全 fallback） */
  private ensureHudBand(): void {
    const sx = this.scale.width / 600;
    const sy = this.scale.height / 400;
    const [barX, barY] = this.ui(300, 355);
    // 原版底條：omnitrix_band_bg (reg 300,37) + omnitrix_band_fg (reg 300,22)
    if (!this.hbBandBg && this.textures.exists('omnitrix_band_bg')) {
      this.hbBandBg = this.add.image(barX, barY, 'omnitrix_band_bg')
        .setOrigin(300 / 600, 37 / 74).setScale(sx, sy).setAlpha(0.6) // blend 60（1_73.ls）
        .setScrollFactor(0).setDepth(9100);
    }
    if (!this.hbBandFg && this.textures.exists('omnitrix_band_fg')) {
      this.hbBandFg = this.add.image(barX, (355 / 400) * this.scale.height, 'omnitrix_band_fg')
        .setOrigin(300 / 600, 22 / 43).setScale(sx, sy).setScrollFactor(0).setDepth(9101);
    }
    if (!this.hbHealthText && this.textures.exists('omn_text_health')) {
      const [hx, hy] = this.ui(31, 354); // HEALTH 原版字圖 omn_text_health
      const img = this.add.image(hx, hy, 'omn_text_health').setScrollFactor(0).setDepth(9102);
      this.setRegOrigin(img, 22, 5);
      img.setScale(sx);
      this.hbHealthText = img;
    }
  }

  /**
   * 底部 HUD（class_HUD）：金屬底條與中央 Omnitrix 轉盤同在 (300,355)，
   * HEALTH (31,354)、20 格血條 x=60 起每格間隔 8、y=354，
   * 名稱 (385,354)、分數靠右 (577,354)。
   */
  private buildHealthBar(): void {
    const sx = this.scale.width / 600;
    const sy = this.scale.height / 400;
    const [barX, barY] = this.ui(300, 355);
    this.ensureHudBand();
    this.hbSegments = [];
    for (let i = 0; i < 20; i++) {
      const [x, y] = this.ui(60 + i * 8, 354);
      const seg = this.add
        .image(x, y, this.textures.exists('omn_healthbar_on') ? 'omn_healthbar_on' : 'hb-segment-full')
        .setScale(sx)
        .setScrollFactor(0)
        .setDepth(9102);
      this.setRegOrigin(seg, 8, 8);
      seg.setVisible(this.textures.exists(seg.texture.key)); // 兩圖皆缺不露 __MISSING 棋盤，遲到圖由 onLate 失效 bucket 補繪
      this.hbSegments.push(seg);
    }
    this.dialIcon = this.add
      .image(barX, barY, this.textures.exists('omn_small_ben') ? 'omn_small_ben' : 'hb-watch')
      .setDisplaySize(73 * sx, 73 * sy)
      .setScrollFactor(0)
      .setDepth(9103);
    this.setRegOrigin(this.dialIcon, 36, 36);
    const [nx, ny] = this.ui(385, 354);
    // 名稱原版字圖 omn_text_*（腳本 charName 座標 385,354）
    this.hbName = this.add
      .image(nx, ny, 'omn_text_ben')
      .setScale(sx)
      .setScrollFactor(0)
      .setDepth(9102);
    this.setRegOrigin(this.hbName, 48, 7);
    const [scoreX, scoreY] = this.ui(577, 354);
    // 分數原版數字圖 omn_score_*（class_HUDPoints 1_146.ls）：起點 (577,354)、
    // digitSpacing=12、commaSpacing=9，9 位數字 + 2 個逗號位置固定（由右至左）
    this.scoreDigits = []; this.scoreCommas = [];
    const digitOffsets = [0, -12, -24, -42, -54, -66, -84, -93, -102];
    for (const off of digitOffsets) {
      const d = this.add.image(scoreX + off * sx, scoreY, 'omn_score_0')
        .setScale(sx).setScrollFactor(0).setDepth(9102).setVisible(false);
      this.setRegOrigin(d, 7, 4);
      this.scoreDigits.push(d);
    }
    for (const off of [-33, -75]) {
      const c = this.add.image(scoreX + off * sx, scoreY, 'omn_score_comma')
        .setScale(sx).setScrollFactor(0).setDepth(9102).setVisible(false);
      this.setRegOrigin(c, 6, -1);
      this.scoreCommas.push(c);
    }
  }

  private updateHealthBar(formName: string): void {
    this.ensureHudBand(); // 遲到圖補建（已建時三個 null 檢查即返回）
    // setHealth（1_73.ls:204-219）：h=ceiling(fill*20)，只在 bucket 改變時
    // 重繪；health 初值 10、20 格建置全亮（進關 bucket=10 維持全亮怪癖）
    const filled = this.player.hp <= 0
      ? 0 : Math.ceil((this.player.hp / this.player.maxHp) * 20);
    if (filled !== this.lastHealthBucket) {
      this.lastHealthBucket = filled;
      const onKey = this.textures.exists('omn_healthbar_on') ? 'omn_healthbar_on' : 'hb-segment-full';
      const offKey = this.textures.exists('omn_healthbar_off') ? 'omn_healthbar_off' : 'hb-segment-empty';
      this.hbSegments.forEach((seg, i) => {
        const k = i < filled ? onKey : offKey;
        seg.setVisible(this.textures.exists(k));
        if (this.textures.exists(k) && seg.texture.key !== k) {
          seg.setTexture(k);
          this.setRegOrigin(seg, 8, 8); // fallback 18x26 的 origin 不沿用到真圖 17x17
        }
      });
    }
    const formId = this.player.form ? this.player.form.id : 'ben';
    const nameKey = `omn_text_${formId === 'ripjaw' ? 'ripjaws' : formId}`;
    // 缺目標圖時隱藏，不殘留上一位名稱/錶面（安全 fallback）；可見性在換圖後判定
    // ROTATE/SELECT 名稱由 TransformSystem wheelText 呈現，常駐 hbName 隱藏防雙層（1_147.ls）
    this.hbName.setVisible(!this.transform.nameOverlayActive && this.textures.exists(nameKey));
    if (this.textures.exists(nameKey) && this.hbName.texture.key !== nameKey) {
      this.hbName.setTexture(nameKey);
      this.hbName.setScale(this.scale.width / 600);
      this.setRegOrigin(this.hbName, 48, formId === 'ben' ? 7 : 5);
    }
    // 中央錶盤圖示隨型態切換（原版小錶面 omn_small_*，73x73 原尺寸×比例；
    // 大錶面 omn_large_* 只在按住 X 輪換時由 TransformSystem 顯示）
    const dialKey = this.player.form ? `omn_small_${this.player.form.id}` : 'omn_small_ben';
    // 原版單一 bgOverlay：badge 顯示時常駐小錶面隱藏，不從透明區透出（1_147.ls:66）
    // omn_small 缺圖時 hb-watch fallback 亦顯示（原 visible 只認 omn_small，
    // fallback 建置後下一幀即被隱藏、形同虛設）；真圖遲到自動換上
    const dialShowKey = this.textures.exists(dialKey) ? dialKey
      : this.textures.exists('hb-watch') ? 'hb-watch' : null;
    this.dialIcon.setVisible(!this.transform.badgeVisible && dialShowKey !== null);
    if (dialShowKey && this.dialIcon.texture.key !== dialShowKey) {
      const dialKey2 = dialShowKey;
      this.dialIcon.setTexture(dialKey2);
      this.setRegOrigin(this.dialIcon, 36, 36);
      const frame = this.textures.getFrame(dialKey2);
      const sx = this.scale.width / 600;
      // hb-watch 原圖 96x96、建置時固定縮 73x73 與小錶面同尺寸；
      // 切換時用 frame 原尺寸會使中央錶盤跳成 96px
      if (dialKey2 === 'hb-watch') this.dialIcon.setDisplaySize(73 * sx, 73 * sx);
      else this.dialIcon.setDisplaySize(frame.width * sx, frame.height * sx);
    }
  }

  /**
   * 左上精簡計數（class_HUDPoints）+ 上方 50 格 Boss 血條：
   * 圖示 (46,30)、數字 (56,34)、單位 x10 在 x=92（兩位數移至 108）；
   * BOSS (86,19)、50 格 x=122 起每格間隔 8、y=19，僅 Boss 戰顯示。
   */
  private buildTopHud(): void {
    const sx = this.scale.width / 600;
    // class_HUD（1_73.ls）：大廳 hud_mission_marker_icon (46,30) + missions 數字 (56,34)；
    // 任務關 HUD_SUMO_ICON (46,30) + sumocards 數字 (56,34)；hud_x10 (92,29)，>=10 移至 108。
    // 數字為 class_HUDNumber（1_368.ls）：omn_time_* 原圖、間距 16、左對齊逐位顯示。
    const [ix, iy] = this.ui(46, 30);
    this.countIcon = this.add
      .image(ix, iy, this.textures.exists('hud_mission_marker_icon') ? 'hud_mission_marker_icon' : 'badge')
      .setScale(sx)
      .setScrollFactor(0)
      .setDepth(9100);
    this.setRegOrigin(this.countIcon, 31, 18);
    this.countDigits = [];
    for (let i = 0; i < 3; i++) {
      const [dx, dy] = this.ui(56 + i * 16, 34);
      const digit = this.add.image(dx, dy, 'omn_time_0')
        .setScale(sx).setScrollFactor(0).setDepth(9100).setVisible(false);
      this.setRegOrigin(digit, 1, 12);
      this.countDigits.push(digit);
    }
    const [ux, uy] = this.ui(92, 29);
    this.countUnit = this.add
      .image(ux, uy, 'hud_x10')
      .setScale(sx)
      .setScrollFactor(0)
      .setDepth(9100)
      .setVisible(this.textures.exists('hud_x10'));
    this.setRegOrigin(this.countUnit, 15, 6);
    // Boss 血條（levelID=12 才建）：hud_text_boss (86,19)、50 格 omn_healthbar_on/off
    // x=122 起每格間隔 8、y=19，全部原圖原尺寸
    const [bx, by] = this.ui(86, 19);
    this.bossLabel = this.add
      .image(bx, by, 'hud_text_boss')
      .setScale(sx)
      .setScrollFactor(0)
      .setDepth(9100)
      .setVisible(false);
    this.setRegOrigin(this.bossLabel, 23, 4);
    this.bossSegments = [];
    for (let i = 0; i < 50; i++) {
      const [x, y] = this.ui(122 + i * 8, 19);
      const seg = this.add
        .image(x, y, this.textures.exists('omn_healthbar_on') ? 'omn_healthbar_on' : 'hb-segment-full')
        .setScale(sx)
        .setScrollFactor(0)
        .setDepth(9100)
        .setVisible(false);
      this.setRegOrigin(seg, 8, 8);
      this.bossSegments.push(seg);
    }
  }

  private updateTopHud(): void {
    const sx = this.scale.width / 600;
    // 原版 HUD 依關卡建置：大廳顯示任務完成數、任務關顯示相撲卡數、Boss 關兩者皆無
    const inBoss = this.inBossLevel;
    let num: number;
    // 缺目標圖示時隱藏，不殘留另一種圖示（安全 fallback）
    const iconKey = this.mission ? 'hud_sumo_icon' : 'hud_mission_marker_icon';
    if (this.mission) {
      num = this.badgesGot; // sumoCardCount（awardSumoCard，1_158.ls）
    } else {
      // getMissionCompleteCount：只計本階段名單（stage=2 名單實裝後 completed 含第一階段 id）
      num = this.stageAliens().filter((a) => this.completed.has(a.id)).length;
    }
    if (this.textures.exists(iconKey) && this.countIcon.texture.key !== iconKey) {
      this.countIcon.setTexture(iconKey);
      this.setRegOrigin(this.countIcon, 31, this.mission ? 17 : 18);
    }
    this.countIcon.setVisible(!inBoss && this.textures.exists(iconKey));
    if (this.textures.exists('hud_x10') && this.countUnit.texture.key !== 'hud_x10') {
      this.countUnit.setTexture('hud_x10');
      this.setRegOrigin(this.countUnit, 15, 6);
    }
    this.countUnit.setVisible(!inBoss && this.textures.exists('hud_x10'));
    this.countUnit.setX((num >= 10 ? 108 : 92) * sx); // setMissions/setSumoCards（1_73.ls）
    // class_HUDNumber.updateOverlays：左對齊、無前導零、0 顯示一位
    const str = String(num);
    this.countDigits.forEach((d, i) => {
      const ch = str[i];
      const key = ch ? `omn_time_${ch}` : '';
      d.setVisible(!inBoss && !!ch && this.textures.exists(key));
      if (ch && this.textures.exists(key) && d.texture.key !== key) {
        d.setTexture(key);
        // omn_time_* reg（hud Members.csv）：1->(25,45) 4->(-1,12) 7->(0,16) 其餘 (1,12)
        const reg: [number, number] = ch === '1' ? [25, 45] : ch === '4' ? [-1, 12]
          : ch === '7' ? [0, 16] : [1, 12];
        this.setRegOrigin(d, reg[0], reg[1]);
      }
    });
    // bossActive latch（1_158.ls:471-482）：PLAY 中控制器離開 IDLE 才
    // showBossHealth（含 idle 受擊->WAITING、approach 失敗回 IDLE 不亮）
    if ((this.inBossLevel || this.encounterActive) && this.bossRef?.active && this.bossRef.bossState
      && this.bossRef.bossState !== 'idle'
      && !this.inputLocked() && !this.settlePhase) this.bossBarShown = true;
    const showBoss = this.bossBarShown && (this.inBossLevel || this.encounterActive); (window as any).__bossBar = showBoss; (window as any).__inGame = !this.screenWait && !this.popupAlien;
    if (this.textures.exists('hud_text_boss') && this.bossLabel.texture.key !== 'hud_text_boss') {
      this.bossLabel.setTexture('hud_text_boss');
      this.setRegOrigin(this.bossLabel, 23, 4);
    }
    this.bossLabel.setVisible(showBoss && this.textures.exists('hud_text_boss'));
    // setBossHealth（1_73.ls:222-227）只在 PLAY 呼叫；WIN_GAME 不再更新、
    // 血條凍結在最後 bucket（1_158.ls），Boss 物件銷毀後不歸零
    if (showBoss && this.bossRef?.active
      && !this.inputLocked() && !this.settlePhase) { // setBossHealth 僅 PLAY（1_158.ls:473）
      this.lastBossBucket = this.bossRef.hp <= 0 ? 0
        : Math.ceil((this.bossRef.hp / (this.bossRef.maxHp ?? 1)) * 50);
    }
    const bossFilled = this.lastBossBucket;
    const onKey = this.textures.exists('omn_healthbar_on') ? 'omn_healthbar_on' : 'hb-segment-full';
    const offKey = this.textures.exists('omn_healthbar_off') ? 'omn_healthbar_off' : 'hb-segment-empty';
    this.bossSegments.forEach((seg, i) => {
      const k = i < bossFilled ? onKey : offKey;
      seg.setVisible(showBoss && this.textures.exists(k));
      if (showBoss && this.textures.exists(k) && seg.texture.key !== k) {
        seg.setTexture(k);
        this.setRegOrigin(seg, 8, 8); // 同玩家血條：換圖重套 reg origin
      }
    });
  }

  private onLeftRight(dir: 1 | -1): void {
    if (this.popupAlien) {
      if (!this.popupInfoReady) return; // STATE_OPEN 前 5 幀 listener 未註冊（1_114.ls）
      // moveSelection（1_114.ls）：ACCEPT 時 UP/DOWN/LEFT->CANCEL、RIGHT 不動；
      // CANCEL 時任一方向->ACCEPT（UP/DOWN 以 dir=-1 傳入）
      const next = dir < 0 ? !this.popupAccept : true;
      if (next !== this.popupAccept && !this.popupClosing) {
        this.popupAccept = next;
        this.popupBracket?.setX(this.ui(next ? 377 : 225, 267)[0]);
        audioMgr(this).playSound('b10_menurollover', (0.3) * 100, PRI.LOW); // vol 30

      }
      return;
    }
    // CHANGE_LEVEL 控制器 disabled、載入畫面 Game 銷毀：方向鍵不切輪盤
    // （1_158.ls:428、1_76.ls:161-164）
    if (this.worldFrozen || this.screenWait) return;
    this.transform.onCycle(dir);
  }

  /** mission_popup_anim_in/out filmLoop 逐幀播放（30fps，null=空幀） */
  private playPopupScreenAnim(
    screen: Phaser.GameObjects.Image,
    seq: ReadonlyArray<readonly [string, number] | null>,
    startOffset = 0, // 事件建立（confirmPopup）：首幀錨定下一主幀才上畫面（第149輪，同第148輪 anchorNextFrame）
  ): void {
    // setMember 重播語意：新序列使舊序列的未到幀失效
    const token = ((screen.getData('popupAnimToken') as number) ?? 0) + 1;
    screen.setData('popupAnimToken', token);
    seq.forEach((frame, i) => {
      const apply = () => {
        if (!screen.active || screen.getData('popupAnimToken') !== token) return;
        if (!frame || !this.textures.exists(frame[0])) { screen.setVisible(false); return; } // 缺幀視同空幀，不露 __MISSING（confirmPopup 以 key 找 screen 亦不失效）
        // reg point 照 hud Members.csv：screen_1 (259,11)/_2 (259,58)/_3 (259,145)
        const regY = frame[0].endsWith('_1') ? 11 : frame[0].endsWith('_2') ? 58 : 145;
        screen.setVisible(true).setTexture(frame[0]).setAlpha(frame[1])
          .setOrigin(259 / screen.width, regY / screen.height);
      };
      if (i === 0 && startOffset === 0) apply();
      else this.afterMainFrames(i + startOffset, apply, true, true); // filmLoop main 域（1_114.ls）；noBackdate 逐幀必畫（第144輪）
    });
  }

  /**
   * 任務接取彈窗（class_HUDMissionPopup 1_114.ls，tempo 30fps）：
   * STATE_OPEN 5 幀播 mission_popup_anim_in -> STATE_INFO 顯示 bg/anim/按鈕/bracket
   * -> STATE_CLOSE 播 anim_out，第 4 幀隱藏資訊、第 30 幀 accepted 才 startMission。
   * 座標：bg/screen (300,160)、anim (300,136)、CANCEL (225,267)、ACCEPT (377,267)，
   * 預設 selectionIndex=2（ACCEPT）；Space 確認、Esc 取消。
   * anim_in/out filmLoop 幀序已解析（filmloop-frames.md，各 10f 不循環、停在空幀）：
   * screenOverlay 全程可見（FG+2），INFO 第 5 幀出現後 anim_in 繼續播完；
   * mission_popup_animations（flash）已抽幀接線（flashAnims.ts，各 180f；第140輪 FFDec 重渲染補齊尾段，原截 173/174f）。
   */
  private openMissionPopup(a: AlienDef): void {
    if (this.popupAlien || this.mission || this.inBossLevel) return; // latch 已由 markerUpdate 判定（1_113.ls）
    // 已完成任務可重打（原版 showMissionPopup 無完成封鎖，masteredhero 為首次完成訊息）
    if (!this.isUnlocked(a)) return;
    this.popupAlien = a;
    this.popupFlashFallback = null; this.popupFlashShown = false;
    flashPopupFailedAt.delete(a.id); // 開窗即重試，不等冷卻屆滿
    if (FLASH_POPUP[a.id]) this.ensurePopupFlash(a.id);
    this.playOneShotSfx('b10_messaging_popup', 80, PRI.UNINTERRUPTIBLE, 45); // 1_158.ls
    this.popupAccept = true;
    this.popupClosing = false;
    this.popupInfoReady = false;
    this.pendingUntransform = false; this.popupTransformKey = false;
    this.pendingDeactivate = false; this.pendingWheelRelease = false;
    this.player.stopMoving(true); // showMissionPopup 不動玩家 action（1_158.ls:1604-1629）
    const img = (x: number, y: number, key: string, depth: number) => {
      const [ux, uy] = this.ui(x, y);
      const useKey = this.textures.exists(key) ? key
        : this.textures.exists('missing-placeholder') ? 'missing-placeholder' : key;
      const o = this.add.image(ux, uy, useKey).setScrollFactor(0).setDepth(depth);
      // reg point = (floor(w/2), floor(h/2))（bg 259,145 / btn 71,23 /
      // bracket 71,23，hud Members.csv）；screen 由 playPopupScreenAnim 覆寫
      const f = this.textures.getFrame(useKey);
      if (f && f.width > 0) {
        o.setOrigin(Math.floor(f.width / 2) / f.width, Math.floor(f.height / 2) / f.height);
      }
      this.popupObjs.push(o);
      return o;
    };
    // STATE_OPEN：mission_popup_anim_in filmLoop 10f（ch2 blend0 / ch3 blend127 交替，
    // 第 7、10 幀空幀；screen_1 519x23 -> screen_2 519x117 -> screen_3 519x290）
    // screen 恆建（缺 _1 以占位圖建、playPopupScreenAnim 缺幀隱藏、
    // _2/_3 存在照播；confirmPopup 以 data 找物件播 anim_out）
    const screen = img(300, 160, 'mission_popup_screen_1', 10503);
    screen.setData('popupScreen', true).setVisible(false);
    this.playPopupScreenAnim(screen, POPUP_ANIM_IN);
    // STATE_INFO（第 5 幀，main.frame 域：popup 期間 gameFrame 停；noBackdate 不因開窗當批提早，第144輪）
    this.afterMainFrames(5, () => {
      if (!this.popupAlien || this.popupClosing) return;
      this.popupInfoReady = true; // STATE_INFO init：keyMgr.addListener（1_114.ls）
      let infoBuilt = false;
      const buildInfo = (): void => {
      const first = !infoBuilt; infoBuilt = true;
      const hasObj = (key: string) => this.popupObjs.some(
        (o) => o instanceof Phaser.GameObjects.Image && o.active && o.texture.key === key);
      if (this.textures.exists('mission_popup_bg') && !hasObj('mission_popup_bg')) {
        img(300, 160, 'mission_popup_bg', 10500);
      }
      if (!first) { // 遲到補建只補靜圖缺件（按鈕/bracket 在下方冪等判定）
        // fallthrough 至 popupBtn/bracket 段
      } else {
      // animOverlay (300,136)：mission_popup_animations Flash（495x220，reg (247,110)）
      // INFO 第 2 幀 goToFrame(英雄 label) + play；文字跑完停完整句、左右小玟/英雄動畫 loop 尾段（2026-12-23 用戶）；
      // 圖集缺檔 fallback 英雄圖原尺寸
      const [ax, ay] = this.ui(300, 136);
      this.popupObjs = this.popupObjs.filter((o) => {
        const dup = o instanceof Phaser.GameObjects.Image
          && o.texture.key.startsWith('flash-popup-');
        if (dup) o.destroy();
        return !dup;
      });
      const flash = FLASH_POPUP[a.id]
        ? playFlashAnim(this, ax, ay, `flash-popup-${a.id}`, FLASH_POPUP[a.id],
          { depth: 10501, scrollFactor0: true, delayFrames: 2, loop: true, loopFrom: POPUP_LOOP_FROM[a.id], origin: [247 / 495, 110 / 220],
            driver: this.mainFrameDriver() })
        : null;
      if (flash) { this.popupFlashShown = true; this.popupObjs.push(flash);
}
      else {
        const animKey = a.id === 'diamondhead' && this.textures.exists('diamondhead_r_ready')
          ? 'diamondhead_r_ready'
          : this.textures.exists(`omn_large_${a.id}`) ? `omn_large_${a.id}`
          : resolveStateTextureKey(this.textures, a.id, 'default');
        // 圖集遲到完成時 ensurePopupFlash 會把這張靜圖換成動畫
        this.popupFlashFallback = img(300, 136, animKey, 10501).setVisible(false); // 圖集載入中不閃錶面占位（2026-12-27 用戶回報）
      }
      }
      // 滑鼠按鈕（behavior_popup_CancelButton 1_115 / StartButton 1_116.ls）：
      // hover 手型游標、按下位移 Cancel(0,2)/Start(2,2)、放開才觸發、移出還原
      const popupBtn = (x: number, key: string, dx: number, dy: number, accept: boolean) => {
        if (!this.textures.exists(key)) return;
        const b = img(x, 267, key, 10501);
        const [ox, oy] = [b.x, b.y];
        let clicked = false;
        b.setInteractive({ useHandCursor: true });
        b.once('destroy', () => this.input.setDefaultCursor('default')); // hover 中銷毀不殘留手型
        // beginSprite（1_115/1_116.ls）：按鈕出現時滑鼠已在 rect 內立即手型
        // 游標（Phaser 靜止指標不觸發 pointerover）；銷毀時重置（destroy cursor(0)）
        const ptr = this.input.activePointer;
        if (ptr && b.getBounds().contains(ptr.x, ptr.y)) {
          this.input.setDefaultCursor('pointer');
          // 先移出不觸發 pointerout（不在 _over 內）：pointermove 監看還原游標（第149輪）
          const clearOutside = (p: Phaser.Input.Pointer) => {
            if (!b.getBounds().contains(p.x, p.y)) {
              this.input.setDefaultCursor('default');
              this.input.off('pointermove', clearOutside);
            }
          };
          this.input.on('pointermove', clearOutside);
          b.once('destroy', () => this.input.off('pointermove', clearOutside));
          b.once('pointerout', () => this.input.setDefaultCursor('default'));
          b.once('destroy', () => this.input.setDefaultCursor('default'));
        }
        b
          .on('pointerdown', (p: Phaser.Input.Pointer) => {
            if (p.button !== 0) return; // Director mouseDown 只認左鍵（1_115/1_116.ls）
            clicked = true; b.setPosition(ox + dx, oy + dy);
          })
          .on('pointerout', () => { if (clicked) b.setPosition(ox, oy); })
          .on('pointerover', () => { if (clicked) b.setPosition(ox + dx, oy + dy); })
          .on('pointerup', (p: Phaser.Input.Pointer) => {
            if (p.button !== 0 || !clicked) return;
            clicked = false;
            b.setPosition(ox, oy);
            this.confirmPopup(accept);
          })
          // mouseUpOutSide（1_115/1_116.ls）：拖出按鈕放開只歸零 clicked、不觸發
          .on('pointerupoutside', () => { clicked = false; });
      };
      if (!hasObj('mission_popup_btn_cancel_off')) {
        popupBtn(225, 'mission_popup_btn_cancel_off', 0, 2, false);
      }
      if (!hasObj('mission_popup_btn_accept_off')) {
        popupBtn(377, 'mission_popup_btn_accept_off', 2, 2, true);
      }
      const bracketFirst = ['mission_popup_bracket_1', 'mission_popup_bracket_3',
        'mission_popup_bracket_2'].find((k) => this.textures.exists(k));
      if (bracketFirst && !this.popupBracket?.active) { // any-frame：_1 缺席不整顆無框
        this.popupBracket = img(this.popupAccept ? 377 : 225, 267, bracketFirst, 10502);
        // mission_popup_bracket filmLoop 16f 循環：1(7f)->2(1f)->3(7f)->2(1f)
        let bi = first ? 0 : -1; // addtexture 補建首格少畫 1 幀（第148輪）
        const seq = [
          ...Array(7).fill('mission_popup_bracket_1'), 'mission_popup_bracket_2',
          ...Array(7).fill('mission_popup_bracket_3'), 'mission_popup_bracket_2',
        ];
        const bracket = this.popupBracket; // 捕獲常數：舊 ticker 不驅動重開後的新 bracket
        const unsub = this.onMainTick(() => { // filmLoop main 域，CLOSE 後照跑至銷毀
          if (!bracket?.active) { unsub(); return; }
          bi = (bi + 1) % seq.length;
          if (!this.textures.exists(seq[bi])) return; // 缺幀保留上一幀與其 origin
          bracket.setTexture(seq[bi]);
          // bracket reg 隨幀 (71,23)->(70,22)->(69,21)（hud Members.csv）
          const bf = this.textures.getFrame(seq[bi]);
          if (bf && bf.width > 0) {
            bracket.setOrigin(
              Math.floor(bf.width / 2) / bf.width, Math.floor(bf.height / 2) / bf.height);
          }
        });
      }
      };
      this.popupInfoBuilder = () => {
        if (this.popupAlien === a && this.popupInfoReady && !this.popupClosing) buildInfo();
      };
      buildInfo();
    }, false, true);
  }

  /** button_Start / button_Cancel：STATE_CLOSE，音效 menubuttondown vol 40 */
  private confirmPopup(accept = this.popupAccept): void {
    const a = this.popupAlien;
    if (!a || this.popupClosing || !this.popupInfoReady) return;
    this.popupClosing = true;
    audioMgr(this).playSound('b10_menubuttondown', (0.4) * 100, PRI.LOW);

    // STATE_CLOSE init：screenOverlay.setMember(mission_popup_anim_out) 重播 10f
    // （screen_3 閃爍 5f -> screen_2 -> screen_1，第 3、10 幀空幀）
    const screen = this.popupObjs.find(
      (o) => o instanceof Phaser.GameObjects.Image && o.getData('popupScreen'),
    ) as Phaser.GameObjects.Image | undefined;
    if (screen) { screen.setDepth(10503); this.playPopupScreenAnim(screen, POPUP_ANIM_OUT, 1); } // confirm 為事件呼叫：第0幀立即套用會在 render 前被第1幀覆寫、從未上畫面（第149輪）
    // 動畫第 4 幀隱藏 bg/anim/按鈕/bracket（screenOverlay 不隱藏，照 1_114.ls；
    // 首幀錨定下一主幀，排程 +1 對齊動畫幀序，第149輪）
    this.afterMainFrames(5, () => {
      this.popupObjs.forEach((o) => { if (o !== screen) (o as Phaser.GameObjects.Image).setVisible?.(false); });
    });
    // 首幀後第 30 幀：accepted 才 startMission，done=1（密技跳關 changeLevel 後取消；+1 同上）
    this.afterMainFrames(31, () => {
      this.closeMissionPopup();
      // 彈窗停留期間他分頁清檔（開窗前 resync 已跑完、血統其後才變）：
      // accept 進任務完成時 saveGame delta 以 stale baseline 計，該英雄
      // 完成 id 被吞、白打一關（第123輪）。不進任務、latch 還原 idle，
      // 下一碰撞 markerUpdate 走既有 resync/擋開窗；不強制 resync 避
      // 變身中 stage 翻轉 loadMap 顧慮
      if (accept && (isStaleLineage()
        || (peekDiskStage(this.stage) !== this.stage
          && hasUnincorporatedProgress(this.completed, this.score, this.stage)))) { // 彈窗期 stage 翻轉同理（第125輪）
        const l = this.markerLatch.get(a.id);
        if (l) l.state = 'idle';
        return;
      }
      if (accept) this.startMission(a);
    });
  }

  private closeMissionPopup(silent = false): void {
    // 開窗音 pending 未補播即關窗：移除防關窗後遲到與 dis 順序顛倒（第133輪）
    this.pendingSfx = this.pendingSfx.filter((e) => e.key !== 'b10_messaging_popup');
    if (!silent) this.playOneShotSfx('b10_messaging_popup_dis', 80, PRI.UNINTERRUPTIBLE, 45); // 1_158.ls
    this.popupObjs.forEach((o) => o.destroy());
    this.popupObjs = [];
    this.popupBracket = null;
    this.popupInfoBuilder = null;
    this.popupFlashFallback = null; this.popupFlashShown = false;
    if (this.popupAlien) {
      const l = this.markerLatch.get(this.popupAlien.id);
      if (l) l.state = 'inactive'; // 開窗即 INACTIVE（1_113.ls:101-112）
    }
    this.popupAlien = null;
    this.popupClosing = false;
    this.popupInfoReady = false;
    // popup 期間 X 延遲佇列：關閉後第一幀依序執行（1_158.ls:1659-1677,1766-1799）。
    // afterMainFrames exempt：accept 時 startMission->changeLevel 的 stateSeq
    // 遞增不可取消它，原版 pendingUntransform 正是在 CHANGE_LEVEL 淡出中執行
    // silent（密技跳關唯一呼叫點）不攜帶 X 延遲佇列：accept/cancel 路徑才執行
    const untransform = !silent && this.pendingUntransform;
    const transformKey = !silent && this.popupTransformKey;
    const deactivate = !silent && this.pendingDeactivate;
    const wheelRelease = !silent && this.pendingWheelRelease;
    this.pendingUntransform = false; this.popupTransformKey = false;
    this.pendingDeactivate = false; this.pendingWheelRelease = false;
    if (untransform || transformKey || deactivate || wheelRelease) {
      // 世代 token：佇列執行前密技跳關（prepareForceJump 遞增）即失效，
      // 否則 cancel 佇列因跳關同處 changeLevelPhase 誤走 accept 的
      // forceActivate，ROTATE 殘留進大廳/Boss、X 放開被載入畫面吞掉
      // 輪盤永不放開半軟鎖（第113輪）。新關窗遞增亦使舊佇列失效
      const queueSeq = ++this.popupQueueSeq;
      this.afterMainFrames(1, () => {
        if (queueSeq !== this.popupQueueSeq) return;
        if (untransform) {
          // 同 keydown-X 外星人分支：pending HIT 先消費 age1 再變回；
          // pending DEAD（登記後才致命傷）消費並中止變回
          if (this.pendingPlayerAction) {
            const dead = this.pendingPlayerAction === 'dead';
            this.consumePlayerPending(true);
            if (!dead) this.transform.forceUntransform();
          } else this.transform.forceUntransform();
        }
        if (transformKey) {
          if (this.changeLevelPhase && !this.screenWait) {
            // accept：原版 ACTIVATE 在 popup 內已 setState、age 凍結，CHANGE_LEVEL
            // 淡出 15 幀 HUD.update 照跑 ACTIVATE->ROTATE（switch 音x2、綠光、
            // 大錶面，1_147/1_158.ls:425-441）；關閉後放開 X 非 PLAY 無效、不看
            // xPhysicallyDown。佇列 delayedCall 一幀使整體慢一幀（同 DEACTIVATE/
            // 變回分支既有偏差，F15 跳載入時 ROTATE age8 而非 9）
            this.transform.forceActivate();
          } else if (!this.mission && !this.worldFrozen && !this.screenWait
            && !this.settlePhase && !this.settlingMission) {
            // cancel：X 仍按住開輪盤；關閉至執行間已放開視同 popup 內放開，
            // 播 DEACTIVATE 不開輪盤
            if (this.xPhysicallyDown) this.transform.onXDown(this.time.now);
            else this.transform.playDeactivate();
          }
        }
        if (deactivate) this.transform.playDeactivate();
        // accept/密技路徑 changeLevel 會清輪盤、丟棄即可；cancel 才放開。
        // 關窗前又重按住 X（xPhysicallyDown）保留輪盤，之後放開走正常 onXUp
        if (wheelRelease && !this.xPhysicallyDown && !this.changeLevelPhase
          && !this.screenWait && !this.mission) {
          this.transform.onXUp(this.time.now);
        }
      }, true);
    }
  }
}
