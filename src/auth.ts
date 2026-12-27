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
];
interface CloudBundle { main: string | null; extra: Record<string, string | null> }
let currentUserId: string | null = null;
let syncing = false;
let initialSyncedFor: string | null = null;

function lastSyncedKey(uid: string) { return `Ben10_cloud_synced_${uid}`; }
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
async function upload(uid: string): Promise<boolean> {
  const bundle = readBundle();
  const { error } = await supabase.from('saves')
    .upsert({ user_id: uid, data: JSON.stringify({ v: 2, ...bundle }) });
  if (error) return false;
  try { localStorage.setItem(lastSyncedKey(uid), bundle.main ?? ''); } catch { /* 略過 */ }
  return true;
}
function applyExtra(extra: Record<string, string | null>, merge: boolean) {
  for (const k of EXTRA_KEYS) {
    if (!(k in extra)) continue;
    const cloudVal = extra[k];
    if (!merge) {
      if (cloudVal === null) localStorage.removeItem(k);
      else localStorage.setItem(k, cloudVal);
    } else if (k.endsWith('encounterDoneForCount')) {
      const cur = parseInt(localStorage.getItem(k) ?? '0', 10) || 0;
      const inc = parseInt(cloudVal ?? '0', 10) || 0;
      localStorage.setItem(k, String(Math.max(cur, inc)));
    } else if (k.endsWith('stage2completed')) {
      try {
        const cur = JSON.parse(localStorage.getItem(k) ?? '[]') as unknown[];
        const inc = JSON.parse(cloudVal ?? '[]') as unknown[];
        localStorage.setItem(k, JSON.stringify([...new Set([...cur, ...inc])]));
      } catch { /* 格式壞就保留本機 */ }
    } else if (cloudVal !== null && localStorage.getItem(k) === null) {
      localStorage.setItem(k, cloudVal);
    }
  }
}

export async function syncSave(){
  const {data:{user}} = await supabase.auth.getUser(); if(!user) return;
  currentUserId = user.id;
  if (syncing || initialSyncedFor === user.id) return;
  syncing = true;
  try {
    const {data} = await supabase.from('saves').select('data').eq('user_id',user.id).maybeSingle();
    const cloud = parseCloud(data?.data ?? null);
    const localMain = localStorage.getItem(MAIN_KEY);
    const lastSynced = localStorage.getItem(lastSyncedKey(user.id));
    let localChanged = false;
    if (!cloud?.main) {
      if (localMain) await upload(user.id);
    } else if (cloud.main === localMain) {
      try { localStorage.setItem(lastSyncedKey(user.id), localMain ?? ''); } catch { /* 略過 */ }
    } else if (lastSynced !== null && cloud.main === lastSynced) {
      await upload(user.id); // 只有本機動過（含清檔）：上傳，不合併免復活
    } else if (lastSynced !== null && (localMain ?? '') === lastSynced) {
      // 只有雲端動過：整包下載取代
      applyExtra(cloud.extra, false);
      localStorage.setItem(MAIN_KEY, cloud.main);
      try { localStorage.setItem(lastSyncedKey(user.id), cloud.main); } catch { /* 略過 */ }
      localChanged = true;
    } else {
      // 兩邊都動過 / 首次登入兩邊都有：union + max 合併，誰的進度都不丟
      const local = loadSave();
      const remote = decodeSaveString(cloud.main);
      if (remote) {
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
    // 下載/合併改了本機存檔時，遊戲 session 已載入舊值：重整一次套用。
    // 重整後本機==雲端==lastSynced，不會再觸發，不會無限重整。
    if (localChanged) location.reload();
  } finally {
    syncing = false;
  }
}

// 遊玩中存檔變化自動上傳（登入狀態下每 5 秒檢查；切背景/關頁補送）
async function flushIfChanged(){
  if (!currentUserId || syncing || initialSyncedFor !== currentUserId) return;
  const localMain = localStorage.getItem(MAIN_KEY) ?? '';
  if (localMain === (localStorage.getItem(lastSyncedKey(currentUserId)) ?? '')) return;
  syncing = true;
  try { await upload(currentUserId); } finally { syncing = false; }
}
if (typeof window !== 'undefined') {
  setInterval(() => { void flushIfChanged(); }, 5000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) void flushIfChanged();
  });
  window.addEventListener('pagehide', () => { void flushIfChanged(); });
}
export function mountAuthUI(){
  const bar=document.createElement('div');
  bar.style.cssText='position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:9999;font-family:Arial,sans-serif';
  bar.innerHTML='<button id="authBtn" style="background:#111;color:#7CFC00;border:2px solid #7CFC00;padding:3px 8px;font-size:12px;border-radius:6px;cursor:pointer;font-weight:bold">LOGIN</button>';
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
    $('authBtn').textContent=user?(user.email??'PLAYER')+' · LOGOUT':'LOGIN'; if(user) syncSave();};
  $('authBtn').onclick=async()=>{const {data:{user}}=await supabase.auth.getUser();
    if(user){await supabase.auth.signOut();currentUserId=null;initialSyncedFor=null;refresh();} else panel.style.display='flex';};
  $('authClose').onclick=()=>panel.style.display='none';
  $('authLogin').onclick=async()=>{const {error}=await supabase.auth.signInWithPassword({email:($('authEmail') as HTMLInputElement).value,password:($('authPass') as HTMLInputElement).value});
    if(error)$('authMsg').textContent=error.message; else{panel.style.display='none';refresh();}};
  $('authSignup').onclick=async()=>{const {error}=await supabase.auth.signUp({email:($('authEmail') as HTMLInputElement).value,password:($('authPass') as HTMLInputElement).value,options:{emailRedirectTo:location.origin}});
    $('authMsg').textContent=error?error.message:'Check your email to confirm.';};
  $('authGoogle').onclick=()=>supabase.auth.signInWithOAuth({provider:'google',options:{redirectTo:location.origin}});
  supabase.auth.onAuthStateChange(()=>refresh()); refresh();
}
