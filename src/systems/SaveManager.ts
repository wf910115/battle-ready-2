import { LingoFish } from './LingoFish';
import { ALIENS } from '../data/aliens';

/**
 * 存檔（class_SaveManager 1_91.ls + class_LingoFish 1_79.ls + prepareMovie 1_111.ls）
 * 原版：SAVE_FORMAT_VERSION="4"、fileName="Ben10_BattleReady"、SAVE_PARAM_COUNT=3、
 * key="e.Jz18@$"，存 string([version, g.missionCompleted, g.points])
 *（Lingo list 字串，如 ["4", [#CHAR_FOURARMS: 0, ...], 0]）
 * 經 LingoFish（Blowfish）加密 + base64 後 setPref；
 * 開機 prepareMovie 先給預設值（points=0、missionCompleted 全 0）再 load() 覆蓋，
 * load 驗證 list 長度=3 且 version 相符才套用，否則保留預設。
 * 本專案以 localStorage 取代 setPref/getPref，格式與原版完全相同
 *（與原版 Shockwave 存檔字串互通）；另相容讀取本專案舊版 JSON 格式，
 * 下次 save 即寫回原版格式，不遺失既有進度。
 * 注意：原版只存 missionCompleted 與 points，health 不存檔（g.health 僅跨關延續，
 * 每次開機 prepareMovie 重置 100）。
 */

/** missionCompleted 的十位原版英雄（順序照 1_91/1_111.ls 的 propList） */
export const SAVE_HERO_IDS = [
  'fourarms', 'greymatter', 'diamondhead', 'ghostfreak', 'heatblast',
  'ripjaw', 'stinkfly', 'upgrade', 'xlr8', 'wildmutt',
] as const;

/** SAVE_HERO_IDS 對應的原版 symbol（1_111.ls missionCompleted propList） */
const SAVE_HERO_SYMBOLS = [
  'CHAR_FOURARMS', 'CHAR_GRAYMATTER', 'CHAR_DIAMONDHEAD', 'CHAR_GHOSTFREAK',
  'CHAR_HEATBLAST', 'CHAR_RIPJAW', 'CHAR_STINKFLY', 'CHAR_UPGRADE',
  'CHAR_XLR8', 'CHAR_WILDMUTT',
] as const;

/**
 * 第二階段完成 id 驗證：白名單 = ALIENS 中 stage:2 的 id（名單實裝後
 * 自動生效；目前全 stage:1，現存 extra 必然是孤兒/手改，一律丟棄）。
 * 存檔被竄改/損壞時任意字串不得混入 completed，否則完成計數與
 * Boss 門判定被污染、孤兒 extra 被每次 save 永久重存；不合格者
 * 靜默略過不崩潰。
 */
function sanitizeStage2Extra(ids: Iterable<unknown>): string[] {
  const allowed = new Set(ALIENS.filter((a) => a.stage === 2).map((a) => a.id));
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id === 'string' && allowed.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

const SAVE_FORMAT_VERSION = '4';
const SAVE_PARAM_COUNT = 3;
const FILE_NAME = 'Ben10_BattleReady';
const KEY = 'e.Jz18@$'; // class_SaveManager new（1_91.ls）

// ---- 多分頁清檔防復活（續作追加，原版單機無此問題）----
// A 分頁 clearSave 後，B 分頁 GameScene/session 複本仍是舊值，下一次
// saveGame 的 union/max 會把舊進度整包復活。解法：clearSave 先 bump
// epoch；B 每次 save/get/sync 重讀 epoch 比對（storage 事件只是即時
// 觸發器，漏接也擋得住），epoch 不同改 delta 模式——只把「上次提交
// 之後新增」的完成/分數疊到磁碟現值上，舊複本重複 save 的 delta 為
// 空、不復活，A 清檔後的新進度也不被抹掉。單分頁 epoch 永遠相符，
// 走原 union/max 路徑行為不變。
const EPOCH_KEY = 'Ben10_BattleReady_epoch';
const STAGE_KEY = 'Ben10_BattleReady_stage';
const STAGE2_COMPLETED_KEY = 'Ben10_BattleReady_stage2completed';
// 用戶 2026-12-24 新增偏離原版：Boss 大廳遭遇戰已觸發進度（另存 key
// 不動原版主存檔格式，比照 STAGE_KEY；舊存檔無此 key 等效 0）
const ENCOUNTER_KEY = 'Ben10_BattleReady_encounterDoneForCount';
let baselineEpoch: string | null = null; // lastSubmitted 所屬 epoch
let lastSubmitted: { completed: Set<string>; points: number } | null = null;
let externalClearPending = false;
let externalProgressPending = false; // 他分頁推進（非清檔）：複本回同步待辦
let lastEpochCheck = 0;
function readEpoch(): string {
  try {
    const v = localStorage.getItem(EPOCH_KEY);
    return v !== null && /^\d{1,9}$/.test(v) ? v : '0';
  } catch { return '0'; }
}
function bumpEpoch(): void {
  try {
    localStorage.setItem(EPOCH_KEY, String((parseInt(readEpoch(), 10) + 1) % 1000000000));
  } catch { /* epoch 寫入失敗退化為舊行為，不擋清檔 */ }
}
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    // 只設旗標：不可在此重置 baseline/session，GameScene 複本還活著，
    // baseline 一旦重置成清檔後零值，舊複本下次 save 的 delta 就變成
    // 整包舊進度當場復活。實際 resync 在 save/get/sync/大廳閒置時做。
    if (e.key === EPOCH_KEY && e.newValue !== baselineEpoch) externalClearPending = true;
    // 主檔 removal 輔助訊號：bumpEpoch quota 失敗（epoch 未曾建立+
    // 餘裕不足）時 epoch 不變、他分頁無從察覺清檔；全專案只有
    // clearSave remove 主檔、無誤報
    if ((e.key === FILE_NAME && e.newValue === null) || e.key === null) {
      externalClearPending = true;
    }
    // 他分頁推進：主檔一般寫入/stage2/extra 寫入只設 progress 旗標。
    // resync 走 union+未提交 delta（非整包取代），新分頁全零 save
    // 誤觸也無害；清檔全零寫入同理，clear 旗標優先、stage 取磁碟，
    // progress 隨 loadSessionFromDisk 一併清除、不復活
    if ((e.key === FILE_NAME && e.newValue !== null)
      || (e.key === STAGE_KEY && e.newValue === '2')
      || (e.key === STAGE2_COMPLETED_KEY && e.newValue !== null)) {
      externalProgressPending = true;
    }
  });
  // bfcache 還原：凍結期間 storage 事件不送達，還原後無旗標時
  // resync 只比 epoch、同血統推進永不套用（大廳名單/完成數 stale
  // 至碰門或標記）。persisted 還原一律設 progress 旗標，clear
  // 優先序由 resync 既有邏輯處理（第122輪）
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) externalProgressPending = true;
  });
}

/** LingoFish 實例快取（金鑰排程 521 次 Encipher，只算一次） */
let fish: LingoFish | null = null;
function lingoFish(): LingoFish {
  fish ??= new LingoFish(KEY);
  return fish;
}

export interface SaveData {
  completed: Set<string>;
  points: number;
}

/** 解析原版 Lingo list 字串（value()）：["4", [#CHAR_...: 0/1, ...], points] */
const LINGO_NUM = String.raw`[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`;
function parseLingoSave(plain: string): SaveData | null {
  // 原版 value() + count=3 驗證（1_91.ls:28-39）：尾端多餘參數/垃圾一律拒絕，
  // 故 regex 尾端錨定；數字文法比照 Lingo（+100、.5、1e6 皆可解析）
  const m = plain.match(new RegExp(
    String.raw`^\[\s*"([^"]*)"\s*,\s*\[([^\]]*)\]\s*,\s*(${LINGO_NUM})\s*\]\s*$`,
  ));
  if (!m || m[1] !== SAVE_FORMAT_VERSION) return null;
  const record = new Map<string, number>();
  for (const e of m[2].matchAll(new RegExp(String.raw`#(\w+)\s*:\s*(${LINGO_NUM})`, 'g'))) {
    record.set(e[1], Number(e[2]));
  }
  // 完成判定原版以真值（1_158.ls）：非零即完成（2/-1/0.5 皆算）
  const completed = new Set<string>(
    SAVE_HERO_IDS.filter((_, i) => (record.get(SAVE_HERO_SYMBOLS[i]) ?? 0) !== 0),
  );
  const points = Number(m[3]);
  return { completed, points: clampPoints(points) };
}

/** points 邊界：顯示 9 位（1_146.ls）；clamp 避免超大值寫出指數表示法污染存檔 */
function clampPoints(points: number): number {
  if (!Number.isFinite(points)) return 0;
  return Math.max(-999999999, Math.min(999999999, points));
}

/** 相容讀取本專案舊版格式：base64(JSON [version, record, points]) */
function parseLegacySave(decoded: string): SaveData | null {
  const l = JSON.parse(decoded) as unknown;
  if (!Array.isArray(l) || l.length !== SAVE_PARAM_COUNT) return null;
  if (l[0] !== SAVE_FORMAT_VERSION) return null;
  const record = (l[1] ?? {}) as Record<string, unknown>;
  const completed = new Set<string>(
    SAVE_HERO_IDS.filter((id) => record[id] === 1 || record[id] === true),
  );
  const points = typeof l[2] === 'number' ? clampPoints(l[2]) : 0;
  return { completed, points };
}

/** 解碼任意來源（本機/雲端）的存檔字串；格式不符回傳 null，永不 throw */
export function decodeSaveString(s: string | null): SaveData | null {
  try {
    if (!s || s.length > 8192) return null; // 合法存檔 base64 <300 字元，防竄改長字串
    const cipher = atob(s); // base64decode
    // 原版：value(lf.Decrypt(base64decode(s)))，驗證 list 長度與 version
    const plain = lingoFish().decrypt(cipher).replace(/\0+$/, '');
    return parseLingoSave(plain) ?? parseLegacySave(cipher);
  } catch {
    return null;
  }
}

/** load（1_91.ls）：無存檔/格式不符回傳 null，呼叫端保留預設值；永不 throw（安全 fallback） */
export function loadSave(): SaveData | null {
  try {
    return decodeSaveString(localStorage.getItem(FILE_NAME));
  } catch {
    return null;
  }
}

/** save（1_91.ls）：base64encode(lf.Encrypt(string([version, missionCompleted, points]))) */
export function saveGame(
  completed: ReadonlySet<string>, points: number, opts?: { merge?: boolean },
): void {
  try {
    points = clampPoints(points); // 非有限值（NaN）會毒化 union/delta/baseline
    // 多分頁合併：寫入前重讀磁碟，completed 取 union、points 取 max
    // （兩者全專案只增不減，單調性成立，單分頁行為不變）。舊分頁以
    // 記憶體舊值整包盲寫會抹除另一分頁剛完成的任務/分數。clearSave
    // 傳 merge:false，否則清檔當場被自己復活。
    const submitted = { completed: new Set(completed), points };
    let merged: ReadonlySet<string> = completed;
    let mergedPoints = points;
    let epoch = baselineEpoch ?? '0';
    let externalClear = false;
    if (opts?.merge !== false) {
      epoch = readEpoch();
      externalClear = externalClearPending
        || (baselineEpoch !== null && epoch !== baselineEpoch);
      const disk = loadSave();
      if (externalClear) {
        // 外部分頁清過檔：只疊加上次提交後新增的 delta 到磁碟現值
        externalClearPending = true;
        const base = lastSubmitted ?? submitted;
        const deltaMerged = new Set(disk?.completed ?? []);
        for (const id of submitted.completed) {
          if (!base.completed.has(id)) deltaMerged.add(id);
        }
        merged = deltaMerged;
        mergedPoints = (disk?.points ?? 0) + Math.max(0, points - base.points);
      } else if (disk) {
        merged = new Set([...completed, ...disk.completed]);
        // points 改 delta 公式（同清檔路徑）：兩分頁同起點各得分，
        // max 會吞掉一份增量；磁碟值+本複本未提交增量不重複計。
        // baseline 缺席（未經 session 載入）退回 max 保底不遺失
        // max 保底：複本 points 永不小於應寫值，disk+delta 異常偏低
        // 時不倒退；並行情境 disk+delta 恆 >= points，max 不影響
        mergedPoints = lastSubmitted
          ? Math.max(points, disk.points + Math.max(0, points - lastSubmitted.points))
          : Math.max(points, disk.points);
      }
    }
    const props = SAVE_HERO_IDS
      .map((id, i) => `#${SAVE_HERO_SYMBOLS[i]}: ${merged.has(id) ? 1 : 0}`)
      .join(', ');
    // points 定點格式輸出（浮點保留小數照原版 1_91.ls，但不用指數表示法，
    // 否則 >=1e21 寫出的存檔下次 load 解析失敗、整份進度遺失）
    const p = clampPoints(mergedPoints);
    const pStr = Number.isInteger(p) ? p.toFixed(0)
      : p.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    const plain = `["${SAVE_FORMAT_VERSION}", [${props}], ${pStr}]`;
    // 寫入前緊鄰複查 epoch（RMW 縮窗，第109輪）：讀 epoch/disk 後、
    // setItem 前他分頁完成 clearSave 時，舊 merged 整包寫回會復活
    // 清檔且 baseline 記清檔前 epoch、清檔永久失效。複查不一致即
    // 放棄本次寫入、不推進 baseline，未提交 delta 由下次 save/resync
    // 的 delta 模式疊上新血統不遺失
    if (opts?.merge !== false && readEpoch() !== epoch) {
      externalClearPending = true;
      return;
    }
    localStorage.setItem(FILE_NAME, btoa(lingoFish().encrypt(plain)));
    // 主存檔寫入成功才更新 baseline（失敗保留舊值，下次 save 重算
    // delta 不遺失）。baseline 一律是 submitted（本複本提交值）而非
    // merged：delta=複本-baseline，他分頁 union 進來但不在複本內的
    // id 本來就不會進 delta，用 merged 反而污染——外部清檔後本複本
    // 合法重打該任務/得分未超他分頁高分時，delta 被誤判已提交而
    // 吞掉、進度遺失。resync/syncSession 同理不推進 baseline。
    // externalClearPending 保留至 resync（GameScene 複本尚未同步）。
    lastSubmitted = submitted;
    baselineEpoch = opts?.merge === false ? readEpoch() : epoch;
    if (opts?.merge === false) externalClearPending = false;
    // extra/stage 寫入前再複查 epoch（第127輪）：主寫入成功後、extra
    // union 寫入前他分頁 clearSave 時，extra 會把 stage2 完成 id 寫回
    // 新血統、孤兒 stage remove 會刪新血統 stage key。baseline 已推進
    // 不回退，externalClearPending 供 resync 收尾（RMW 縮窗延伸）
    if (opts?.merge !== false && readEpoch() !== epoch) {
      externalClearPending = true;
      return;
    }
    // 第二階段完成 id 不在原版十位 propList，另存 key 不動原版格式
    //（比照 STAGE_KEY）；否則每次 save 被靜默丟棄、重開消失
    // extra 同樣 union 磁碟值；十位未滿時為孤兒紀錄不重存（同 getSession guard）
    let diskExtra: unknown[] = [];
    if (opts?.merge !== false) {
      try {
        const rawStr = localStorage.getItem(STAGE2_COMPLETED_KEY) ?? '[]';
        const raw = (rawStr.length > 4096 ? [] : JSON.parse(rawStr)) as unknown;
        if (Array.isArray(raw)) diskExtra = raw;
      } catch { /* 讀取失敗只用傳入值，不崩潰 */ }
    }
    // 孤兒 stage 自癒：merged 十位未滿時 stage2 必不合法（合法 stage2
    // 時 union/delta merged 必全滿，不誤刪），每次 save 順手移除，
    // 補 clearSave stage remove 失敗+同 session 重打滿十位的殘留
    // （extra 有下方重寫 [] 自癒，stage 原本沒有）
    if (!SAVE_HERO_IDS.every((id) => merged.has(id))) {
      try { localStorage.removeItem(STAGE_KEY); } catch { /* 安全 fallback */ }
    }
    const extra = SAVE_HERO_IDS.every((id) => merged.has(id))
      ? sanitizeStage2Extra([...merged, ...diskExtra]) : [];
    try {
      localStorage.setItem(STAGE2_COMPLETED_KEY, JSON.stringify(extra));
    } catch {
      // quota 失敗：remove 舊值釋放空間後重試一次（新值僅略大於舊值
      // 時仍可能失敗，屬可接受殘餘；下一次 saveGame 亦會自然重寫）。
      // 主存檔不做此重試：同尺寸覆寫 quota 滿時通常仍成功，remove
      // 後崩潰反而遺失舊進度
      try {
        localStorage.removeItem(STAGE2_COMPLETED_KEY);
        localStorage.setItem(STAGE2_COMPLETED_KEY, JSON.stringify(extra));
      } catch { /* 安全 fallback：extra 缺席等效 [] */ }
    }
  } catch {
    // localStorage 不可用（隱私模式等）只略過存檔，不崩潰
  }
}

/** 清除存檔（標題畫面 NEWGAME combo，class_Screen_Title 1_99.ls）：全 0 + points 0 後 save */
export function clearSave(): void {
  // 清檔當下就記 clearedAt（雲端同步靠它分辨新舊血統）：只在同步上傳
  // 清零時才記的話，清檔後先玩出新進度、或登出狀態清檔再登入，
  // clearedAt 缺席，auth 會走 union 把清掉的舊進度合併復活。
  try { localStorage.setItem('Ben10_BattleReady_clearedAt', String(Date.now())); } catch { /* 同步退化為舊判斷 */ }
  const epochBefore = readEpoch();
  bumpEpoch(); // 先 bump：其他分頁據此辨識清檔、改 delta 模式防復活
  // 先移除主存檔再寫全零：主 key setItem 拋錯（quota 滿/隱私模式）時
  // 若只刪 stage/extra，畫面看似已清、重開舊進度卻復活。remove 在
  // quota 滿時通常仍可執行；缺主檔走預設值與全零等效。三 key 各自 try，任一失敗不擋其餘清除。
  try { localStorage.removeItem(FILE_NAME); } catch { /* 安全 fallback */ }
  try { localStorage.removeItem(STAGE_KEY); } catch { /* 同上 */ }
  try { localStorage.removeItem(STAGE2_COMPLETED_KEY); } catch { /* 同上 */ }
  try { localStorage.removeItem(ENCOUNTER_KEY); } catch { /* 同上（遭遇戰進度隨清檔重置） */ }
  // 第一次 bump quota 失敗才在 remove 釋放空間後重試（正常路徑零
  // 變化、不動 baseline/雙 bump 語意）；重試佔用 extra 釋放空間，
  // 主檔全零仍寫得進（剛 remove），最差 extra 重寫失敗=缺席等效 []
  if (readEpoch() === epochBefore) bumpEpoch();
  saveGame(new Set(), 0, { merge: false }); // 清檔不合併，免舊進度復活
  bumpEpoch(); // 結尾再 bump：他分頁若在 bump->寫零窗內 resync 讀到舊
  // 磁碟並把 baselineEpoch 設為第一次 bump 的 epoch，第二次 bump 使其
  // 作廢、下次 save/resync 重走 delta，不整包復活（resetSession 讀新值）
  externalClearPending = false; // 同分頁清檔 baseline 已重置，不誤觸 delta
  externalProgressPending = false;
  resetSession(); // session 同步清零不靠呼叫端自覺（漏補經 syncSession 復活）
}

// ---- 續作第二階段 stage 存檔（原版無此欄位，另存 key 不動原版格式；
// key 常數定義於檔頭多分頁區塊，storage listener 需引用）----
/** 本複本是否已屬舊血統（他分頁清過檔）：WIN 自動清檔等不可逆寫入前查 */
export function isStaleLineage(): boolean {
  return externalClearPending
    || (baselineEpoch !== null && readEpoch() !== baselineEpoch);
}
/**
 * 磁碟上有本複本尚未併入的他分頁推進（同血統、epoch 未變）：WIN 自動
 * 清檔前查，否則整包清零抹掉他分頁剛存的分數/完成（不可逆）。
 * 不可改查 externalProgressPending：saveGame 已 union 併入後旗標仍保留
 * 待大廳 resync 更新複本，直接查會誤擋正常 WIN 清檔。重讀磁碟比對：
 * disk 完成 id 不在本複本、或 disk 分數高於 baseline（上次提交值）
 * 即未併入。不可比本複本分數：最終 Boss 死亡先本地 +1000000、WIN
 * 清檔前未 saveGame，他分頁期間推進存檔的分數遠低於含百萬分的
 * 本地分數會被遮蔽、整包清掉（第113輪）。比 baseline 不變量：
 * saveGame 寫出的 merged 高於 submitted，當且僅當寫入前磁碟已高於
 * 舊 baseline（已有未併入外部推進），單分頁不誤擋正常 WIN 清檔；
 * 本分頁 saveGame 曾把他分頁高分 union 進磁碟時 disk 亦高於
 * baseline，同樣跳過清檔——平行進度不該被自動清檔抹掉，方向安全。
 */
export function hasUnincorporatedProgress(
  completed: ReadonlySet<string>, points: number, stage: 1 | 2 = 1,
): boolean {
  // 他分頁剛完成 stage1->2 轉換（completed/points 恰與本地相同）時
  // 只比對主檔會漏掉，WIN 自動清檔連 stage 一併抹掉（第108輪稽核）
  try {
    if (stage === 1 && localStorage.getItem(STAGE_KEY) === '2') return true;
  } catch { /* 讀取失敗不擋清檔 */ }
  const disk = loadSave();
  if (disk) {
    if (disk.points > (lastSubmitted?.points ?? points)) return true;
    for (const id of disk.completed) if (!completed.has(id)) return true;
  }
  try {
    const extraStr = localStorage.getItem(STAGE2_COMPLETED_KEY) ?? '[]';
    const extra = (extraStr.length > 4096 ? [] : JSON.parse(extraStr)) as unknown;
    if (Array.isArray(extra)) {
      for (const id of sanitizeStage2Extra(extra)) {
        if (!completed.has(id)) return true;
      }
    }
  } catch { /* 讀取失敗不擋清檔 */ }
  return false;
}
/** WIN 跳過自動清檔（磁碟有未併入推進）後補設 progress 旗標：
 * storage 事件漏接/bfcache 還原時旗標可能缺席，shutdown syncSession
 * 無 pending 可走 resync、會把本地清零複本寫回 session（第108輪） */
/**
 * 唯讀預覽 progress resync 後的有效 stage（第125輪）：不改 baseline/
 * 旗標/session（不可呼叫 loadSessionFromDisk）。磁碟 stage2 須十位
 * 全滿才算數（孤兒 guard 同 loadSessionFromDisk，唯讀不自癒刪除）；
 * 回 max(disk, local)——resync progress 模式取 max，本地 stage2 因
 * saveStage quota 未寫入時不翻轉、視為同 stage。變身中同 stage
 * resync 不 loadMap 可安全套用，翻轉則須等變回。
 */
export function peekDiskStage(localStage: 1 | 2): 1 | 2 {
  let disk: 1 | 2 = 1;
  try {
    if (localStorage.getItem(STAGE_KEY) === '2') {
      const saved = loadSave();
      if (saved && SAVE_HERO_IDS.every((id) => saved.completed.has(id))) disk = 2;
    }
  } catch { /* 讀取失敗視為 stage1，保守延後 */ }
  return Math.max(disk, localStage) as 1 | 2;
}
export function noteExternalProgress(): void {
  externalProgressPending = true;
}
export function saveStage(stage: 1 | 2): boolean {
  // 外部清檔後舊複本的 stage=2 轉換一律不寫回：唯一呼叫點是 Boss 勝
  // 轉換，pending/epoch mismatch 當下呼叫者必為舊血統複本，合法新
  // 血統路徑（清檔者本人/清檔後新開/已 resync）epoch 必然相符。
  // 不可加「磁碟十位已全滿仍放行」例外：全滿是必要非充分條件，
  // 新血統重打滿十位但未打阿貝多時，舊血統 Boss 勝會跳過新血統
  // 阿貝多直接 stage2。本地 stage 由大廳閒置 resync 修正
  if (stage === 2 && (externalClearPending
    || (baselineEpoch !== null && readEpoch() !== baselineEpoch))) {
    externalClearPending = true;
    return false; // 拒寫=舊血統，呼叫端本地 stage 不翻
  }
  try {
    localStorage.setItem(STAGE_KEY, String(stage));
  } catch {
    // quota 失敗重試：stage key 首次轉換不存在、無舊值可釋放，改
    // remove extra——轉換當下 extra 必為 []/孤兒（stage2 進度不可能
    // 存在於首次轉換前），犧牲安全；依賴唯一呼叫序 saveStage 後必
    // 跟 saveGame 重寫 extra，寫不進時缺席等效 []
    try {
      localStorage.removeItem(STAGE2_COMPLETED_KEY);
      localStorage.setItem(STAGE_KEY, String(stage));
    } catch { /* 安全 fallback：重開降回 stage1、門照開不軟鎖 */ }
  }
  return true; // quota 失敗仍 true：保留本地 stage2、重開降回既有語意
}

// ---- session 狀態（prepareMovie 1_111.ls：load 只在開機一次，之後 g.* 為
// session 權威值，回標題再進遊戲不重讀 pref；firstPlay 同理只在開機為 1）----
export interface SessionState {
  completed: Set<string>;
  points: number;
  stage: 1 | 2;
  firstPlay: boolean;
}
let session: SessionState | null = null;
/** 自磁碟載入 session（原 getSession 載入邏輯）；同步重置 baseline */
function loadSessionFromDisk(firstPlay: boolean): SessionState {
    const saved = loadSave();
    const completed = saved?.completed ?? new Set<string>();
    try {
      const extraStr = localStorage.getItem(STAGE2_COMPLETED_KEY) ?? '[]';
      const extra = (extraStr.length > 4096 ? [] : JSON.parse(extraStr)) as unknown;
      // 孤兒 extra guard：第一階段十位未滿時第二階段完成紀錄不可能合法
      // （主存檔遺失/損壞但 extra 殘留），不載入、之後 save 亦不再重存
      if (Array.isArray(extra) && SAVE_HERO_IDS.every((id) => completed.has(id))) {
        for (const id of sanitizeStage2Extra(extra)) completed.add(id);
      } else if (Array.isArray(extra) && extra.length) {
        // 孤兒 extra 自癒刪除：十位未滿時必不合法，留著日後十位全滿會誤載
        try { localStorage.removeItem(STAGE2_COMPLETED_KEY); } catch { /* 同上 */ }
      }
    } catch { /* 第二階段進度讀取失敗只略過，不崩潰 */ }
    let stage: 1 | 2 = 1;
    try { if (localStorage.getItem(STAGE_KEY) === '2') stage = 2; } catch { /* 預設第一階段 */ }
    // 孤兒 stage guard：主存檔遺失/損壞但 STAGE_KEY=2 時 completed 未滿
    // 十位，降回第一階段，避免跳過阿貝多直接打第二階段 Boss
    if (stage === 2 && !SAVE_HERO_IDS.every((id) => completed.has(id))) {
      stage = 1;
      // 孤兒 stage 自癒刪除：合法 stage2 必十位全滿，留著日後全滿會跳過阿貝多
      try { localStorage.removeItem(STAGE_KEY); } catch { /* 同上 */ }
    }
    const loaded: SessionState = {
      completed,
      points: saved?.points ?? 0,
      stage,
      firstPlay,
    };
    // 新複本血統自載入值開始：baseline 重置於此安全（呼叫端隨即以
    // 載入值建立複本）；pending 清除
    lastSubmitted = { completed: new Set(completed), points: loaded.points };
    baselineEpoch = readEpoch();
    externalClearPending = false;
    externalProgressPending = false;
    return loaded;
}
export function getSession(): SessionState {
  if (!session) {
    session = loadSessionFromDisk(true);
  } else if (externalClearPending
    || (baselineEpoch !== null && readEpoch() !== baselineEpoch)) {
    // 外部分頁清過檔：磁碟現值+本複本未提交 delta（同 resyncSession
    // clear 分支；原整包重載會吞掉未提交 delta，與其他 resync 路徑
    // 不一致。delta 為 0 時行為與整包重載相同）
    session = resyncSession(session.completed, session.points, 'clear', session.stage);
  } else if (externalProgressPending
    || hasUnincorporatedProgress(session.completed, session.points, session.stage)) {
    // 他分頁推進（storage 事件漏接時磁碟比對補查，第129輪；baseline
    // 比對使本地未提交 delta 不誤觸）：磁碟現值+delta，stage 取 max
    session = resyncSession(session.completed, session.points, 'progress', session.stage);
  }
  return session;
}
/**
 * 外部清檔後把「磁碟現值 + 本複本未提交 delta」設為新 session 並回傳；
 * 無外部清檔回 null。GameScene 大廳閒置時呼叫即時同步複本。
 * epoch 重讀以 1 秒節流（補 storage 事件漏接，熱路徑不每幀讀 storage）。
 */
export function resyncAfterExternalClear(
  completed: ReadonlySet<string>, points: number, localStage: 1 | 2 = 1,
): SessionState | null {
  if (externalClearPending) return resyncSession(completed, points, 'clear', localStage);
  if (!externalProgressPending) {
    const now = Date.now();
    if (now - lastEpochCheck < 1000) return null;
    lastEpochCheck = now;
    if (baselineEpoch !== null && readEpoch() !== baselineEpoch) {
      return resyncSession(completed, points, 'clear', localStage);
    }
    // 同血統推進不改 epoch（第131輪）：storage 事件漏接時磁碟比對
    // 補查（同 getSession/syncSession 第129輪），大廳閒置複本即時同步
    if (hasUnincorporatedProgress(completed, points, localStage)) {
      return resyncSession(completed, points, 'progress', localStage);
    }
    return null;
  }
  // progress 旗標在但 epoch 已變（清檔事件序中途）：clear 優先，
  // stage 取磁碟，勿以 max 保留舊 stage2
  if (baselineEpoch !== null && readEpoch() !== baselineEpoch) {
    return resyncSession(completed, points, 'clear', localStage);
  }
  return resyncSession(completed, points, 'progress', localStage);
}
function resyncSession(
  completed: ReadonlySet<string>, points: number,
  mode: 'clear' | 'progress' = 'clear', localStage: 1 | 2 = 1,
): SessionState {
  const base = lastSubmitted ?? { completed: new Set(completed), points };
  const deltaIds = [...completed].filter((id) => !base.completed.has(id));
  const deltaPoints = Math.max(0, points - base.points);
  const disk = loadSessionFromDisk(session?.firstPlay ?? true);
  const merged = new Set(disk.completed);
  for (const id of deltaIds) {
    if ((SAVE_HERO_IDS as readonly string[]).includes(id)) merged.add(id);
  }
  if (SAVE_HERO_IDS.every((id) => merged.has(id))) {
    for (const id of sanitizeStage2Extra(deltaIds)) merged.add(id);
  }
  // stage：清檔取磁碟值；推進取 max（本地 stage2 因 saveStage quota
  // 失敗未寫入磁碟時，不被磁碟 stage1 拉回）。stage2 須十位全滿，
  // merged 為磁碟∪delta 超集、合法 stage2 必全滿，守衛防異常組合
  let stage: 1 | 2 = mode === 'progress'
    ? (Math.max(disk.stage, localStage) as 1 | 2) : disk.stage;
  if (stage === 2 && !SAVE_HERO_IDS.every((id) => merged.has(id))) stage = 1;
  session = {
    completed: merged,
    points: disk.points + deltaPoints,
    stage,
    firstPlay: disk.firstPlay,
  };
  // baseline 保留 loadSessionFromDisk 設定的磁碟快照、不可推進到 merged：
  // merged 含未寫入磁碟的 delta，baseline=merged 會使下一次 resync/save
  // 算出 delta=0、未提交分數/完成 id 被吞（第106輪稽核）
  externalClearPending = false;
  externalProgressPending = false;
  return session;
}
/** GameScene shutdown 時把 session 權威值寫回（不重讀存檔） */
export function syncSession(completed: ReadonlySet<string>, points: number, stage: 1 | 2): void {
  if (session && (externalClearPending
    || (baselineEpoch !== null && readEpoch() !== baselineEpoch))) {
    // 外部清檔過：不可把舊複本整包寫回 session（下次 save 復活），
    // 改磁碟現值 + delta；stage 取磁碟值
    resyncSession(completed, points, 'clear', stage);
    return;
  }
  if (externalProgressPending
    || (session && hasUnincorporatedProgress(completed, points, stage))) {
    // 他分頁推進（storage 漏接磁碟比對補查，第129輪；須用傳入複本比，
    // 只改 getSession 會被下方整包寫回蓋掉）：不可舊複本蓋新進度
    resyncSession(completed, points, 'progress', stage);
    return;
  }
  const s = getSession();
  s.completed = new Set(completed);
  s.points = points;
  s.stage = stage;
  // 不推進 baseline：session 複本未寫入磁碟，baseline 推進會吞掉
  // 未提交 delta（同 resyncSession，第106輪稽核）；只有 saveGame
  // 主存檔寫入成功才推進 baseline
}
/** NEWGAME 清檔後 session 同步清零（firstPlay 原版不因 combo 重置，保留） */
export function resetSession(): void {
  const firstPlay = session?.firstPlay ?? true;
  session = { completed: new Set(), points: 0, stage: 1, firstPlay };
  lastSubmitted = { completed: new Set(), points: 0 };
  baselineEpoch = readEpoch();
  externalClearPending = false;
  externalProgressPending = false;
}

/**
 * 用戶 2026-12-24 新增偏離原版：Boss 大廳遭遇戰已觸發的最大完成數
 * （2/4/6/8）。另存 key 不動原版主存檔；無 key/損壞回 0（舊存檔相容），
 * 永不 throw（安全 fallback）。
 */
export function getEncounterDoneForCount(): number {
  try {
    const v = parseInt(localStorage.getItem(ENCOUNTER_KEY) ?? '0', 10);
    return Number.isFinite(v) && v >= 0 && v <= 10 ? v : 0;
  } catch { return 0; }
}
export function markEncounterDoneForCount(count: number): void {
  try {
    if (count > getEncounterDoneForCount()) {
      localStorage.setItem(ENCOUNTER_KEY, String(count));
    }
  } catch { /* 寫入失敗只略過，最差重觸發一次，不崩潰 */ }
}
