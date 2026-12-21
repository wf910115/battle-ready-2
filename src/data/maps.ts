import mapsJson from './maps.json';

/** 原版 4 大地圖主題（Shockwave 匯出的 tilesets） */
export type MapTheme = 'factory' | 'micro' | 'rafters' | 'sewer';
export const MAP_THEMES: readonly MapTheme[] = ['factory', 'micro', 'rafters', 'sewer'];

/**
 * 地圖定義。素材位置：
 * - 模式 A（向下相容，現行）：public/assets/maps/<地圖資料夾>/
 *   <id>_map.png 整張背景、map.json 起點/終點/牆/勳章位置（<id>_obstacle_*.png 已停載，覆蓋無效）
 * - 模式 B（Tilemap，停用死碼）：ENABLE_TILED_MODE=false，勿啟用。原版 12 關走
 *   levels/level_XX.json + tilesets/<theme>/tile_<n>.png；照舊教學加 tiledMapKey
 *   會讓 fallback 地圖變空白無牆（圖集不存在、collider 未清理），故以旗標全域擋下。
 * 本檔資料由各 map.json 彙總（src/data/maps.json），改位置請同步改對應 map.json。
 */
export interface MapDef {
  id: string;
  kind: 'lobby' | 'maze' | 'boss';
  /** 原版地圖主題：決定 Tilemap 模式用哪套 tileset 圖塊 */
  theme?: MapTheme;
  /**
   * Tiled JSON 的貼圖快取 key（BootScene 以 load.tilemapTiledJSON 載入）。
   * 模式 B 已全域停用（ENABLE_TILED_MODE=false），永遠走模式 A 整張背景圖。
   */
  tiledMapKey?: string;
  background: string;
  start: [number, number];
  exit: [number, number];
  walls: [number, number, number, number][];
  badges: [number, number][];
  obstacles: { x: number; y: number; texture: string }[];
}

/** 模式 B Tiled tilemap 全域停用（死碼守衛，勿改 true；新關卡走 levels JSON） */
export const ENABLE_TILED_MODE = false;

export const MAPS = mapsJson as unknown as Record<string, MapDef>;


export const mapFolder = (id: string) => (id === 'lobby' ? 'lobby' : `${id}_map`);
export const mapTexturePath = (id: string) => `assets/maps/${mapFolder(id)}/${id}_map.png`;

/** tileset 圖塊路徑：public/assets/tilesets/<theme>/<theme>.png（整張圖集） */
export const tilesetTextureKey = (theme: MapTheme) => `tileset-${theme}`;
export const tilesetTexturePath = (theme: MapTheme) => `assets/tilesets/${theme}/${theme}.png`;

/** Tiled JSON 路徑慣例：public/assets/maps/<地圖資料夾>/<id>_tilemap.json */
export const tiledMapKeyOf = (id: string) => `tilemap-${id}`;
export const tiledMapPath = (id: string) => `assets/maps/${mapFolder(id)}/${id}_tilemap.json`;
