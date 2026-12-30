import { createClient } from '@supabase/supabase-js';
import { decodeSaveString, loadSave, saveGame } from './systems/SaveManager';
export const supabase = createClient('https://nkhqlnizorsgidicdhwd.supabase.co','sb_publishable_e1Ywm5sQhHjdgc9nwbyX_w_0kYIBFZ6');

// 雲端存檔同步（2026-12-27 修：舊版只在登入當下同步，且本機有存檔就
// 整包覆蓋雲端——在手機推進後回電腦登入會把雲端新進度蓋掉；遊玩中
// 的新進度也要等下次重整才上傳）。規則：
// - 以 lastSynced（上次與雲端一致的主存檔字串）判斷哪邊動過：
//   只有本機動過（含清檔）→ 上傳；只有雲端動過 → 下載取代；
//   兩邊都動過或首次登入兩邊都有 → 完成取 union、分數取 max 合併。
// - 登入後每 5 秒檢查本機存檔變化並上傳，切背景/關頁再補送一次。
// - 雲端格式 v2 bundle：主存檔 + stage/stage2/encounter 附加 key；
//   舊格式（純主存檔字串）仍可讀。
const MAIN_KEY = 'Ben10_BattleReady';
const EXTRA_KEYS = [
  'Ben10_BattleReady_stage',
  'Ben10_BattleReady_stage2completed',
  'Ben10_BattleReady_encounterDoneForCount',
  'Ben10_BattleReady_clearedAt',
];
interface CloudBundle { main: string | null; extra: Record<string, string | null> }
let currentUserId: string | null = null;
let syncing = false;
let initialSyncedFor: string | null = null;
let lastSeenBundle = '';
let authLabel = 'LOGIN';
function setSyncError(msg: string) { const b=document.getElementById('authBtn'); if(b){ b.textContent='SYNC ERR'; b.title=msg; } }
function clearSyncError() { const b=document.getElementById('authBtn'); if(b && b.textContent==='SYNC ERR'){ b.textContent=authLabel; b.title=''; } }

function lastSyncedKey(uid: string) { return `Ben10_cloud_synced_${uid}`; }
// 本機存檔歸屬：同一台裝置換帳號登入時，上一位帳號的本機進度不可
// 合併進新帳號（反之亦然）。owner 記錄本機存檔屬於哪個 uid；換帳號
// 時先把舊帳號整包 stash 起來、還原新帳號自己的 stash（沒有就清空
// 本機等雲端下載），舊帳號下次登入再還原。訪客（無 owner）進度照舊
// 由第一個登入的帳號繼承。
const OWNER_KEY = 'Ben10_cloud_owner';
const STASH_PREFIX = 'Ben10_cloud_stash_';
function applyBundle(bundle: CloudBundle) {
  if (bundle.main === null) localStorage.removeItem(MAIN_KEY);
  else localStorage.setItem(MAIN_KEY, bundle.main);
  for (const k of EXTRA_KEYS) {
    const v = bundle.extra[k];
    if (v === null || v === undefined) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  }
}
function readBundle(): CloudBundle {
  const extra: Record<string, string | null> = {};
  for (const k of EXTRA_KEYS) extra[k] = localStorage.getItem(k);
  return { main: localStorage.getItem(MAIN_KEY), extra };
}
function parseCloud(data: string | null): CloudBundle | null {
  if (!data) return null;
  try {
    const j = JSON.parse(data) as { v?: number; main?: unknown; extra?: unknown };
    if (j && j.v === 2) {
      const extra: Record<string, string | null> = {};
      const raw = (j.extra ?? {}) as Record<string, unknown>;
      for (const k of EXTRA_KEYS) extra[k] = typeof raw[k] === 'string' ? raw[k] as string : null;
      return { main: typeof j.main === 'string' ? j.main : null, extra };
    }
  } catch { /* 舊格式：整串就是主存檔 */ }
  return { main: data, extra: {} };
}
function bundleString(): string { return JSON.stringify(readBundle()); }
async function upload(uid: string): Promise<boolean> {
  const bundle = readBundle();
  const { error } = await supabase.from('saves')
    .upsert({ user_id: uid, data: JSON.stringify({ v: 2, ...bundle }) });
  if (error) { setSyncError(error.message); return false; }
  clearSyncError();
  try { localStorage.setItem(lastSyncedKey(uid), bundle.main ?? ''); } catch { /* 略過 */ }
  lastSeenBundle = JSON.stringify(bundle);
  return true;
}
function applyExtra(extra: Record<string, string | null>, merge: boolean) {
  for (const k of EXTRA_KEYS) {
    if (!(k in extra)) continue;
    const cloudVal = extra[k];
    if (!merge) {
      if (cloudVal === null) localStorage.removeItem(k);
      else localStorage.setItem(k, cloudVal);
    } else if (k.endsWith('clearedAt') || k.endsWith('encounterDoneForCount')) {
      const cur = parseInt(localStorage.getItem(k) ?? '0', 10) || 0;
      const inc = parseInt(cloudVal ?? '0', 10) || 0;
      localStorage.setItem(k, String(Math.max(cur, inc)));
    } else if (k.endsWith('stage2completed')) {
      try {
        const cur = JSON.parse(localStorage.getItem(k) ?? '[]') as unknown[];
        const inc = JSON.parse(cloudVal ?? '[]') as unknown[];
        localStorage.setItem(k, JSON.stringify([...new Set([...cur, ...inc])]));
      } catch { /* 格式壞就保留本機 */ }
    } else if (k.endsWith('_stage')) {
      if (cloudVal === '2' || localStorage.getItem(k) === '2') localStorage.setItem(k, '2');
      else if (cloudVal !== null && localStorage.getItem(k) === null) localStorage.setItem(k, cloudVal);
    } else if (cloudVal !== null && localStorage.getItem(k) === null) {
      localStorage.setItem(k, cloudVal);
    }
  }
}

export async function syncSave(force = false){
  const {data:{user}} = await supabase.auth.getUser(); if(!user) return;
  currentUserId = user.id;
  if (syncing || (!force && initialSyncedFor === user.id)) return;
  syncing = true;
  try {
    const {data,error:selErr} = await supabase.from('saves').select('data').eq('user_id',user.id).maybeSingle();
    if(selErr){setSyncError(selErr.message); return;}
    const cloud = parseCloud(data?.data ?? null);
    let localChanged = false;
    // 換帳號防污染（雲端抓取成功後才動本機，抓取失敗維持原狀下次重試）：
    // owner 與目前登入者不同 → stash 舊帳號整包、還原新帳號自己的本機
    // 存檔（無 stash 就清空本機，之後走雲端下載或全新開始），絕不把
    // 舊帳號進度 union 進新帳號。owner 缺席（舊版升級/訪客）時，先用
    // 其他 uid 的 lastSynced 與本機主存檔完全相符者推定歸屬；推定不出
    // 才視為訪客進度由目前帳號繼承。
    {
      let owner = localStorage.getItem(OWNER_KEY);
      if (!owner) {
        const curMain = localStorage.getItem(MAIN_KEY);
        if (curMain) {
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith('Ben10_cloud_synced_')) {
              const uid = k.slice('Ben10_cloud_synced_'.length);
              if (uid !== user.id && localStorage.getItem(k) === curMain) { owner = uid; break; }
            }
          }
        }
      }
      if (!owner || owner === user.id) {
        try { localStorage.setItem(OWNER_KEY, user.id); } catch { /* 略過 */ }
      } else {
        const before = bundleString();
        try { localStorage.setItem(STASH_PREFIX + owner, before); } catch { /* 略過 */ }
        let restored = false;
        const stashRaw = localStorage.getItem(STASH_PREFIX + user.id);
        if (stashRaw) {
          try {
            const stash = JSON.parse(stashRaw) as CloudBundle;
            applyBundle({ main: stash.main ?? null, extra: stash.extra ?? {} });
            restored = true;
            localStorage.removeItem(STASH_PREFIX + user.id);
          } catch { /* stash 壞掉就當沒有，走清空+雲端下載 */ }
        }
        if (!restored) applyBundle({ main: null, extra: {} });
        try { localStorage.setItem(OWNER_KEY, user.id); } catch { /* 略過 */ }
        // bump epoch：其他分頁 session 還載著舊帳號進度，靠 epoch 變化
        // 進 delta 模式，不可把舊帳號進度整包寫回新帳號本機存檔。
        try {
          const ep = parseInt(localStorage.getItem('Ben10_BattleReady_epoch') ?? '0', 10) || 0;
          localStorage.setItem('Ben10_BattleReady_epoch', String((ep + 1) % 1000000000));
        } catch { /* 略過 */ }
        lastSeenBundle = '';
        if (bundleString() !== before) localChanged = true;
      }
    }
    const localMain = localStorage.getItem(MAIN_KEY);
    const lastSynced = localStorage.getItem(lastSyncedKey(user.id));
    const cloudClearedAt = parseInt(cloud?.extra['Ben10_BattleReady_clearedAt'] ?? '0', 10) || 0;
    const localClearedAt = parseInt(localStorage.getItem('Ben10_BattleReady_clearedAt') ?? '0', 10) || 0;
    if (!cloud?.main) {
      if (localMain) await upload(user.id);
    } else if (cloudClearedAt > localClearedAt && lastSynced !== null && lastSynced === localMain) {
      // 另一台清過檔（clearedAt 較新）且本機自上次同步後沒推進：雲端是
      // 清檔後的新血統，整包取代，不可 union。舊判斷只擋雲端主存檔全零
      // 的情況——對方清檔後先玩出新進度才輪到本機同步時，union 會把
      // 本機舊完成/分數/encounter 合併復活進新血統。
      const beforeExtra = JSON.stringify(readBundle().extra);
      if (cloud.main !== localMain) { localStorage.setItem(MAIN_KEY, cloud.main); localChanged = true; }
      applyExtra(cloud.extra, false);
      const afterExtra = readBundle().extra;
      if (JSON.stringify({ ...afterExtra, Ben10_BattleReady_clearedAt: null })
          !== JSON.stringify({ ...JSON.parse(beforeExtra), Ben10_BattleReady_clearedAt: null })) localChanged = true;
      try { localStorage.setItem(lastSyncedKey(user.id), cloud.main); } catch { /* 略過 */ }
    } else if (localClearedAt > cloudClearedAt && lastSynced === cloud.main) {
      // 本機清過檔（clearedAt 較新）且雲端自上次同步後沒被另一台推進：
      // 本機是清檔後的新血統，整包上傳，不可 union。涵蓋清檔後先玩出
      // 新進度才同步、登出清檔再登入；雲端若已被另一台推進
      // （lastSynced !== cloud.main）仍走下方合併，保住對方新進度。
      await upload(user.id);
    } else if (cloud.main === localMain) {
      try { localStorage.setItem(lastSyncedKey(user.id), localMain ?? ''); } catch { /* 略過 */ }
      // 主存檔相同但附加 key（stage/encounter 等）不同：用 lastSeenBundle
      // 分辨是本機剛改的（上傳，否則只動附加 key 永遠上不了雲端）還是
      // 另一台改的（下載，不可拿舊值蓋回去）。
      if (JSON.stringify(readBundle().extra) !== JSON.stringify(cloud.extra)) {
        // 附加 key 一律合併（encounter 取 max、stage2 取 union、stage 取高），
        // 不可整包下載覆蓋：首次同步方向不明時，舊寫法會在下一輪 15 秒拉取
        // 把本機較新的 encounter/stage 蓋回雲端舊值。合併後與雲端不同就上傳。
        const beforeExtra = JSON.stringify(readBundle().extra);
        applyExtra(cloud.extra, true);
        if (JSON.stringify(readBundle().extra) !== beforeExtra) localChanged = true;
        if (JSON.stringify(readBundle().extra) !== JSON.stringify(cloud.extra)) await upload(user.id);
      }
    } else { // 一律合併（完成聯集/分數取高），避免 lastSynced 誤判漏同步
      // 兩邊都動過 / 首次登入兩邊都有：union + max 合併，誰的進度都不丟
      const local = loadSave();
      const remote = decodeSaveString(cloud.main);
      // 本機剛清檔（全零）且雲端仍是上次同步那份＝使用者有意重置
      // （NEWGAME combo / WIN 後清檔）：直接上傳清零，不可 union 把
      // 已清掉的進度從雲端復活。雲端若已被另一台推進（與 lastSeen
      // 不同）則仍走合併，保住另一台的新進度。
      let lastSeenMain: string | null = null;
      try { lastSeenMain = (JSON.parse(lastSeenBundle) as CloudBundle).main; } catch { /* 首次同步 */ }
      // lastSeenBundle 只在記憶體：清檔後立刻關頁（pagehide 補送不保證
      // 完成）再重開，它是空的，只靠它判斷清零會被 union 復活。持久化
      // 的 lastSynced 同樣代表「雲端自上次同步後沒被另一台動過」，一併認。
      if (remote && local && local.completed.size === 0 && local.points === 0
          && (remote.completed.size > 0 || remote.points > 0)
          && (lastSeenMain === cloud.main || lastSynced === cloud.main)) {
        // 記下清檔時間隨 bundle 上雲：另一台看到較新的 clearedAt 且本機
        // 自上次同步後沒推進，就接受清零，不可用 union 把舊進度復活上傳。
        try { localStorage.setItem('Ben10_BattleReady_clearedAt', String(Date.now())); } catch { /* 略過 */ }
        await upload(user.id);
      } else if (remote && local && remote.completed.size === 0 && remote.points === 0
          && (local.completed.size > 0 || local.points > 0)
          && parseInt(cloud.extra['Ben10_BattleReady_clearedAt'] ?? '0', 10)
             > parseInt(localStorage.getItem('Ben10_BattleReady_clearedAt') ?? '0', 10)
          && lastSynced === localMain) {
        // 另一台清了檔、本機自上次同步後沒新進度：接受清零（含附加 key）。
        // 本機若已推進（localMain !== lastSynced）則走下方合併，保住新進度。
        if (cloud.main) localStorage.setItem(MAIN_KEY, cloud.main);
        applyExtra(cloud.extra, false);
        localChanged = true;
        try { localStorage.setItem(lastSyncedKey(user.id), cloud.main ?? ''); } catch { /* 略過 */ }
      } else if (remote) {
        applyExtra(cloud.extra, true);
        const merged = new Set([...(local?.completed ?? []), ...remote.completed]);
        const points = Math.max(local?.points ?? 0, remote.points);
        const before = localMain;
        saveGame(merged, points);
        localChanged = localStorage.getItem(MAIN_KEY) !== before;
        await upload(user.id);
      } else if (localMain) {
        await upload(user.id);
      }
    }
    initialSyncedFor = user.id;
    lastSeenBundle = bundleString();
    // 下載/合併改了本機存檔時，遊戲 session 已載入舊值：重整一次套用。
    // 重整後本機==雲端==lastSynced，不會再觸發，不會無限重整。
    if (localChanged) location.reload();
  } finally {
    syncing = false;
  }
}

// 遊玩中存檔變化自動同步（登入狀態下每 5 秒檢查；切背景/關頁補送）。
// 不可直接 upload：另一台裝置可能已推進雲端，這台的舊存檔一有變化就
// 整包上傳會把對方進度蓋掉（兩台同時開著時最容易發生）。改走
// syncSave(true) 的三方判斷：只有本機動過才上傳、只有雲端動過就
// 下載、兩邊都動過就 union+max 合併，兩邊最後變成同一份。
async function flushIfChanged(){
  if (!currentUserId || syncing || initialSyncedFor !== currentUserId) return;
  if (bundleString() === lastSeenBundle) return;
  await syncSave(true);
}
if (typeof window !== 'undefined') {
  setInterval(() => { void flushIfChanged(); }, 5000);
  setInterval(() => { if (currentUserId && initialSyncedFor === currentUserId) void syncSave(true); }, 15000); // 定期拉雲端，另一台進度自動同步
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) void flushIfChanged();
    // 切回這個分頁/捷徑時主動拉一次：另一台剛玩完的進度直接同步過來，
    // 不用重整或重新登入才看得到。
    else if (currentUserId && initialSyncedFor === currentUserId) void syncSave(true);
  });
  window.addEventListener('focus', () => {
    if (currentUserId && initialSyncedFor === currentUserId) void syncSave(true);
  });
  window.addEventListener('pagehide', () => { void flushIfChanged(); });
}
export function mountAuthUI(){
  const bar=document.createElement('div');
  bar.style.cssText='position:fixed;top:4px;left:4px;z-index:9999;font-family:Arial,sans-serif';
  bar.innerHTML='<button id="authBtn" style="background:#111;color:#7CFC00;border:2px solid #7CFC00;padding:2px 6px;font-size:10px;opacity:.85;border-radius:6px;cursor:pointer;font-weight:bold">LOGIN</button>';
  document.body.appendChild(bar);
  const panel=document.createElement('div');
  panel.style.cssText='display:none;position:fixed;inset:0;background:rgba(0,0,0,.7);z-index:10000;align-items:center;justify-content:center;font-family:Arial,sans-serif';
  panel.innerHTML=`<div style="background:#111;border:2px solid #7CFC00;border-radius:10px;padding:24px;width:280px;color:#fff">
    <div style="font-weight:bold;color:#7CFC00;margin-bottom:12px">BATTLE READY 2</div>
    <input id="authEmail" placeholder="Email" style="width:100%;margin-bottom:8px;padding:8px;box-sizing:border-box">
    <input id="authPass" type="password" placeholder="Password" style="width:100%;margin-bottom:12px;padding:8px;box-sizing:border-box">
    <button id="authLogin" style="width:100%;padding:8px;background:#7CFC00;border:none;font-weight:bold;cursor:pointer;margin-bottom:8px">LOGIN</button>
    <button id="authSignup" style="width:100%;padding:8px;background:#333;color:#fff;border:none;cursor:pointer;margin-bottom:8px">REGISTER</button>
    <button id="authGoogle" style="width:100%;padding:8px;background:#fff;border:none;cursor:pointer;margin-bottom:8px">Continue with Google</button>
    <button id="authClose" style="width:100%;padding:6px;background:none;color:#aaa;border:none;cursor:pointer">Close</button>
    <div id="authMsg" style="color:#ff6666;font-size:12px;margin-top:6px"></div></div>`;
  document.body.appendChild(panel);
  const $=(id:string)=>document.getElementById(id)!;
  const refresh=async()=>{const {data:{user}}=await supabase.auth.getUser();
    authLabel=user?(user.email??'PLAYER').split('@')[0]+' · OUT':'LOGIN'; $('authBtn').textContent=authLabel; if(user) syncSave();};
  $('authBtn').onclick=async()=>{const {data:{user}}=await supabase.auth.getUser();
    if(user){await supabase.auth.signOut();currentUserId=null;initialSyncedFor=null;lastSeenBundle='';refresh();} else panel.style.display='flex';};
  $('authClose').onclick=()=>panel.style.display='none';
  $('authLogin').onclick=async()=>{const {error}=await supabase.auth.signInWithPassword({email:($('authEmail') as HTMLInputElement).value,password:($('authPass') as HTMLInputElement).value});
    if(error)$('authMsg').textContent=error.message; else{panel.style.display='none';refresh();}};
  $('authSignup').onclick=async()=>{const {error}=await supabase.auth.signUp({email:($('authEmail') as HTMLInputElement).value,password:($('authPass') as HTMLInputElement).value,options:{emailRedirectTo:location.origin}});
    $('authMsg').textContent=error?error.message:'Check your email to confirm.';};
  $('authGoogle').onclick=()=>supabase.auth.signInWithOAuth({provider:'google',options:{redirectTo:location.origin}});
  supabase.auth.onAuthStateChange(()=>refresh()); refresh();
}
