import Phaser from 'phaser';
import { evictLoaderFile, queuedLoaderFile } from '../scenes/BootScene';

/**
 * 中央音檔背景重載（第135輪，原 GameScene.ensureBgmTrack 與
 * MenuScene.ensureIntroMusic 兩份複本抽共用）：Boot stall 丟棄/遲到
 * 的音檔缺席時 queue 重載，in-flight/失敗冷卻各 25 秒跨場景共用
 * （shutdown 不 abort XHR，舊請求照常下載；冷卻防 404 以 30fps 狂
 * 重試）。短音缺檔由 AudioManager.playSound ensure-only 觸發（不
 * pending 補播防錯拍）；長音/BGM/橫幅的 pending 補播機制在呼叫端。
 * 白名單=Boot 音訊清單 44 + Menu 三音 + 延後 BGM 三曲：動態 key
 * （def.sound/spec.sfx 等）傳入非音訊鍵時靜默略過，不對不存在的
 * wav 發請求。失敗只警告不崩潰（安全 fallback）。
 */
const AUDIO_KEYS = new Set([
  'music_bg1', 'music_bg2', 'music_bg3', 'music_intro', 'music_mainfloor',
  'b10_transformation', 'b10_untransformation', 'b10_punch1', 'b10_punch2',
  'b10_item_pickup', 'b10_health_pickup', 'b10_explosion1', 'b10_explosion2',
  'b10_explosion3', 'b10_explosion4', 'b10_taking_damage',
  'b10_omin_switch', 'b10_omin_hero_sel', 'b10_timertick', 'diamondhead_shoot',
  'diamondhead_splat', 'b10_miss_window', 'b10_big_success', 'b10_game_win',
  'b10_lose', 'b10_locked_mission', 'b10_laser1', 'b10_laser2', 'b10_laser3',
  'boss_spin', 'miss_low', 'b10_countertick', 'b10_death',
  'b10_messaging_popup', 'b10_messaging_popup_dis', 'zap_01', 'b10_punch4',
  'miss_med', 'bot_electriczap', 'b10_throw_fireball', 'tt_explosion_1',
  'stinkfly_shoot', 'stinkfly_splat', 'upgrade_shoot', 'upgrade_hit',
  'wildmuttt_attack', 'b10_shark_attack', 'b10_menubuttondown',
  'b10_menurollover', 'b10_negativeselection',
]);
const STALL_MS = 25000;
// inFlight 存 attempt 身分（第137輪）：舊場景 queue 後未啟動
// （FILE_PENDING）就離場，shutdown 清 loader list 使該檔永不下載，
// 原只記時間戳會擋新場景重試整整 25 秒（pending 補播窗內音檔
// 永遠不來）；換場景且舊檔仍 PENDING/無 file 時接管立即重 queue。
// LOADING 者 XHR 續跑入 cache，不接管避免重複下載
interface AudioAttempt { at: number; scene: Phaser.Scene; file?: Phaser.Loader.File }
const inFlight = new Map<string, AudioAttempt>();
const failedAt = new Map<string, number>();
// orphan loaderror/filecomplete 清理，鍵加場景前綴（舊場景殘留
// closure 的 off() 無害）；新 attempt 註冊前 off 上一 attempt
const cleanups = new Map<string, () => void>();

export function ensureAudioFile(scene: Phaser.Scene, key: string): void {
  if (!AUDIO_KEYS.has(key) || scene.cache.audio.exists(key)) return;
  const prev = inFlight.get(key);
  if (prev && performance.now() - prev.at <= STALL_MS) {
    // FILE_PENDING 且不在目前 loader 集合中即已死，不分場景身分：
    // 場景為單例重用，經 Menu 再進同一 Game 時 prev.scene===scene，
    // 只認換場景會擋重試滿 25 秒（BGM 靜音/pending 窗遺失，第139輪）；
    // 仍在 list 排隊者 queuedLoaderFile 回傳 prev.file 不誤接管
    // 離場期間失敗亦判死（第141輪）：shutdown 清 loaderror listener，
    // 舊請求失敗無通知、failedAt 無人寫，原擋 pending 補播滿 25 秒
    // （45~90 主幀補播窗直接過期）。失敗 state 對照 Phaser 本版：
    // 網路錯誤停 LOADING(11) 且 xhrLoader.onload 已清、HTTP 錯誤停
    // LOADED(12)（成功同步進 PROCESSING(14)，解碼中不可接管）、
    // decodeAudioData 失敗 ERRORED(16)。接管後新 attempt 在場景內
    // 失敗由 onErr 寫冷卻，不狂重試
    const pf = prev.file;
    const deadPending = (pf?.state === 10
        && queuedLoaderFile(scene.load, 'audio', key) !== pf)
      || pf?.state === 12 || pf?.state === 16
      || (pf?.state === 11 && !pf.xhrLoader?.onload)
      || (!pf && prev.scene !== scene);
    if (!deadPending) return;
    // 接管：off 舊場景 attempt 的 listener（其 loader 已 shutdown，
    // off 無害），下方以本場景重新 queue
    cleanups.get(`${prev.scene.sys.settings.key}:${key}`)?.();
    cleanups.delete(`${prev.scene.sys.settings.key}:${key}`);
  }
  const f = failedAt.get(key);
  if (f !== undefined && performance.now() - f <= STALL_MS) return;
  const attempt: AudioAttempt = { at: performance.now(), scene };
  inFlight.set(key, attempt);
  const ck = `${scene.sys.settings.key}:${key}`;
  const onComplete = (): void => {
    scene.load.off('loaderror', onErr);
    cleanups.delete(ck);
    if (inFlight.get(key) === attempt) inFlight.delete(key);
  };
  let myFile: Phaser.Loader.File | undefined;
  const onErr = (file: Phaser.Loader.File): void => {
    if (file.key !== key) return;
    if (myFile && file !== myFile) return; // 舊 attempt 遲到 error 不誤傷本 attempt
    scene.load.off('loaderror', onErr);
    cleanups.delete(ck);
    // 失敗時 filecomplete once 永不觸發，不移除則每次重試多留一個孤兒
    scene.load.off(`filecomplete-audio-${key}`, onComplete);
    if (inFlight.get(key) === attempt) inFlight.delete(key);
    failedAt.set(key, performance.now()); // 冷卻後 pending 分支自動重試
    console.warn(`[ensureAudio] 音檔載入失敗，已略過並使用 fallback：${key}`);
  };
  cleanups.get(ck)?.(); // off 上一 attempt 殘留
  cleanups.set(ck, () => {
    scene.load.off('loaderror', onErr);
    scene.load.off(`filecomplete-audio-${key}`, onComplete);
  });
  scene.load.on('loaderror', onErr);
  scene.load.once(`filecomplete-audio-${key}`, onComplete);
  evictLoaderFile(scene.load, 'audio', key); // stall 掛住舊檔不擋重試
  scene.load.audio(key, `assets/audio/${key}.wav`);
  myFile = queuedLoaderFile(scene.load, 'audio', key);
  attempt.file = myFile; // 跨場景接管判定 FILE_PENDING 用（第137輪）
  scene.load.start(); // 載入中呼叫為 no-op，queue 會接續處理新檔
}
