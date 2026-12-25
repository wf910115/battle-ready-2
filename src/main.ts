import Phaser from 'phaser';
import { inject } from '@vercel/analytics';
import { BootScene } from './scenes/BootScene';
import { GameScene } from './scenes/GameScene';
import { MenuScene } from './scenes/MenuScene';

// Initialize Vercel Web Analytics
inject();

/**
 * 原版 Battle Ready 畫布為 600x400 原生解析度（素材原尺寸 1:1、不拉伸），
 * 原生 600x400，顯示以 CSS 整數倍放大（見 index.html fitCanvas，2026-12-22 用戶要求畫質增強）。
 */
const VIEW_W = 600;
const VIEW_H = 400;

const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: 'game',
  width: VIEW_W,
  height: VIEW_H,
  // 像素圖塊（tilesets）與 2D 圖檔保留銳利邊緣、不做平滑模糊。
  // 若之後角色圖改走動畫清晰度且覺得邊緣太鋸齒，把 pixelArt 改成 false 即可
  //（或改用 render: { antialias: true, roundPixels: false }）。
  pixelArt: false,
  render: { antialias: true, roundPixels: false },
  backgroundColor: '#2b332a',
  scale: {
    mode: Phaser.Scale.NONE, // 邏輯 600x400 原生，backing store 依 DPR 超取樣平滑邊界
    autoCenter: Phaser.Scale.CENTER_BOTH,
  },
  // 方向鍵/Space 全程 capture（preventDefault 防捲頁），含 Boot/Menu 階段
  input: { keyboard: { capture: [32, 38, 40, 37, 39] } }, // SPACE/UP/DOWN/LEFT/RIGHT
  physics: { default: 'arcade', arcade: { gravity: { x: 0, y: 0 }, debug: false } },
  // 原版 tempo 30fps（1_111.ls puppetTempo）：渲染鎖 30，移動步進與切幀
  // 同步，避免高刷新率下影格平移/殘影感
  fps: { target: 30, forceSetTimeOut: true },
  scene: [BootScene, MenuScene, GameScene],
});

// 失焦但可見時遊戲照跑（原版無暫停、KeyManager 輪詢送 keyUp），音效不
// suspend，避免「靜音照跑」；切分頁（hidden）須主動凍結：forceSetTimeOut
// 走 setTimeout 非 RAF，hidden 時僅被節流至約 1 次/秒、遊戲仍會以約
// 1 邏輯幀/秒推進（能量/AI/死亡照跑），故 loop.sleep() 凍結、回來 wake
// （wake 首幀 delta 由各累積器 cap 3/feedDiscard 吸收，不跳幀）
game.sound.pauseOnBlur = false;
let audioRetryArmed = false;
// AudioContext 非 running 時 resume＋必要時掛手勢重試（visibility 回
// 前景與 onstatechange 共用，見下）
function resumeAudioContext(): void {
  const ctx = (game.sound as Phaser.Sound.WebAudioSoundManager).context;
  // closed 為終態（僅 game.destroy 會 close、本專案不 destroy），
  // resume 必 reject；不守衛則 armRetry 每按一鍵無限重試（第128輪）
  if (ctx && ctx.state !== 'running' && ctx.state !== 'closed') {
      // resume 失敗（行動裝置 interrupted 需手勢）時 resumeAll 建的
      // source 不出聲但 isPlaying=true，loop 保險永不觸發、BGM 永久
      // 靜音；掛一次性手勢再 resume+resumeAll 自癒。手勢重試須同步
      // 掛上：resume() Promise 在取得手勢前可能一直 pending 不
      // settle，等 then 才掛永遠掛不上（第85輪）。旗標防多次回
      // 前景累積多對監聽；retry 後仍非 running 重新掛
      const armRetry = () => {
        if (audioRetryArmed) return;
        audioRetryArmed = true;
        const retry = () => {
          document.removeEventListener('pointerdown', retry);
          document.removeEventListener('keydown', retry);
          audioRetryArmed = false;
          if (document.hidden) return;
          // resumeAll 須等 context 真正 running：非 running 時同步
          // resumeAll 建的 source 不出聲但 isPlaying=true，之後
          // context 轉 running 也不會再補救、BGM 永久靜音（第124輪）
          void ctx.resume().then(() => {
            if (ctx.state === 'running') {
              // Phaser 一次性 unlock handler 失敗後 locked 永不清，
              // AudioManager 守衛使死聲道永不回收；自癒成功同步清
              (game.sound as { locked: boolean }).locked = false; // 型別唯讀，執行期為一般屬性
              if (!document.hidden) game.sound.resumeAll();
            } else if (ctx.state !== 'closed') armRetry();
          }).catch(() => { if (ctx.state !== 'closed') armRetry(); });
        };
        document.addEventListener('pointerdown', retry);
        document.addEventListener('keydown', retry);
      };
    armRetry();
    void ctx.resume().then(() => {
      // 同 retry：context running 後才 resumeAll（pauseAll 過的聲音
      // 延後至此才 resume，語意正確；hidden 期間不 resume）
      if (ctx.state === 'running') {
        (game.sound as { locked: boolean }).locked = false; // 型別唯讀，執行期為一般屬性 // 同上：自癒成功清 locked
        if (!document.hidden) game.sound.resumeAll();
      }
    }).catch(() => { /* locked 時靠手勢重試 */ });
  }
}
// context 已 running（或無 WebAudio context）才同步 resumeAll；
// 非 running 交給 resumeAudioContext 的完成回呼，不同步建死 source
function resumeSounds(): void {
  const ctx = (game.sound as Phaser.Sound.WebAudioSoundManager).context;
  if (!ctx || ctx.state === 'running') game.sound.resumeAll();
  else resumeAudioContext();
}
// 回前景喚醒：wake() 會立即 tick 一幀且不重置 lastTime，該幀 rawDelta
// 等於整段背景時間，loop.time 一次跳進（場景 clock/tween 時間軸全跳）、
// delta 平滑歷史被污染，回來後數秒步進節奏不穩（用戶 2026-12-22 回報
// 切分頁回來卡頓）。先 resetDelta 把 lastTime/歷史歸位再 wake，首幀
// delta≈0、之後照 30fps 平穩推進；已 running 時 wake 為 no-op、
// resetDelta 亦無害（同 focus() 路徑）
function wakeLoop(): void {
  game.loop.resetDelta();
  game.loop.wake();
}
// 音訊恢復延後一幀：回前景首幀同時要重畫（背景期間 GPU 紋理可能被
// 系統回收、首幀重上傳），同步 resumeAll 建 source 與首幀渲染擠在
// 同一幀放大卡頓；延後至下一幀 BGM 晚約 16ms 無感
function resumeSoundsDeferred(): void {
  requestAnimationFrame(() => { if (!document.hidden) resumeSounds(); });
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { game.loop.sleep(); game.sound.pauseAll(); }
  else {
    wakeLoop();
    // 行動裝置切 App 使 AudioContext 進 interrupted/suspended 後，
    // resumeAll 不會 resume context（pauseOnBlur=false 亦擋 onFocus
    // 恢復路徑），須主動 resume，否則 BGM 永久靜音
    resumeSoundsDeferred();
  }
});
// 來電/Siri/音訊路由切換可使 context 進 interrupted 而頁面仍可見：
// 無 visibilitychange、sound isPlaying 仍 true 使 loop 保險不觸發、
// BGM 靜音至切分頁（第108輪稽核）。onstatechange 主動 resume；
// hidden 期間不處理（回前景 visibility 路徑涵蓋）
{
  const ctx = (game.sound as Phaser.Sound.WebAudioSoundManager).context;
  if (ctx) {
    ctx.addEventListener('statechange', () => {
      if (!document.hidden && ctx.state !== 'running') {
        resumeAudioContext(); // running 後由完成回呼 resumeAll，不同步建死 source
      }
    });
  }
}
// 開機即 suspended 時先 arm 手勢重試：原僅 visibility/statechange
// 才呼叫，唯一解鎖靠 Phaser 一次性 unlock handler，首次手勢
// resume reject 後監聽全移除、無路徑再 resume 直到切分頁，
// locked 永不清使死聲道佔滿（第126輪）
if (!document.hidden) resumeAudioContext();
// bfcache 還原部分瀏覽器只送 pageshow 不送 visibilitychange，
// loop.sleep/pauseAll 無喚醒會凍結+靜音；兩者皆冪等（第126輪）
window.addEventListener('pageshow', (e) => {
  if (e.persisted && !document.hidden) { wakeLoop(); resumeSoundsDeferred(); }
});
// 以背景分頁開啟（Ctrl+點擊/還原工作階段）文件初始即 hidden、無
// visibilitychange，loop 照常啟動以節流約 1 幀/秒推進；READY 在
// loop.start 之前 sleep 為 no-op，故首幀 POST_STEP 後補檢查
game.events.once(Phaser.Core.Events.POST_STEP, () => {
  if (document.hidden) { game.loop.sleep(); game.sound.pauseAll(); }
});
