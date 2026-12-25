import Phaser from 'phaser';
import {
  ALIENS,
  CHARACTER_IDS,
  CHARACTER_STATES,
  SHARED_TEXTURE_CHARS,
  characterTexturePath,
} from '../data/aliens';
import { BEN_FRAME_FILES, DIAMONDHEAD_FRAME_FILES } from '../data/characterProfiles';
import { CHAR_FRAME_FILES } from '../data/actionSequences';
import { EFFECT_FRAME_FILES } from '../data/effectSequences';
import {
  ENABLE_TILED_MODE,
  MAPS,
  MAP_THEMES,
  tiledMapKeyOf,
  tiledMapPath,
  tilesetTextureKey,
  tilesetTexturePath,
  type MapTheme,
} from '../data/maps';

/**
 * core 共用互動元件清單（原版 Shockwave 匯出素材）：
 * 檔案放 public/assets/core/，texture key 一律 `core-` 前綴，
 * 與 GameScene 的 this.coreTexture('<name>') 對應（例 coreTexture('terminal') -> core-terminal）。
 * 安全 Fallback：某張圖尚未放入時，loaderror 只在 Console 警告，
 * GameScene 會自動改用程式生成的占位圖，遊戲照常進入、不崩潰。
 */
const CORE_ASSETS: readonly { key: string; file: string }[] = [
  { key: 'core-terminal', file: 'terminal.png' }, // 任務終端機（原版 191.png）
  { key: 'core-transform-bg', file: 'transform_bg.png' }, // 變身綠光背景（原版 93.png，600x400）
  { key: 'core-barrel', file: 'barrel.png' }, // 紅色炸藥桶（原版 122.png）
  { key: 'core-crate', file: 'crate.png' }, // 木箱（原版 119.png）
  { key: 'core-orb-heal', file: 'orb_heal.png' }, // 補血能量球（原版 178.png）
  { key: 'core-exit-manhole', file: 'exit_manhole.png' }, // 人孔蓋出口（原版 190.png）
  // anim_transform_rays_quick 全腳本無引用，不載入（射線由 anim_transform_bg filmLoop 呈現）
  // 能量球/相撲卡動畫走 game cast energy_01~05/obj-card_01~05（1_258/1_259.ls），core 版影格不載入
];

/**
 * tilesets 圖塊清單：public/assets/tilesets/<theme>/<theme>.png（整張圖集）
 * 把原版匯出的圖集放進對應主題資料夾、檔名改為 <theme>.png 後，
 * 將該主題從註解移入陣列即可載入；未列入的主題不會嘗試載入、不會 404 崩潰。
 */
/** 各主題 background tile 載入範圍（tile_65~上限）：preload 載入與
 * isValidLevel 值域驗證共用，避免寫壞 JSON 含未載入 code 通過驗證 */
const TILE_RANGES: Record<string, [number, number]> = {
  factory: [65, 245], micro: [65, 249], rafters: [65, 204], sewer: [65, 253],
};

const TILESET_THEMES_TO_LOAD: readonly MapTheme[] = [
  // 'factory',
  // 'micro',
  // 'rafters',
  // 'sewer',
];

/**
 * 載入素材：
 * - 地圖（模式 A）：public/assets/maps/<地圖資料夾>/<id>_map.png（obstacle_*.png 已停載）
 * - 地圖（模式 B，停用死碼）：ENABLE_TILED_MODE=false，不載入，勿啟用
 * - core 共用物件：public/assets/core/（見 CORE_ASSETS）
 * - 角色狀態圖：public/assets/characters/<角色名>/<角色名>_<狀態>.png
 *   原版十位走 CHAR_FRAME_FILES 真影格；狀態圖僅作缺幀 fallback
 * - 血量條：public/assets/ui/healthbar/（healthbar.json 設定 20 滴血與圖檔）
 */
/** Boot stall watchdog 強制完成時被丟棄的未載檔案（list 中尚未開始者
 * 可達上千張、inflight ≤32 張 XHR 續跑入 cache）：快照後由 Menu/Game
 * create 背景 re-queue（drainBootPending），遲到圖走既有 onLateTexture/
 * fallback 自癒，不再整場占位圖+模式 A。正常流程恆空、零行為改變 */
interface BootPendingFile {
  type: string; key: string; url: string; config?: unknown;
  queuedAt: number; failedAt: number;
  file?: Phaser.Loader.File; // 本 attempt queue 的 File 物件（loaderror 身分判定）
  borrowedFile?: Phaser.Loader.File; // ensure 並行檔（preExisting）身分，僅判死不誤標 failedAt（第143輪）
  queuedScene?: Phaser.Scene; // queue 該 attempt 的場景（跨場景 shutdown 判定，第125輪）
}
export const bootPending: BootPendingFile[] = [];

/** key 是否仍在 Boot stall 背景補載佇列且非失敗冷卻中（25 秒內
 * 不會抵達者視同永久缺檔，呼叫端維持占位/fallback；第122輪） */
export function isBootPendingActive(key: string): boolean {
  const now = performance.now();
  return bootPending.some((f) => f.key === key
    && !(f.failedAt && now - f.failedAt <= 25000));
}
const bootDrainArmed = new WeakSet<Phaser.Scene>();
// text filecomplete once 的上一 attempt 清理函式（key -> off）：失敗時
// once 永不觸發、重 queue 再疊一個，成功全觸發 parse（冪等僅浪費）；
// 新 attempt 註冊前先 off 舊的，累積上限每 key 一個（第109輪）
const bootTextCleanup = new Map<string, () => void>();

/** 中和已棄 File 的遲到回呼（第128-130輪）：image handler 全拆
 * （blob URL 先 revoke 防洩漏——onload=null 後 Phaser 的
 * revokeObjectURL 永不執行）；HTML5AudioFile（無 WebAudio）data 為
 * Audio[]、無 xhrLoader，逐一拆 handler 並移除 src。locked 路徑
 * （無 WebAudio+觸控）load() 不掛 handler、改 setTimeout(onLoad.bind)
 * 假完成，拆 handler 擋不住已 bind 的 timeout：遲到 onLoad 會把
 * 已移除 src 的 Audio[] addToCache、cache.exists 從此恆真使
 * ensure 永遠 early-return、該曲整 session 永久靜音——Phaser
 * onLoad 首行 `if (this.loaded) return`，loaded=true 是唯一能擋
 * 已 bind timeout 的旗標（事後改寫 onLoad 無效，bind 已捕捉原函式；
 * 第130輪）。evict 與 drain 跨場景 abort 共用，兩路徑行為一致 */
function neutralizeLoaderFileData(f: Phaser.Loader.File): void {
  const data = (f as unknown as { data?: unknown }).data;
  if (Array.isArray(data)) {
    for (const a of data as HTMLAudioElement[]) {
      a.oncanplaythrough = null; a.onerror = null;
      a.removeAttribute('src');
    }
    const ff = f as unknown as Record<string, unknown>;
    ff.loaded = true;
    ff.onLoad = () => { /* evicted */ };
    ff.onError = () => { /* evicted */ };
    ff.onProgress = () => { /* evicted */ };
  } else if (data && typeof data === 'object' && 'onload' in data) {
    const img = data as HTMLImageElement;
    if (img.src?.startsWith('blob:')) URL.revokeObjectURL(img.src);
    img.onload = null; img.onerror = null;
  }
}

/** 同場景 stall 重試前先踢掉掛住的舊 file：Phaser addFile 的 keyExists
 * 檢查 list/inflight/queue，同 type+key 衝突靜默丟棄新檔——不 evict
 * 的「重試」只是刷新 in-flight 時間戳、無新請求，無限假重試循環 */
export function evictLoaderFile(
  load: Phaser.Loader.LoaderPlugin, type: string, key: string): void {
  const l = load as unknown as Record<string,
    Phaser.Structs.Set<Phaser.Loader.File> | undefined>;
  // queue 一併踢（第128輪）：queue 為下載後解碼階段（image blob
  // onload/audio decodeAudioData），皆無 timeout、回呼永不觸發時
  // 檔案永停 queue，keyExists 使每次重試被靜默丟棄成假重試循環
  // （drain/ensure/popup/BGM 全受影響）。呼叫端皆在 25 秒 stall/
  // 冷卻後才 evict，正常即將入 cache 者不誤踢；drain 無條件 evict
  // 誤踢 ensure 新鮮 queue 檔僅多一次下載（onErr 身分判定防誤標）
  for (const setName of ['list', 'inflight', 'queue']) {
    const set = l[setName];
    if (!set) continue;
    for (const f of set.getArray()) {
      if (f.type !== type || f.key !== key) continue;
      f.resetXHR(); // 先拆 onload/onerror，防 abort 後回呼 nextFile
      try { f.xhrLoader?.abort(); } catch { /* 已完成 */ }
      // 中和遲到回呼（第128-130輪，含 HTML5 locked timeout）：
      // queue 解碼遲到完成防重複 addToCache/filecomplete 誤清新 attempt
      neutralizeLoaderFileData(f);
      if (setName === 'queue') {
        // onProcessComplete noop 維持 queue-only：inflight 檔被塞回
        // queue 會卡住 loader complete（第129輪稽核）
        const ff = f as unknown as Record<string, unknown>;
        ff.onProcessComplete = () => { /* evicted */ };
        ff.onProcessError = () => { /* evicted */ };
      }
      set.delete(f);
    }
  }
}

/** 取目前 queue 中 type+key 的 File 物件供 onErr 身分判定：離場
 * shutdown 清 listener 但不 abort XHR，舊 attempt 檔案遲到 error
 * 仍落在同一 loader emitter，新 attempt 的 onErr 只認 key 會誤觸
 * （誤寫冷卻/誤清 in-flight/off 掉自己的 addtexture）。比對 File
 * 物件身分，舊檔 error 直接忽略、繼續等本 attempt 檔案結果 */
export function queuedLoaderFile(
  load: Phaser.Loader.LoaderPlugin, type: string, key: string,
): Phaser.Loader.File | undefined {
  const l = load as unknown as Record<string,
    Phaser.Structs.Set<Phaser.Loader.File> | undefined>;
  for (const setName of ['list', 'inflight', 'queue']) {
    const set = l[setName];
    if (!set) continue;
    for (const f of set.getArray()) {
      if (f.type === type && f.key === key) return f;
    }
  }
  return undefined;
}

/** text -> JSON 安全 parse 進 cache.json（缺檔/HTML fallback 只跳過不
 * 崩潰）；回傳是否成功入 cache。Boot create 與遲到補 parse 共用 */
export function parseBootText(scene: Phaser.Scene, key: string): boolean {
  const raw = scene.cache.text.get(key) as string | undefined;
  if (!raw) return scene.cache.json.exists(key);
  let ok = false;
  try {
    const parsed = JSON.parse(raw);
    // level JSON 形狀驗證：合法 JSON 但層陣列不全（部署截斷/寫壞）
    // 視同缺檔不入 cache，由模式 A fallback 接手，不在遊戲中 throw
    if (!(key.startsWith('level-')
      && !BootScene.isValidLevel(parsed, Number(key.slice(6))))) {
      scene.cache.json.add(key, parsed);
      ok = true;
    }
  } catch { /* 非 JSON 視同缺檔 */ }
  scene.cache.text.remove(key); // parse 後原始字串不再需要（12 關約 1.59MiB）
  return ok;
}

function bootFileCached(scene: Phaser.Scene, f: BootPendingFile): boolean {
  if (f.type === 'audio') return scene.cache.audio.exists(f.key);
  if (f.type === 'text') return scene.cache.json.exists(f.key);
  return scene.textures.exists(f.key); // image / spritesheet
}

/** 背景 re-queue Boot stall 丟棄的檔案：已入 cache 者 prune、text 已
 * 抵達未 parse 者先補 parse；25 秒內剛 queue/剛失敗者跳過（跨場景
 * Menu list 被 shutdown 丟棄者等下次 drain，Game 週期 recheck 涵蓋）。
 * 與 ensure 類同 key 並行時 keyExists 擋後到者、addtexture 照常觸發 */
export function drainBootPending(scene: Phaser.Scene): void {
  if (!bootPending.length) return;
  const now = performance.now();
  for (let i = bootPending.length - 1; i >= 0; i--) {
    const f = bootPending[i];
    if (bootFileCached(scene, f)) { bootPending.splice(i, 1); continue; }
    if (f.type === 'text' && scene.cache.text.exists(f.key)) {
      if (parseBootText(scene, f.key)) { bootPending.splice(i, 1); continue; }
      f.failedAt = now; f.queuedAt = 0; // 內容壞（HTML fallback 等）：冷卻後重抓
    }
  }
  let queued = false;
  for (const f of bootPending) {
    if (f.failedAt && now - f.failedAt <= 25000) continue;
    if (f.queuedAt && now - f.queuedAt <= 25000) {
      // 依 File.state 分流判死（第125/142輪）：LoaderPlugin.shutdown
      // 清 list/inflight/queue+listener 但不 abort XHR——list 檔永不
      // 啟動必死、inflight error handler 已被清。場景為單例重用，
      // queuedScene===scene 不保證 attempt 存活（shutdown 後重入同
      // 場景同樣已死），故不以場景身分分流、純看狀態（比照第141輪
      // flashStillLoading/ensureAudio 判準）：PENDING 且不在目前
      // loader 集合、LOADED(12) 停滯（成功同步進 PROCESSING(14)，
      // 停 12 只剩 HTTP 錯誤或 loader 已 shutdown）、LOADING 且
      // xhrLoader.onload 已清（網路錯誤）皆判死立即接管，不擋滿
      // 25 秒；仍在目前 loader 排隊/下載/解碼者寬限跳過不誤接管
      if (!f.file) {
        // ensure 並行接管中（preExisting）：借用檔身分判死（第143輪，
        // 第141/142輪同型漏網）——原無條件跳過擋滿 25 秒，借用檔
        // 離場解碼失敗（state 16、listener 已被 shutdown 清）時
        // bootPending 不接管。判死落入下方立即 re-queue、不寫
        // failedAt 冷卻（失敗歸 ensure 類冷卻管）；活著才跳過
        const b = f.borrowedFile;
        if (!b) continue;
        const bs = b.state;
        if (bs === 14) continue; // PROCESSING 解碼中
        if (bs === 10 && queuedLoaderFile(scene.load, f.type, f.key) === b) continue;
        if (bs === 11 && b.xhrLoader?.onload) continue; // 不分場景存活（第144輪，同 flashStillLoading/ensureAudio；掛死由 queuedAt 到期接管）
        if (bs === 11) { // 同 own file 判死：殺舊 XHR+中和 handler
          b.resetXHR();
          try { b.xhrLoader?.abort(); } catch { /* 已完成 */ }
          neutralizeLoaderFileData(b);
        }
        f.borrowedFile = undefined; f.queuedAt = 0;
      } else {
      const st = f.file.state;
      if (st === 12 || st === 13 || st === 16) { // LOADED停滯/FAILED/ERRORED：補寫冷卻不重打
        f.failedAt = now; f.queuedAt = 0; f.file = undefined; f.queuedScene = undefined;
        continue;
      }
      if (st === 14) continue; // PROCESSING 解碼中：等入 cache prune
      if (st === 10 && queuedLoaderFile(scene.load, f.type, f.key) === f.file) {
        continue; // 仍在目前 loader list 排隊，活著
      }
      if (st === 11 && f.file.xhrLoader?.onload) continue; // 下載中活著不分場景（第144輪）
      if (st === 11) { // LOADING：殺舊 XHR 再立即 re-queue 防重複下載
        f.file.resetXHR();
        try { f.file.xhrLoader?.abort(); } catch { /* 已完成 */ }
        // HTML5Audio 無 xhrLoader，handler/timeout 仍綁舊 loader：
        // 與 evict 同中和（第130輪），靠下方新 attempt 補齊入 cache
        neutralizeLoaderFileData(f.file);
      }
      // FILE_PENDING(10)/無 file：已死（或 ensure 並行者由下方 preExisting
      // 身分判定接管），落入立即 re-queue
      }
    }
    // 同 key 已被 ensure 排入且已進 queue 階段（下載完處理中）時，
    // Phaser keyExists 靜默丟棄 drain 新檔、queuedLoaderFile 找到的是
    // ensure 的 File；誤登記 f.file 會在該檔 error 時誤標 failedAt
    // 冷卻 25 秒（第123輪）。先捕捉既存檔，登記時比對身分
    const preExisting = queuedLoaderFile(scene.load, f.type, f.key);
    // evict 前先借用存活的 ensure 並行檔（第144輪）：原先 evict 把
    // preExisting 踢掉後 q 永不等於它、borrowedFile 判死分支不可達，
    // 且 ensure 檔被殺重下載、失敗時 ensure 端卡 25 秒。state
    // 10/11/14 存活者借用（queued=true 確保 load.start 啟動 list 中
    // 借用檔）；12/13/16/17/18 落入 evict+自有 queue
    // 同一支舊檔掛死逾 25 秒（state 11 連線掛死/14 解碼回呼永不
    // 觸發）不可再借用續命（第146輪，第144輪回歸）：queuedAt 到期
    // 後 preExisting 正是 f.file/borrowedFile 本人，借用會重置
    // queuedAt、每輪 recheck 無限續命永不 evict。state 10 排隊
    // backlog 合法等待維持借用；身分不同的新鮮 ensure 檔照借
    const sameStale = !!preExisting
      && (preExisting === f.file || preExisting === f.borrowedFile)
      && !!f.queuedAt && now - f.queuedAt > 25000
      && [11, 14].includes(preExisting.state);
    if (preExisting && [10, 11, 14].includes(preExisting.state) && !sameStale) {
      f.file = undefined; f.borrowedFile = preExisting;
      f.queuedScene = scene; f.queuedAt = now; queued = true;
      continue;
    }
    evictLoaderFile(scene.load, f.type, f.key);
    if (f.type === 'image') scene.load.image(f.key, f.url);
    else if (f.type === 'spritesheet') {
      scene.load.spritesheet(f.key, f.url,
        f.config as Phaser.Types.Loader.FileTypes.ImageFrameConfig);
    } else if (f.type === 'audio') scene.load.audio(f.key, f.url);
    else if (f.type === 'text') {
      scene.cache.text.remove(f.key); // 舊壞內容擋 keyExists，先清再重抓
      scene.load.text(f.key, f.url);
      // 遲到 level JSON 下一關 loadMap 重讀 cache.json 自動生效；
      // badge/healthbar config 只在 Game create 讀，遲到者重進 Game 套用
      bootTextCleanup.get(f.key)?.(); // off 上一 attempt 殘留 listener
      // 掛全域 cache.text ADD 而非場景 loader filecomplete（第145輪）：
      // LoaderPlugin.shutdown 清 listener 但不 abort XHR，跨場景完成
      // 照常入 text cache、parse 回呼卻永不觸發，要等 750 主幀
      // recheck 才補 parse，期間接受任務整關走模式 A fallback。
      // ADD 對任何 key 觸發，故以 on+key 比對自清（不可用 once）
      const onTextAdd = (_cache: unknown, key: string): void => {
        if (key !== f.key) return;
        scene.cache.text.events.off('add', onTextAdd);
        bootTextCleanup.delete(f.key);
        if (parseBootText(scene, f.key)) {
          const ix = bootPending.findIndex((x) => x.type === 'text'
            && x.key === f.key);
          if (ix >= 0) bootPending.splice(ix, 1); // 已 parse 入 json，prune
        } else if (bootPending.includes(f)) {
          // 內容壞比照首迴圈寫冷卻（第146輪）：原不寫 failedAt，
          // state 17 不命中判死分支、每輪 recheck 立即 re-queue
          // 無限重抓壞內容（部署缺 level JSON 回 HTML 即永續循環）
          f.failedAt = performance.now(); f.queuedAt = 0;
          f.file = undefined; f.borrowedFile = undefined;
          f.queuedScene = undefined;
        }
      };
      bootTextCleanup.set(f.key,
        () => scene.cache.text.events.off('add', onTextAdd));
      scene.cache.text.events.on('add', onTextAdd);
    } else continue;
    const q = queuedLoaderFile(scene.load, f.type, f.key);
    // q===preExisting：既存檔在 queue 存活、新檔被丟棄，登記 undefined
    // 不誤標，靠 queuedAt 25 秒 recheck（ensure 成功 prune、失敗接管）；
    // preExisting 在 list/inflight 者已被 evict、新檔必為不同物件
    f.file = q && q !== preExisting ? q : undefined;
    // q===preExisting 存借用檔身分供下次 drain 判死（第143輪）；
    // 登記到自有檔時清除
    f.borrowedFile = q && q === preExisting ? preExisting : undefined;
    f.queuedScene = scene;
    f.queuedAt = now;
    queued = true;
  }
  if (!queued) return;
  if (!bootDrainArmed.has(scene)) {
    bootDrainArmed.add(scene);
    // scene 為單例重用、LoaderPlugin.shutdown removeAllListeners：
    // 不在 shutdown 清 WeakSet，第二次進入 loaderror 不再重掛、
    // 失敗檔不寫 failedAt（靠 queuedAt 冷卻延遲重試）。scene events
    // emitter 跨 shutdown 存活，once 守衛可安全登記
    scene.events.once(Phaser.Scenes.Events.SHUTDOWN,
      () => bootDrainArmed.delete(scene));
    scene.load.on('loaderror', (file: Phaser.Loader.File) => {
      // File 物件身分判定（同五處 ensure 第114輪）：只比 type+key
      // 時，舊 attempt 遲到 error 會誤寫新 attempt 的 failedAt/
      // 清 queuedAt（重試延後或重複 queue 解碼），ensure 類同 key
      // 檔案 error 亦誤標 bootPending 條目（第115輪）
      const f = bootPending.find((p) => p.file === file);
      if (f) { f.failedAt = performance.now(); f.queuedAt = 0; f.file = undefined; f.queuedScene = undefined; }
    });
  }
  scene.load.start(); // 載入中呼叫為 no-op，queue 會接續處理新檔
}

export class BootScene extends Phaser.Scene {
  private waitClock = 0;
  private waitFrames = -1; // -1 未啟動；>=0 main.frame 計數（1_98.ls）
  private lastProgressAt = 0; // preload stall watchdog（牆鐘僅防掛住，非遊戲時序）
  private loadStalled = false;
  private stallTimer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    super('Boot');
  }

  update(_time: number, delta: number): void {
    // 載入期間 update 不被呼叫（SceneManager 於 create 後才掛 sceneUpdate），
    // stall watchdog 在 preload 以 setInterval 實作，勿移回此處
    if (this.waitFrames < 0) return;
    this.waitClock = Math.min(this.waitClock + delta, 3 * (1000 / 30)); // MAX_STEPS 3
    while (this.waitClock >= 1000 / 30) {
      this.waitClock -= 1000 / 30;
      if (++this.waitFrames >= 16) { this.waitFrames = -1; this.scene.start('Menu'); return; }
    }
  }

  preload(): void {
    // 載入失敗保護：core 素材（或其他圖檔）尚未放入時只警告、不中斷，
    // 缺圖的 key 不會進 texture cache，GameScene 的 coreTexture() 會 fallback 占位圖。
    // ---- 開頭 preloader（class_Screen_Load 1_98.ls + score LOAD 幀段）：
    // cover (300,200) ch3 滿版、omni_load_01 與 omni_loadbar_01~10 loc (309,346)
    // （與標題 play 錶盤同位）、bars = integer(ratio * 10)（Lingo integer 四捨五入）。
    // cover 須先載入才顯示，故排在載入清單最前、progress 回呼中補上（底層）。
    this.cameras.main.setBackgroundColor('#000000'); this.scale.resize(600,443); // loading 用 PLAY 頁圖、無轉盤（2026-12-26 用戶定）
    const LOADBAR_REG: [number, number, number, number][] = [ // [regX, regY, w, h]
      [-2, 40, 21, 11], [-22, 31, 17, 20], [-34, 11, 7, 23], [-21, -12, 18, 21],
      [-2, -30, 22, 11], [22, -30, 21, 11], [38, -12, 17, 21], [40, 10, 7, 21],
      [38, 32, 17, 21], [23, 40, 22, 12],
    ];
    this.load.image('gui-cover', 'assets/gui/cover.png'); this.load.image('gui-cover2', 'assets/gui/cover2.png');
    this.load.image('gui-omni_load_01', 'assets/gui/omni_load_01.png');
    LOADBAR_REG.forEach((_, i) =>
      this.load.image(`gui-omni_loadbar_${String(i + 1).padStart(2, '0')}`,
        `assets/gui/omni_loadbar_${String(i + 1).padStart(2, '0')}.png`));
    const loadSegs: (Phaser.GameObjects.Image | null)[] = Array(10).fill(null);
    let loadFace: Phaser.GameObjects.Image | null = null;
    let loadCover: Phaser.GameObjects.Image | null = null;
    // class_Screen_Load（1_98.ls）：f=(r-startRatio)/(1-startRatio)，currRatio 只增不減
    let startRatio: number | null = null;
    let currRatio = 0;
    this.lastProgressAt = performance.now();
    // 載入 stall watchdog：Phaser loader 無 timeout，連線掛住（無回應）
    // progress 永不 complete 即永久軟鎖。25 秒無任何 progress 視同缺檔：
    // 強制 loadComplete 走 create，已載入素材照用、缺圖走既有 fallback
    // （安全 fallback）。hidden 期間下載被瀏覽器暫緩、loop 亦 sleep，
    // 該段時間不計入 stall（重設基準），回前景不誤觸發。強制完成前先
    // off progress/loaderror：遲到檔案仍會 addToCache 供後續生成物件
    // 自動恢復，但其 progress 回呼不可往已 shutdown 的 Boot 場景加圖；
    // 遲到的 level/badge/healthbar text 不再 parse（本 session 走模式
    // A/預設值，模式 A 大廳入口已登記可正常遊玩）
    let lastTickAt = performance.now();
    this.stallTimer = setInterval(() => {
      const now = performance.now();
      // hidden 分頁 timer 被節流（可達 1 次/分）：tick 間隔異常大表示
      // 剛被節流/睡眠喚醒，先重置基準不判定，防回前景誤觸強制完成
      if (now - lastTickAt > 2000) this.lastProgressAt = now;
      lastTickAt = now;
      if (document.hidden) { this.lastProgressAt = now; return; }
      if (this.loadStalled || !this.load.isLoading()) return;
      if (now - this.lastProgressAt > 25000) {
        this.loadStalled = true;
        console.warn('[BootScene] 載入逾 25 秒無進展，略過未完成素材繼續');
        this.load.off('progress');
        this.load.off('loaderror');
        // loadComplete 會 clear list/inflight/queue：list 中尚未開始的
        // 檔案（stall 早發生時可達上千張）直接丟棄永不發請求。先快照
        // list+inflight+queue 供 Menu/Game 背景 re-queue（drainBootPending）。
        // queue 是已下載處理中、通常自行入 cache，但 process 失敗
        // （decode error）/掛住者不在快照內即整場缺席——一併納入並給
        // queuedAt=now 的 25 秒寬限，入 cache 者 drain 時 prune、
        // 不重複下載，逾時未入 cache 才重 queue。inflight（尚在下載、
        // 上限約 32 張）同理給寬限，否則 Menu create 立即 re-queue
        // 重複下載同一份（第108輪稽核）
        const sets = this.load as unknown as Record<string,
          Phaser.Structs.Set<Phaser.Loader.File>>;
        for (const setName of ['list', 'inflight', 'queue']) {
          for (const f of sets[setName].getArray()) {
            if (typeof f.url !== 'string') continue;
            bootPending.push({ type: f.type, key: f.key, url: f.url,
              config: f.config, queuedAt: setName === 'list' ? 0 : now,
              failedAt: 0,
              // 跨場景分流用（第125輪）：inflight/queue 檔記 File+場景，
              // Menu drain 可依 state 立即 re-queue/補冷卻；list 檔必死
              // queuedAt=0 本就立即 re-queue，不記
              ...(setName === 'list' ? {} : { file: f, queuedScene: this }) });
          }
        }
        (this.load as unknown as { loadComplete(): void }).loadComplete();
      }
    }, 1000);
    this.load.on('progress', (ratio: number) => {
      this.lastProgressAt = performance.now();
      if (startRatio === null) startRatio = ratio;
      const f = startRatio < 1 ? (ratio - startRatio) / (1 - startRatio) : 1;
      if (f > currRatio) currRatio = f;
      if (!loadCover && (this.textures.exists('gui-cover2')||this.textures.exists('gui-cover'))) {
        loadCover = this.add.image(300, 221, this.textures.exists('gui-cover2')?'gui-cover2':'gui-cover').setDepth(-1);
      }
      if (!loadFace && this.textures.exists('gui-omni_load_01')) {
        loadFace = this.add.image(309, 346, 'gui-omni_load_01').setOrigin(40 / 81, 40 / 81).setVisible(false);
      }
      const bars = Math.round(currRatio * 10); // integer() 四捨五入（1_98.ls）
      LOADBAR_REG.forEach(([rx, ry, w, h], i) => {
        const key = `gui-omni_loadbar_${String(i + 1).padStart(2, '0')}`;
        if (!loadSegs[i] && this.textures.exists(key)) {
          loadSegs[i] = this.add.image(309, 346, key).setOrigin(rx / w, ry / h);
        }
        loadSegs[i]?.setVisible(false);
      });
    });

    this.load.on('loaderror', (file: Phaser.Loader.File) => {
      console.warn(`[BootScene] 素材載入失敗，已略過並使用 fallback：${file.key} (${file.src})`);
    });

    // ---- 地圖模式 A 整張背景圖（map-*，1600x1200）：改 GameScene
    // ensureModeAMap lazy load——Boot 全載 13 張時 preload 期間同時常駐
    // 解碼約 95MiB，正常流程（level JSON 有效）12 張永不顯示、create
    // 再移除只是事後補救。僅模式 A 實際進入該關（JSON 缺檔/損壞、
    // boss_aggregor、stage2）才 queue，遲到由 onLateTexture 補貼。
    // obstacle_*.png 停載：原版 12 關不建 obstacle 物件、模式 A 恆用
    // core-crate，僅 core/crate.png 同時缺檔才會選到；改共用占位圖
    // obstacle-placeholder（create 生成）。檔案保留，覆蓋 obstacle_*.png
    // 不再有效（見 README）

    // ---- 地圖模式 B（停用死碼）：ENABLE_TILED_MODE=false 時不載入圖集/Tiled JSON，
    // maps.json 即使誤加 tiledMapKey 也不會啟用（見 maps.ts 說明，勿改 true） ----
    for (const theme of ENABLE_TILED_MODE ? MAP_THEMES : []) {
      if (TILESET_THEMES_TO_LOAD.includes(theme)) {
        this.load.image(tilesetTextureKey(theme), tilesetTexturePath(theme));
      }
    }
    for (const map of ENABLE_TILED_MODE ? Object.values(MAPS) : []) {
      if (map.tiledMapKey) {
        this.load.tilemapTiledJSON(tiledMapKeyOf(map.id), tiledMapPath(map.id));
      }
    }

    // ---- 小班左右獨立影格（原版 Director 素材）----
    // public/assets/characters/ben/ben_r_* / ben_l_* / ben_swipe / 綠色剪影，
    // key = 檔名去副檔名；缺圖走 loaderror 安全 fallback，不崩潰。
    for (const name of BEN_FRAME_FILES) {
      this.load.image(name, `assets/characters/ben/${name}.png`);
    }
    // 原版外星人影格（鑽石戰神起，逐隻照搬舊版）
    for (const name of DIAMONDHEAD_FRAME_FILES) {
      this.load.image(name, `assets/characters/diamondhead/${name}.png`);
    }
    // 全角色 action 影格預載（actionSequences.ts CHAR_FRAME_FILES）：
    // 用戶把 char_*.cct 匯出 PNG 以 member 名小寫放進 characters/<id>/ 即生效，
    // 未放的缺檔只警告不崩潰（loaderror 安全 fallback）。變體影格同屬本體資料夾。
    const FRAME_FOLDER: Record<string, string> = { greymatterzoom: 'greymatter', ripjawswim: 'ripjaw' };
    for (const [charId, names] of Object.entries(CHAR_FRAME_FILES)) {
      if (charId === 'ben' || charId === 'diamondhead') continue; // 上方已載
      const folder = FRAME_FOLDER[charId] ?? charId;
      for (const name of names) this.load.image(name, `assets/characters/${folder}/${name}.png`);
    }
    // 攻擊/投射命中特效影格預載（effectSequences.ts EFFECT_FRAME_FILES）：
    // 同慣例放 characters/<owner>/ 即生效；ben_swipe/diamondhead 特效
    // 已在上方清單載入，略過避免重複 key。
    for (const [owner, names] of Object.entries(EFFECT_FRAME_FILES)) {
      if (owner === 'ben' || owner === 'diamondhead') continue;
      for (const name of names) this.load.image(name, `assets/characters/${owner}/${name}.png`);
    }

    // Boss 雷射飛行圖/落點爆炸（class_Effect_BossLaser* 1_378~386/1_348.ls）：
    // char_Boss 匯出放 characters/boss/ 即生效，缺檔走 explosionFlash fallback
    for (const name of ['bossbullet_01', 'bossbullet_03', 'bossbullet_04',
      'boss_burst_01', 'boss_burst_02', 'boss_burst_03', 'boss_burst_04',
      'boss_burst_05', 'boss_burst_06', 'boss_burst_07']) {
      this.load.image(name, `assets/characters/boss/${name}.png`);
    }

    // ---- 原版 HUD / 音效（game.cct 匯出，照搬舊版）----
    for (const name of [
      'omn_healthbar_on', 'omn_healthbar_off',
    ]) {
      this.load.image(name, `assets/hud/${name}.png`);
    }
    for (const name of [
      'omn_large_wildmutt',
      'omn_small_wildmutt',
      'omn_green_wildmutt',
      'omn_red_wildmutt',
      'omn_text_wildmutt',
      'omn_large_fourarms',
      'omn_small_fourarms',
      'omn_green_fourarms',
      'omn_red_fourarms',
      'omn_text_fourarms',
      'omn_large_heatblast',
      'omn_small_heatblast',
      'omn_green_heatblast',
      'omn_red_heatblast',
      'omn_text_heatblast',
      'omn_large_xlr8',
      'omn_small_xlr8',
      'omn_green_xlr8',
      'omn_red_xlr8',
      'omn_text_xlr8',
      'omn_large_ghostfreak',
      'omn_small_ghostfreak',
      'omn_green_ghostfreak',
      'omn_red_ghostfreak',
      'omn_text_ghostfreak',
      'omn_large_ripjaw',
      'omn_small_ripjaw',
      'omn_green_ripjaw',
      'omn_red_ripjaw',
      'omn_text_ripjaws',
      'omn_large_stinkfly',
      'omn_small_stinkfly',
      'omn_green_stinkfly',
      'omn_red_stinkfly',
      'omn_text_stinkfly',
      'omn_large_greymatter',
      'omn_small_greymatter',
      'omn_green_greymatter',
      'omn_red_greymatter',
      'omn_text_greymatter',
      'omn_large_diamondhead',
      'omn_small_diamondhead',
      'omn_green_diamondhead',
      'omn_red_diamondhead',
      'omn_text_diamondhead',
      'omn_large_upgrade',
      'omn_small_upgrade',
      'omn_green_upgrade',
      'omn_red_upgrade',
      'omn_text_upgrade',
      'omn_large_lite_open_1',
      'omn_large_lite_open_2',
      'omn_large_lite_open_3',
      'omn_large_lite_open_4',
      'omn_large_lite_open_5',
      'omn_large_lite_open_6',
      'omn_large_lite_open_7',
      'omn_large_lite_open_8',
      'omn_large_lite_open_9',
      'omn_large_lite_open_10',
      'omn_large_lite_select_1',
      'omn_large_lite_select_2',
      'omn_large_lite_select_3',
      'omn_large_lite_select_4',
      'omn_large_lite_select_5',
      'omn_large_lite_select_6',
      'omn_large_lite_select_7',
      'omn_large_lite_select_8',
      'omn_large_lite_select_9',
      'omn_large_lite_select_10',
      'omn_large_transition_1',
      'omn_large_transition_2',
      'omn_large_transition_3',
      'omn_large_transition_4',
      'omn_small_lite_open_1', 'omn_small_lite_open_2', 'omn_small_lite_open_3',
      'omn_small_lite_open_4', 'omn_small_lite_open_5', 'omn_small_lite_open_6',
      'omn_small_lite_open_7', 'omn_small_lite_open_8', 'omn_small_lite_open_9',
      'omn_small_lite_open_10',
      'omn_small_closing_1',
      'omn_small_closing_2',
      'omn_small_closing_3',
      'omn_small_closing_4',
      'omn_small_ben',
      'omn_text_ben',
      'omn_text_health',
      'hud_mission_marker_icon','hud_sumo_icon','hud_x10','hud_text_boss','omnitrix_band_bg',
      'hud_fader_black','water_overlay',
      // 原版死碼不載入（勿誤判漏接補線）：hud_fader_white（1_73.ls 有引用
      // 但 fade*White/gameFader 無可達呼叫，白幕用 mission_popup_screen_*）、
      // b10_game_end（GAMESTATE_LOSE 不可達）、omn_time_colon（clock 永 hide）、
      // bugbot_effect_attack_*（bugbot 用 nosebot 特效、自家 class 未生成）、
      // button_sound_*/pauseScreen/loadbar_*/oneup_*/shadow_square（見 missing-files）；
      // 僅資產註冊未使用亦勿補線：b10_counterfull/b10_insect_goo/
      // b10_mission_unlocking/b10_missiontimeout/b10_text/music_mission_popup、
      // omn_text_lives/woodcrate_hilite/mission_marker_boss/bossbullet_02
      ...Array.from({ length: 10 }, (_, i) => `omn_time_${i}`),
      'omnitrix_band_fg',
      ...Array.from({ length: 10 }, (_, i) => `omn_score_${i}`),
      'omn_score_comma',
    ]) this.load.image(name, `assets/hud/${name}.png`);
    // 任務彈窗原圖（hud cast，class_HUDMissionPopup；anim_in/out filmLoop 與 animations Flash 皆已接線）
    for (const name of [
      'mission_popup_bg', 'mission_popup_screen_1', 'mission_popup_screen_2', 'mission_popup_screen_3',
      'mission_popup_bracket_1', 'mission_popup_bracket_2', 'mission_popup_bracket_3',
      'mission_popup_btn_accept_off', 'mission_popup_btn_cancel_off',
    ]) {
      this.load.image(name, `assets/hud/${name}.png`);
    }
    // HUD 訊息橫幅（class_HUDMessage 1_320.ls：anim_text_* filmLoop 幀序已解析，
    // 見 filmloop-frames.md；white_flash 為滑入/滑出前 3 幀全畫面閃光）
    for (const name of [
      'ready','go','bigGO','awesome','misscomp','mastered','progress','tryagain',
      'missionfail','timeup','bossdefeat','bossunlock','bosslocked','congratulations',
      'continue','findmore','allcomplete', // newhero 原版死碼（僅資產註冊、無 filmLoop/呼叫）停載，檔案保留
      'encounter', // 用戶 2026-12-24 新增偏離原版：Boss 大廳遭遇戰橫幅（字體庫拚字定版切上下半）
      '1of','2of','3of','4of','5of','6of','7of','8of','9of',
    ]) {
      this.load.image(`ingame_${name}_top`, `assets/hud/ingame_${name}_top.png`);
      this.load.image(`ingame_${name}_bottom`, `assets/hud/ingame_${name}_bottom.png`);
    }
    this.load.image('white_flash', 'assets/hud/white_flash.png');
    // game cast 原版素材：變身射線、能量補血球影格（class_PickupItem_Energy 1_259.ls）
    for (let i = 1; i <= 5; i++) {
      this.load.image(`energy_0${i}`, `assets/game/energy_0${i}.png`);
    }
    for (const name of [
      'transform_ray_01', 'transform_ray_02', 'transform_ray_03',
      'transform_ray_04', 'transform_ray_05', 'transform_ray_06',
    ]) {
      this.load.image(name, `assets/game/${name}.png`);
    }
    for (const name of [
      // 任務 BGM 三曲（bg1/bg2/mainfloor，約 2.04MiB）延後 GameScene
      // 背景載入（ensureBgmTrack，bgmPending 遲到補播），Boot 只載
      // 大廳 bg3 與選單/載入畫面 intro
      'music_bg3', 'music_intro',
      'b10_transformation', 'b10_untransformation', 'b10_punch1', 'b10_punch2',
      'b10_item_pickup', 'b10_health_pickup', 'b10_explosion1', 'b10_explosion2',
      'b10_explosion3', 'b10_explosion4', 'b10_taking_damage',
      'b10_omin_switch', 'b10_omin_hero_sel', 'b10_timertick', 'diamondhead_shoot', 'diamondhead_splat',
      'b10_miss_window', 'b10_big_success', 'b10_game_win', 'b10_lose', 'b10_locked_mission',
      'b10_laser1', 'b10_laser2', 'b10_laser3', 'boss_spin', 'miss_low', 'b10_countertick',
      // 死亡動作（各 char dead action reset）/ 任務彈窗開關（1_158.ls show/closeMissionPopup）
      'b10_death', 'b10_messaging_popup', 'b10_messaging_popup_dis',
      // 敵人近戰/死亡（1_57/1_210/1_215/1_220/1_58/1_216.ls）
      'zap_01', 'b10_punch4', 'miss_med', 'bot_electriczap',
      'b10_throw_fireball', 'tt_explosion_1', 'stinkfly_shoot', 'stinkfly_splat',
      // upgrade_hit 音效與同名受擊影格圖 key 相同：Phaser 衝突判定為同 type+同 key，
      // 圖/音分屬 texture/audio cache 可共存、皆正常載入，勿改名（member 名慣例）
      'upgrade_shoot', 'upgrade_hit', 'wildmuttt_attack', 'b10_shark_attack',
    ]) {
      this.load.audio(name, `assets/audio/${name}.wav`);
    }

    // ---- 原版 12 關 layout + tilesets（_level_layout_01~12 / class_Level.getTileSet 1_307.ls） ----
    // tile_1~64 在 game cast（目前匯出 tile_0、tile_17~31；edges 用到的 40/41/43/46 缺檔），
    // tile_65~288 在各 map cast，key = tile-<theme>-<n>。全部原尺寸 50x50，不拉伸。
    // JSON 一律 load.text 後自行 parse（見 create）：Phaser JSONFile parse 失敗
    // 會 throw 卡死 loader，部署環境對缺檔回 index.html（SPA fallback）時
    // 「缺圖不崩」不成立；text 載入失敗/內容非 JSON 皆可安全 fallback
    for (let i = 1; i <= 12; i++) {
      this.load.text(`level-${i}`, `assets/levels/level_${String(i).padStart(2, '0')}.json`);
    }
    this.load.image('tile-game-0', 'assets/game/tile_0.png');
    this.load.image('enemy_bullet_05', 'assets/game/enemy_bullet_05.png'); // class_Projectile_EnemyBullet 1_370.ls
    // 槍口特效 enemy_bullet_01~04（class_Effect_EnemyBulletAttackBurst 1_372.ls）
    // 與命中特效 pink_burst_1~5（class_Effect_EnemyBulletBurst 1_371.ls）
    for (let i = 1; i <= 4; i++) {
      this.load.image(`enemy_bullet_0${i}`, `assets/game/enemy_bullet_0${i}.png`);
    }
    for (let i = 1; i <= 5; i++) {
      this.load.image(`pink_burst_${i}`, `assets/game/pink_burst_${i}.png`);
    }
    for (let n = 17; n <= 31; n++) {
      this.load.image(`tile-game-${n}`, `assets/game/tile_${n}.png`);
    }
    for (const [theme, [lo, hi]] of Object.entries(TILE_RANGES)) {
      for (let n = lo; n <= hi; n++) {
        this.load.image(`tile-${theme}-${n}`, `assets/tilesets/${theme}/tile_${n}.png`);
      }
    }
    // 可破壞物 / 任務標記 / 出口原圖（class_Level.spawnObject 1_307.ls、class_MissionMarker 1_113.ls）
    for (const name of [
      'explosivebarrel_1', 'explosivebarrel_2', 'explosivebarrel_hilite',
      // class_Effect_BarrelExplosion（1_254.ls）：gastank_exp_001~018 共 18 幀
      ...Array.from({ length: 18 }, (_, i) => `gastank_exp_${String(i + 1).padStart(3, '0')}`),
      // 爆炸特效原圖（game cast）：ObjectExplosion object_exp_001~012（1_243.ls）、
      // MachineExplosion machine_ex_01~17（1_349.ls）、SumoDisplayExplosion
      // machine_ex2_01~17（1_350.ls）、SmallRobotExplosion smallrobot_exp_001~013
      // （1_352.ls）、BigRobotExplosion bigrobot_exp_001~014（1_351.ls）
      ...Array.from({ length: 12 }, (_, i) => `object_exp_${String(i + 1).padStart(3, '0')}`),
      ...Array.from({ length: 17 }, (_, i) => `machine_ex_${String(i + 1).padStart(2, '0')}`),
      ...Array.from({ length: 17 }, (_, i) => `machine_ex2_${String(i + 1).padStart(2, '0')}`),
      ...Array.from({ length: 13 }, (_, i) => `smallrobot_exp_${String(i + 1).padStart(3, '0')}`),
      ...Array.from({ length: 14 }, (_, i) => `bigrobot_exp_${String(i + 1).padStart(3, '0')}`),
      'bluebarrel', 'brownbarrel', 'greenbarrel', 'sheetmetalroll', 'sheetmetalroll_hilite',
      'cardboardbox', 'sumobox', 'sumobox_hilite', 'rustymetalcrate', 'metalcrate',
      'metalcrate_hilite', 'barrel_hilite', 'box_hilite', 'woodbox',
      // class_UnderwaterBubbles（1_134.ls）：bubble_01~17 影格
      ...Array.from({ length: 17 }, (_, i) => `bubble_${String(i + 1).padStart(2, '0')}`),
      'mission_hole', 'finish_light_1', 'finish_light_2', 'finish_light_3', 'finish_light_4',
      'card_01', 'card_02', 'card_03', 'card_04', 'card_05', // oneup_1~5 原版不可達（1_257.ls 無 spawn 分支/awardLife 未定義），不載入
      'shadow_round', // shadow_square 原版未使用（影子只用 round），停載檔案保留
      'mission_marker_fourarms', 'mission_marker_graymatter', 'mission_marker_diamondhead',
      'mission_marker_ghostfreak', 'mission_marker_heatblast', 'mission_marker_ripjaw',
      'mission_marker_stinkfly', 'mission_marker_upgrade', 'mission_marker_xlr8',
      'mission_marker_wildmutt',
      // anim_mission_marker_<hero> filmLoop 三層：底座 + 英雄牌 + static_overlay（checked 多 check）
      'mission_marker', 'mission_marker_static_overlay', 'check',
    ]) {
      this.load.image(`obj-${name}`, `assets/game/${name}.png`);
    }
    for (const name of [
      'factory_machine1_1', 'factory_machine1_2', 'factory_machine2_1', 'factory_machine2_2',
      'factory_desk1_1', 'factory_desk1_2', 'factory_desk2_1', 'factory_desk2_2',
      'factory_cabinet1_1', 'factory_cabinet1_2', 'factory_cabinet2_1', 'factory_cabinet2_2',
      'factory_sumo1_1', 'factory_sumo1_2', 'factory_sumo2_1', 'factory_sumo2_2',
      'boss_door_01', 'boss_door_02', // class_BossDoor 用 MAP_FACTORY cast（1_133.ls），非 game cast 版
    ]) {
      this.load.image(`obj-${name}`, `assets/tilesets/factory/${name}.png`);
    }
    for (const name of ['colacan', 'colacan_hilite', 'coffeemug', 'coffeemug_hilite', 'paperwad1', 'paperwad1_hilite', 'paperwad2', 'paperwad2_hilite', 'sumostack', 'sumostack_hilite']) {
      this.load.image(`obj-${name}`, `assets/tilesets/micro/${name}.png`);
    }
    for (const name of ['rafter_machine01', 'rafter_machine02', 'rafter_machine03', 'rafter_machine04']) {
      this.load.image(`obj-${name}`, `assets/tilesets/rafters/${name}.png`);
    }
    this.load.image('obj-stoneblock', 'assets/tilesets/sewer/stoneblock.png');
    this.load.image('obj-stoneblock_hilite', 'assets/tilesets/sewer/stoneblock_hilite.png');

    // ---- gui cast：進入遊戲前畫面（標題/介紹/操作/任務/道具/載入，原圖原尺寸） ----
    for (const name of [
      'back_on', 'next_on', 'trans_play', 'kirby_dots', 'black', // cover 已於 preloader 載入
      'omni_load_03', 'omni_load_04', 'omni_load_05', // anim_play_button filmLoop 影格
      'bracket_01', 'bracket_02', 'bracket_03',
      'brackets_01', 'brackets_02', 'brackets_03',
      'controls_bg', 'controls_graphic', 'mission_graphic', 'items_graphic', 'level_load',
      'title_intro', 'title_controls', 'title_missions', 'title_items', 'title_getready',
      'text_intro_01', 'text_intro_02', 'text_intro_03', 'text_intro_04',
      'text_mission_1', 'text_mission_2', 'text_mission_3',
      'text_items_1', 'text_items_2', 'text_load_1', 'text_load_2', 'load_01', 'trans_load_01',
      // SCREEN_LOAD_BOSS（1_299.ls）/ SCREEN_WIN（1_100.ls）原圖
      'boss_level_screen', 'text_boss_1', 'text_boss_2',
      'title_youwin', 'text_win_01', 'text_win_02',
      'button_playagain', // button_continue 不在 score/腳本無引用，停載檔案保留
      'brackets_playagain_01', 'brackets_playagain_02', 'brackets_playagain_03',
    ]) {
      this.load.image(`gui-${name}`, `assets/gui/${name}.png`);
    }
    for (const name of ['b10_menubuttondown', 'b10_menurollover', 'b10_negativeselection']) {
      this.load.audio(name, `assets/audio/${name}.wav`);
    }

    // ---- Flash member 抽幀圖集（原尺寸幀，幀序見 src/data/flashAnims.ts） ----
    // gui: intro_anim 600x241 / ben_loading 600x241 / win_screen 600x250
    // hud: mission_popup_animations 十位英雄各 495x220
    // intro 標題下一頁即用，留 Boot（進遊戲後 GameScene 移除釋放解碼
    // 約 33MiB，回 INTRO 由 MenuScene lazy 重載）；ben_loading/win/popup
    // 十張（約 10.7MiB）改 GameScene.create 背景載入，開機不阻塞。
    // playFlashAnim 缺圖回 null，
    // 四呼叫點皆有靜圖 fallback，未載完先碰標記只該次走 fallback 不崩潰
    this.load.spritesheet('flash-intro_anim', 'assets/flash/intro_anim.webp',
      { frameWidth: 600, frameHeight: 241 });

    // ---- core 共用互動元件（原版素材） ----
    for (const asset of CORE_ASSETS) {
      this.load.image(asset.key, `assets/core/${asset.file}`);
    }

    // ---- 遠程角色子彈：原版 member 名
    // <id>_projectile.png（heatblast 1_358/stinkfly 1_361/upgrade 1_365.ls）；
    // 用戶匯出 char_*.cct 放入後 shoot() 自動改用原版圖，缺圖 loaderror fallback
    for (const a of ALIENS) {
      if (a.bullet && a.id !== 'diamondhead') {
        // 占位 <id>_bullet 為 81x81 角色大圖、dnalien 等四張為白方塊且
        // 全專案無引用：停載（檔案保留），缺 projectile 時 shoot() 用 shot
        this.load.image(`${a.id}_projectile`, `assets/characters/${a.id}/${a.id}_projectile.png`);
      }
    }

    // ---- 天工會勳章：public/assets/collectibles/plumber-badge/ ----
    this.load.text('badge-config', 'assets/collectibles/plumber-badge/badge.json');
    this.load.image('badge', 'assets/collectibles/plumber-badge/badge.png');

    // ---- 角色狀態圖 ----
    // 原版十位（stage:1）真影格已全數到齊，舊占位狀態圖已於 2026-12-21
    // 清除（42 張重複複製檔；heatblast/xlr8/stinkfly/upgrade 的 _run_1/_run_2
    // 是真影格，改由 CHAR_FRAME_FILES 載入），此處不再載入其狀態圖；
    // 缺幀 fallback 走 resolveStateTextureKey 的 missing-placeholder。
    // 小班與第二階段資產槽（dnalien/aggrebot/albedo/aggregor）維持五張狀態圖；
    // 共用大圖的角色（神力暴龍 / 沼澤火）只載入 _default，避免同一張大圖載入 5 次。
    const originalTen = new Set(ALIENS.filter((a) => a.stage === 1).map((a) => a.id));
    for (const id of CHARACTER_IDS) {
      if (originalTen.has(id)) continue;
      const states = SHARED_TEXTURE_CHARS.has(id) ? (['default'] as const) : CHARACTER_STATES;
      for (const state of states) {
        const key = `${id}_${state}`;
        // 單向影格角色真影格名與狀態圖撞名（heatblast/xlr8/stinkfly/upgrade
        // 的 _run_1/_run_2 已由 CHAR_FRAME_FILES 載入同檔），跳過重複 key
        if (CHAR_FRAME_FILES[id]?.includes(key)) continue;
        this.load.image(key, characterTexturePath(id, state));
      }
    }

    // ---- 血量條 ----
    this.load.text('healthbar-config', 'assets/ui/healthbar/healthbar.json');
    this.load.image('hb-segment-full', 'assets/ui/healthbar/segment_full.png');
    this.load.image('hb-segment-empty', 'assets/ui/healthbar/segment_empty.png');
    this.load.image('hb-watch', 'assets/ui/healthbar/watch_icon.png');
  }

  /** level_XX.json：width/height 正整數、tileset 合法、六層皆 [width][height]
   * 數字陣列，且 levelID 與檔名相符、必要 items 齊全（缺終點/標記/Boss
   * tile 形狀合法也會軟鎖，視同缺檔走模式 A fallback） */
  static isValidLevel(d: unknown, id: number): boolean { // parseBootText 共用
    if (!d || typeof d !== 'object') return false;
    const lv = d as Record<string, unknown>;
    const { width: w, height: h } = lv;
    // 尺寸上限（現行最大關 193x106）：合法形狀但超大 JSON 視同缺檔，
    // 防 navGrid/全圖掃描記憶體暴增；code 須整數（小數落入 marker 區間
    // 會生成隱形 footprint）
    if (!Number.isInteger(w) || !Number.isInteger(h)
      || (w as number) <= 0 || (h as number) <= 0
      || (w as number) > 512 || (h as number) > 512) return false;
    if (!['factory', 'micro', 'rafters', 'sewer'].includes(lv.tileset as string)) return false;
    if (lv.levelID !== id) return false;
    const shapeOk = ['background', 'edges', 'items', 'passable', 'visible', 'heightMap']
      .every((layer) => {
        const cols = lv[layer];
        return Array.isArray(cols) && cols.length === w
          && cols.every((col) => Array.isArray(col) && col.length === h
            && col.every((v) => Number.isInteger(v)));
      });
    if (!shapeOk) return false;
    // 值域（現行 12 關實檔全在內）：寫壞的 passable 會變 ALWAYS 穿牆、
    // heightMap 大值 tile depth 蓋過 HUD，視同缺檔走模式 A
    const inRange = (layer: string, lo: number, hi: number, extra?: Set<number>) =>
      (lv[layer] as number[][]).every((col) => col.every(
        (v) => (v >= lo && v <= hi) || (extra?.has(v) ?? false)));
    // background 上限依主題載入範圍（TILE_RANGES）；edges 實際載入
    // tile_17~31，40/41/43/46 為已知缺檔 code 保留（原版 layout 引用）
    const bgHi = TILE_RANGES[lv.tileset as string]?.[1] ?? 65;
    if (!inRange('background', 65, bgHi, new Set([0]))) return false;
    if (!inRange('edges', 17, 31, new Set([0, 40, 41, 43, 46]))) return false;
    if (!inRange('items', 0, 285)) return false; // 含未分派 code，不白名單
    if (!inRange('passable', 35, 37, new Set([0]))) return false;
    if (!inRange('visible', 35, 36, new Set([0]))) return false;
    if (!inRange('heightMap', 0, 16)) return false;
    // tileset 與 levelID 對應（1_158.ls startMusic/地圖編排）：對調會使
    // bg 圖塊/可破壞物/BGM 全錯位
    const TILESET_BY_LEVEL: Record<number, string> = {
      1: 'factory', 2: 'factory', 3: 'micro', 4: 'rafters', 5: 'sewer',
      6: 'factory', 7: 'sewer', 8: 'factory', 9: 'rafters', 10: 'factory',
      11: 'sewer', 12: 'factory',
    };
    if (TILESET_BY_LEVEL[id] && lv.tileset !== TILESET_BY_LEVEL[id]) return false;
    // 必要 items（levels.ts TILE：MAP_START=33、MAP_FINISH=34、Boss=60；
    // 大廳標記 2~11＋Boss 門 12）：各恰 1 個（重複會生成兩隻 Boss/
    // 最後一個勝出），且關鍵格須在一般地面（passable=0；落在
    // SOLID/PHASE/AIR 會起點非法/終點在牆內）。多餘關鍵 code 亦不合格：
    // 任務/大廳混入 60 會串流生成 Boss 直接翻 stage2 跳關；任務關
    // 相撲卡（49）少於 10 集不滿、終點永不完成（12 關實檔全合）
    const counts = new Map<number, number>();
    let keyOffGround = false;
    (lv.items as number[][]).forEach((col, x) => col.forEach((v, y) => {
      if (v !== 0) counts.set(v, (counts.get(v) ?? 0) + 1);
      if (((v >= 2 && v <= 12) || v === 33 || v === 34 || v === 60)
        && (lv.passable as number[][])[x][y] !== 0) keyOffGround = true;
    }));
    if (keyOffGround || counts.get(33) !== 1) return false;
    const markers = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
      .reduce((n, c) => n + (counts.get(c) ?? 0), 0);
    if (id === 1) return !counts.get(34) && !counts.get(60)
      && [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
        .every((c) => counts.get(c) === 1);
    if (id === 12) return counts.get(60) === 1 && !counts.get(34) && markers === 0;
    return counts.get(34) === 1 && !counts.get(60) && markers === 0
      && (counts.get(49) ?? 0) >= 10;
  }

  create(): void {
    if (this.stallTimer) { clearInterval(this.stallTimer); this.stallTimer = null; }
    this.load.off('progress');
    this.load.off('loaderror');
    // 右鍵不叫出瀏覽器選單（Director 插件內右鍵無選單，mouseDown 只認左鍵）
    this.input.mouse?.disableContextMenu();
    for (const key of ['badge-config', 'healthbar-config',
      ...Array.from({ length: 12 }, (_, i) => `level-${i + 1}`)]) {
      parseBootText(this, key);
    }
    // 版本字 sprite(4) 只在 SCREEN_TITLE（score ch4 幀25-40），LOAD 畫面不顯示
    const mk = (key: string, color: number, w: number, h: number) => {
      const g = this.make.graphics({ x: 0, y: 0 }, false);
      g.fillStyle(color, 1).fillRoundedRect(2, 2, w - 4, h - 4, 8);
      g.lineStyle(3, 0x111111, 1).strokeRoundedRect(2, 2, w - 4, h - 4, 8);
      g.generateTexture(key, w, h);
      g.destroy();
    };
    // core 圖已入庫並列入 CORE_ASSETS；程式生成占位圖僅缺圖 fallback（安全 fallback）。
    mk('terminal', 0x2e6da4, 64, 64);
    mk('barrel', 0xb03a2e, 44, 56);
    mk('shot', 0xa6ce39, 16, 16);
    mk('enemy-shot', 0xe04a3a, 14, 14);
    mk('orb-heal', 0x7ed957, 20, 20); // coreTexture('orb-heal') 缺圖 fallback 占位
    mk('obstacle-placeholder', 0x8a6d3b, 72, 72); // 模式 A 障礙物共用占位（原 obstacle_*.png 72x72）
    mk('missing-placeholder', 0x808080, 32, 32); // 通用缺圖占位：避免 Phaser __MISSING 綠黑棋盤上畫面
    // class_Screen_Load WAIT：main.frame > screenStateStartFrame + 15 才進標題
    // （1_98.ls）：以主幀計 16 幀，不用牆鐘
    this.waitClock = 0;
    this.waitFrames = 0;
  }
}
