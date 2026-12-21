/**
 * 原版 12 關 layout（_level_layout_01~12，1_159~1_163 / 1_265~1_271.ls）。
 * 資料檔：public/assets/levels/level_XX.json（BootScene 載入，key = level-XX）。
 * 關卡對應（class_Level_01~12，1_308~1_319.ls；LEVEL_DEFAULT_CHARS，1_158.ls）：
 *   1 大廳 factory / 2 fourarms factory / 3 greymatter micro / 4 diamondhead rafters
 *   5 ghostfreak sewer / 6 heatblast factory / 7 ripjaw sewer / 8 stinkfly factory
 *   9 upgrade rafters / 10 xlr8 factory / 11 wildmutt sewer / 12 Boss factory
 * 網格為 column-major：layer[x][y]，x=1..width、y=1..height（原版 1-based，
 * 陣列索引 0-based 對應 tile 座標 +1）。TILE_SIZE=50（class_Scene 1_92.ls），
 * gridToPos：(50*x-25, 50*y-25)。
 */
export const TILE_SIZE = 50;

export interface LevelData {
  levelID: number;
  tileset: 'factory' | 'micro' | 'rafters' | 'sewer';
  hero: string;
  width: number;
  height: number;
  /** LAYER_BACKGROUND：tile_65~288（map cast），0 = tile_0 */
  background: number[][];
  /** LAYER_EDGES：tile_17~46（game cast；40/41/43/46 未匯出，見缺檔清單） */
  edges: number[][];
  /** LAYER_ITEMS：見 TILE_* 常數（class_Game 1_158.ls） */
  items: number[][];
  /** MAP_PASSABLE：0 可走 / 35 SOLID / 36 PHASE / 37 AIR */
  passable: number[][];
  visible: number[][];
  heightMap: number[][];
}

/** 專案地圖 id -> 原版 levelID（第二階段新外星人無原版關卡，走舊迷宮 fallback） */
export const LEVEL_BY_MAP: Record<string, number> = {
  lobby: 1,
  fourarms: 2,
  greymatter: 3,
  diamondhead: 4,
  ghostfreak: 5,
  heatblast: 6,
  ripjaw: 7,
  stinkfly: 8,
  upgrade: 9,
  xlr8: 10,
  wildmutt: 11,
  boss_albedo: 12,
};

/** LAYER_ITEMS 代碼（class_Game 1_158.ls TILE_*） */
export const TILE = {
  MISSION_01: 2, // ~ MISSION_10 = 11，依序 fourarms..wildmutt
  MISSION_BOSS: 12,
  MAP_START: 33,
  MAP_FINISH: 34,
  PASSABLE_SOLID: 35,
  PASSABLE_PHASE: 36,
  PASSABLE_AIR: 37,
  PICKUP_SUMOCARD: 49,
  PICKUP_ONEUP: 50,
  PICKUP_ENERGY: 51,
  MISSION_HOLE: 52,
  ENEMY_BUGBOT: 53,
  ENEMY_NOSEBOT: 54,
  ENEMY_LARGE_BUGBOT: 55,
  ENEMY_MINION_1: 56,
  ENEMY_MINION_2: 57,
  ENEMY_MECHBOT: 58,
  ENEMY_FLYING_MECHBOT: 59,
  ENEMY_BOSS: 60,
} as const;

/** 任務標記 tile 2~11 對應英雄（spawnObject，1_158.ls） */
export const MISSION_TILE_HERO: Record<number, string> = {
  2: 'fourarms', 3: 'greymatter', 4: 'diamondhead', 5: 'ghostfreak',
  6: 'heatblast', 7: 'ripjaw', 8: 'stinkfly', 9: 'upgrade',
  10: 'xlr8', 11: 'wildmutt',
};

/** 敵人 tile 53~60 對應種類（spawnObject，1_158.ls） */
export const ENEMY_TILE_KIND: Record<number, string> = {
  53: 'bugbot', 54: 'nosebot', 55: 'largebugbot', 56: 'minion1',
  57: 'minion2', 58: 'mechbot', 59: 'flyingmechbot', 60: 'boss',
};

/**
 * 可破壞物 tile 273~285（class_Level.spawnObject 1_307.ls + 各 class_BreakableObject_*）。
 * 參數照搬：health/points(全500)/footprint(rect，單位=半格25px，markFootprint 1_92.ls)/
 * offset(pos+point)/breakFrames(hilite 或 _2)/afterFrames/persistent/爆炸音效 vol80。
 * 基底行為 class_BreakableObject（1_242.ls）：受擊未破 STATE_SHAKING 7 幀
 * (+3,-3,+3,-3,+2,-2,0)，破壞 awardPoints(500)；非 persistent 消失並依
 * random(100) <= (100-玩家血量%)*0.75 掉能量球；persistent 留 after 圖。
 */
export interface BreakableDef {
  key: string;
  /** 碰撞 size（各子類 size：小物 25.0、大型 50.0；collide/splash/melee 判定用） */
  size: number;
  hilite?: string;
  after?: string;
  health: number;
  footprint: [number, number, number, number];
  offset: [number, number];
  sound: string;
  /** break() 爆炸特效（各子類 1_244~1_332.ls）：object=object_exp_001~012（1_243.ls）、
   *  machine=machine_ex_01~17（1_349.ls）、sumo=machine_ex2_01~17（1_350.ls），皆 posZ40 */
  effect?: 'object' | 'machine' | 'sumo';
  explosive?: boolean;
  persistent?: boolean;
  decorative?: boolean;
}
const small = (
  key: string, hilite: string, sound: string, health = 30,
): BreakableDef => ({
  key, hilite, health, size: 25, footprint: [-1, -1, 1, 1], offset: [0, 0], sound,
  effect: 'object', // 小物子類 break() 皆 class_Effect_ObjectExplosion（1_243.ls）
});
const big = (
  key: string, after: string, health: number,
  footprint: [number, number, number, number], offset: [number, number], sound: string,
  effect: BreakableDef['effect'] = 'machine',
): BreakableDef => ({
  key, after, health, size: 50, footprint, offset, sound, persistent: true, effect,
});
const EXPLOSIVE: BreakableDef = {
  // 1_253.ls：breakFrames 為 _2/_1 交替 26 幀 + hilite/空/hilite，BarrelExplosion，explosion3
  key: 'obj-explosivebarrel_1', hilite: 'obj-explosivebarrel_hilite', health: 30, size: 25,
  footprint: [-1, -1, 1, 1], offset: [0, 0], sound: 'b10_explosion3', explosive: true,
};
export const BREAKABLES: Record<string, Record<number, BreakableDef>> = {
  factory: {
    273: big('obj-factory_machine1_1', 'obj-factory_machine1_2', 100, [-3, -2, 3, 2], [25, 0], 'b10_explosion4'),
    274: big('obj-factory_machine2_1', 'obj-factory_machine2_2', 100, [-3, -2, 3, 2], [25, 0], 'b10_explosion4'),
    275: big('obj-factory_desk1_1', 'obj-factory_desk1_2', 50, [-3, -1, 3, 1], [25, 0], 'b10_explosion1'),
    276: big('obj-factory_desk2_1', 'obj-factory_desk2_2', 50, [-3, -1, 3, 1], [25, 0], 'b10_explosion1'),
    277: big('obj-factory_cabinet1_1', 'obj-factory_cabinet1_2', 50, [-2, -2, 2, 2], [0, 25], 'b10_explosion1'),
    278: big('obj-factory_cabinet2_1', 'obj-factory_cabinet2_2', 50, [-2, -2, 2, 2], [0, 25], 'b10_explosion1'),
    279: big('obj-factory_sumo1_1', 'obj-factory_sumo1_2', 70, [-2, -2, 2, 2], [25, 0], 'b10_explosion4', 'sumo'),
    280: big('obj-factory_sumo2_1', 'obj-factory_sumo2_2', 70, [-2, -2, 2, 2], [25, 0], 'b10_explosion4', 'sumo'),
    281: EXPLOSIVE,
    282: small('obj-bluebarrel', 'obj-barrel_hilite', 'b10_explosion1'),
    283: small('obj-sheetmetalroll', 'obj-sheetmetalroll_hilite', 'b10_explosion2'),
    284: small('obj-cardboardbox', 'obj-box_hilite', 'b10_explosion2'),
    285: small('obj-sumobox', 'obj-sumobox_hilite', 'b10_explosion2'),
  },
  sewer: {
    273: EXPLOSIVE,
    274: small('obj-brownbarrel', 'obj-barrel_hilite', 'b10_explosion1'),
    275: small('obj-stoneblock', 'obj-stoneblock_hilite', 'b10_explosion2'),
    276: small('obj-rustymetalcrate', 'obj-metalcrate_hilite', 'b10_explosion2'),
    277: small('obj-sumobox', 'obj-sumobox_hilite', 'b10_explosion2'),
    // 278 = class_UnderwaterBubbles（非可破壞物，裝飾）
    278: { key: 'obj-bubble_01', health: 0, size: 0, footprint: [0, 0, 0, 0], offset: [0, 0], sound: '', decorative: true },
  },
  rafters: {
    // 273/274 = RaftersBigFan/SmallFan（1_331/1_330.ls）
    273: big('obj-rafter_machine01', 'obj-rafter_machine02', 100, [-3, -2, 3, 2], [25, 25], 'b10_explosion1', 'object'),
    274: big('obj-rafter_machine03', 'obj-rafter_machine04', 50, [-2, -2, 2, 2], [0, 25], 'b10_explosion1', 'object'),
    275: EXPLOSIVE,
    276: small('obj-greenbarrel', 'obj-barrel_hilite', 'b10_explosion1'),
    277: small('obj-metalcrate', 'obj-metalcrate_hilite', 'b10_explosion2'),
    278: small('obj-woodbox', 'obj-box_hilite', 'b10_explosion2'),
    279: small('obj-sumobox', 'obj-sumobox_hilite', 'b10_explosion2'),
  },
  micro: {
    273: small('obj-colacan', 'obj-colacan_hilite', 'b10_explosion1'),
    274: small('obj-coffeemug', 'obj-coffeemug_hilite', 'b10_explosion1'),
    275: small('obj-paperwad1', 'obj-paperwad1_hilite', 'b10_explosion1', 20),
    276: small('obj-paperwad2', 'obj-paperwad2_hilite', 'b10_explosion1', 20),
    277: small('obj-sumostack', 'obj-sumostack_hilite', 'b10_explosion2'),
  },
};

/** tile 座標（1-based）-> 世界座標中心（gridToPos，1_92.ls） */
export const gridToPos = (tx: number, ty: number): [number, number] => [
  TILE_SIZE * tx - TILE_SIZE / 2,
  TILE_SIZE * ty - TILE_SIZE / 2,
];
