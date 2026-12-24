/**
 * 畫面外小地圖（2026-12-24 用戶要求）：遊戲畫布右邊顯示當前地圖的
 * 可走路線圖，進各地圖自動切換，紅點即時標記玩家位置。
 * 路線圖素材 public/assets/minimaps/level_XX.png 由路線圖腳本生成：
 * 綠=可走、藍=飛行區、亮綠點=起點、白點=大廳終端、紫=隱藏入口
 * （只在牆內）；不標終點與卡片，大廳隱藏房間不顯示。
 * meta.json 記錄每張圖在「6px/tile」座標系的裁切原點與尺寸，
 * 玩家世界座標（50px/tile）換算：(x/50*6-minx)/w。
 * 素材缺失時只隱藏面板，不影響遊戲（安全 fallback）。
 */
interface MinimapMeta { minx: number; miny: number; w: number; h: number }
let meta: Record<string, MinimapMeta> | null = null;
let metaLoading = false;
let currentLevel = 0;
let lastX = NaN;
let lastY = NaN;

function els(): { panel: HTMLElement; img: HTMLImageElement; dot: HTMLElement } | null {
  const panel = document.getElementById('minimap');
  const img = document.getElementById('minimap-img') as HTMLImageElement | null;
  const dot = document.getElementById('minimap-dot');
  return panel && img && dot ? { panel, img, dot } : null;
}

function ensureMeta(): void {
  if (meta || metaLoading) return;
  metaLoading = true;
  fetch('assets/minimaps/meta.json')
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then((j) => { meta = j as Record<string, MinimapMeta>; placeDot(lastX, lastY); })
    .catch(() => { /* 缺 meta 只不顯示紅點位置，遊戲照常 */ })
    .finally(() => { metaLoading = false; });
}

function placeDot(x: number, y: number): void {
  const e = els();
  if (!e || !meta || !currentLevel || Number.isNaN(x)) return;
  const m = meta[String(currentLevel)];
  if (!m) return;
  // 隱藏房間不在圖上：玩家在隱藏區時紅點夾在圖邊（入口側），不超出
  const px = Math.min(100, Math.max(0, ((x / 50) * 6 - m.minx) / m.w * 100));
  const py = Math.min(100, Math.max(0, ((y / 50) * 6 - m.miny) / m.h * 100));
  e.dot.style.left = px + '%';
  e.dot.style.top = py + '%';
}

/** 進入地圖時切換小地圖（levelID 1=大廳、2~11=任務、12=Boss） */
export function setMinimapLevel(levelID: number): void {
  const e = els();
  if (!e) return;
  currentLevel = levelID;
  lastX = NaN; lastY = NaN;
  ensureMeta();
  const src = `assets/minimaps/level_${String(levelID).padStart(2, '0')}.png`;
  e.img.onerror = () => { e.panel.style.display = 'none'; };
  e.img.onload = () => { e.panel.style.display = 'flex'; placeDot(lastX, lastY); };
  if (e.img.getAttribute('src') !== src) e.img.src = src;
  else e.panel.style.display = 'flex';
}

/** 每幀更新紅點（位置未變不寫 DOM） */
export function updateMinimap(x: number, y: number): void {
  if (x === lastX && y === lastY) return;
  lastX = x; lastY = y;
  placeDot(x, y);
}

/** 回選單時隱藏 */
export function hideMinimap(): void {
  const e = els();
  if (e) e.panel.style.display = 'none';
  currentLevel = 0;
}
