import { createClient } from '@supabase/supabase-js';
export const supabase = createClient('https://nkhqlnizorsgidicdhwd.supabase.co','sb_publishable_e1Ywm5sQhHjdgc9nwbyX_w_0kYIBFZ6');
export async function syncSave(){
  const {data:{user}} = await supabase.auth.getUser(); if(!user) return;
  const local = localStorage.getItem('Ben10_BattleReady');
  const {data} = await supabase.from('saves').select('data').eq('user_id',user.id).maybeSingle();
  if(data?.data && !local) localStorage.setItem('Ben10_BattleReady', data.data);
  else if(local) await supabase.from('saves').upsert({user_id:user.id,data:local});
}
export function mountAuthUI(){
  const bar=document.createElement('div');
  bar.style.cssText='position:fixed;top:8px;left:8px;z-index:9999;font-family:Arial,sans-serif';
  bar.innerHTML='<button id="authBtn" style="background:#111;color:#7CFC00;border:2px solid #7CFC00;padding:6px 14px;border-radius:6px;cursor:pointer;font-weight:bold">LOGIN</button>';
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
    if(user){await supabase.auth.signOut();refresh();} else panel.style.display='flex';};
  $('authClose').onclick=()=>panel.style.display='none';
  $('authLogin').onclick=async()=>{const {error}=await supabase.auth.signInWithPassword({email:($('authEmail') as HTMLInputElement).value,password:($('authPass') as HTMLInputElement).value});
    if(error)$('authMsg').textContent=error.message; else{panel.style.display='none';refresh();}};
  $('authSignup').onclick=async()=>{const {error}=await supabase.auth.signUp({email:($('authEmail') as HTMLInputElement).value,password:($('authPass') as HTMLInputElement).value});
    $('authMsg').textContent=error?error.message:'Check your email to confirm.';};
  $('authGoogle').onclick=()=>supabase.auth.signInWithOAuth({provider:'google',options:{redirectTo:location.origin}});
  supabase.auth.onAuthStateChange(()=>refresh()); refresh();
}
