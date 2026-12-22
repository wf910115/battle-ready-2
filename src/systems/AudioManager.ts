import Phaser from 'phaser';
import { ensureAudioFile } from './ensureAudio';

/**
 * class_AudioManager（1_65.ls）照搬：
 * - CHANNEL_COUNT = 8 個聲道；優先權 NONE=0 / LOW=1 / HIGH=2 / UNINTERRUPTIBLE=3
 * - playSound(mem, vol, pri)：vol 預設 100、pri 預設 NONE；vol<=0 或 >100 不播回 0
 * - 聲道選擇：由 1 掃到 8，第一個空聲道直接用；全滿時只搶「優先權比新音效低」
 *   的聲道中優先權最低者（同級不搶，LOW 音效滿 8 個時新的 LOW 直接丟棄）；
 *   註：原版第二層挑選直接比 symbol（1_65.ls:118 channelPriorities 存 symbol），
 *   symbol `<` 語意未記載、不可證實；此處以數值比（作者意圖，且與 symbol ID
 *   序假設在可達情境一致——NONE 佔用者實務不存在，僅字母序假設會在 8 聲道
 *   全滿+HIGH/LOW 並存時改搶 HIGH）；
 *   BGM / messaging_popup 為 UNINTERRUPTIBLE，不會被一般音效搶走。
 * - 音量換算：Director sound.volume = integer(vol * 2.55)（0-255 階，1_65.ls:52），
 *   Lingo integer() 為四捨五入，Phaser 音量 = round(vol*2.55)/255（如 vol30 -> 77/255）。
 * - stepFrame（actorList 每幀 30fps）：fade 逐幀 vol ±= (end-start)/dur，
 *   到達 end 後 FADE_NONE；fadeOut 到 0 時 clearChannel。
 *   原版呼叫 fadeOutSound(music_intro, 0, 0.5) 與 stopMusic 的 dur=1.0，
 *   依公式皆為下一幀即到 0（原版行為，照公式不自行改成秒數）。
 * - stopSound / isPlaying 以 eventID（整數）或 member（key）查找第一個符合聲道。
 * - 聲道音效播完（not isBusy）於 stepFrame 清除。
 * 缺檔 fallback：key 不在 audio cache 時回 0 不播、不崩潰（安全 fallback）。
 */
export const PRI = { NONE: 0, LOW: 1, HIGH: 2, UNINTERRUPTIBLE: 3 } as const;

interface Channel {
  eventId: number;
  key: string | null;
  vol: number;
  pri: number;
  sound: Phaser.Sound.BaseSound | null;
  loop: boolean;
  fadeDir: 'none' | 'in' | 'out';
  fadeDur: number;
  fadeStart: number;
  fadeEnd: number;
}

const emptyChannel = (): Channel => ({
  eventId: 0, key: null, vol: 0, pri: 0, sound: null, loop: false,
  fadeDir: 'none', fadeDur: 0, fadeStart: 0, fadeEnd: 0,
});

export class AudioManager {
  private static readonly CHANNEL_COUNT = 8;
  private channels: Channel[] = Array.from({ length: AudioManager.CHANNEL_COUNT }, emptyChannel);
  private eventCounter = 0;

  constructor(private scene: Phaser.Scene) {}

  private clearChannel(i: number): void {
    const ch = this.channels[i];
    if (ch.sound) { ch.sound.stop(); ch.sound.destroy(); }
    this.channels[i] = emptyChannel();
  }

  private setChannelVolume(i: number, vol: number): void {
    const ch = this.channels[i];
    ch.vol = vol;
    (ch.sound as Phaser.Sound.WebAudioSound | null)?.setVolume?.(Math.round(vol * 2.55) / 255);
  }

  /** playSound（1_65.ls）；loop 為 Director member 本身的 loop 屬性（music_*） */
  playSound(key: string, vol = 100, pri: number = PRI.NONE, loop = false): number {
    if (!key || vol <= 0 || vol > 100) return 0;
    if (!this.scene.cache.audio.exists(key)) {
      // 缺檔 ensure-only（第135輪）：背景重載供下次播放，短音不
      // pending 補播防錯拍；長音/BGM 補播由呼叫端 pending 機制
      ensureAudioFile(this.scene, key);
      return 0;
    }
    let chan = -1;
    for (let i = 0; i < AudioManager.CHANNEL_COUNT; i++) {
      const ch = this.channels[i];
      if (ch.key === null) { chan = i; break; }
      if (pri > ch.pri) {
        if (chan >= 0) {
          if (ch.pri < this.channels[chan].pri) chan = i;
        } else chan = i;
      }
    }
    if (chan < 0) return 0;
    this.clearChannel(chan);
    const sound = this.scene.sound.add(key);
    const ch = this.channels[chan];
    ch.key = key;
    ch.pri = pri;
    ch.loop = loop;
    ch.sound = sound;
    this.setChannelVolume(chan, vol);
    (sound as Phaser.Sound.WebAudioSound).loop = loop; // 明確設 loop（music_* member loop 屬性）
    sound.play({ volume: Math.round(vol * 2.55) / 255, loop });
    this.eventCounter++;
    ch.eventId = this.eventCounter;
    return this.eventCounter;
  }

  private findChannel(arg: number | string): number {
    return this.channels.findIndex((ch) =>
      typeof arg === 'number' ? ch.eventId === arg && arg !== 0 : ch.key === arg);
  }

  stopSound(arg: number | string): void {
    const i = this.findChannel(arg);
    if (i >= 0) this.clearChannel(i);
  }

  stopAllSounds(): void {
    for (let i = 0; i < AudioManager.CHANNEL_COUNT; i++) this.clearChannel(i);
  }

  isPlaying(arg: number | string): boolean {
    return this.findChannel(arg) >= 0;
  }

  /** 該曲是否正 fadeOut（stopMusic 後聲道尚存但即將消失） */
  isFadingOut(key: string): boolean {
    const i = this.findChannel(key);
    return i >= 0 && this.channels[i].fadeDir === 'out';
  }

  fadeOutSound(arg: number | string, endVol: number, dur: number): void {
    const i = this.findChannel(arg);
    if (i < 0) return;
    const ch = this.channels[i];
    if (endVol >= ch.vol) return;
    ch.fadeStart = ch.vol;
    ch.fadeEnd = endVol;
    ch.fadeDir = 'out';
    ch.fadeDur = dur;
  }

  fadeInEvent(arg: number | string, endVol: number, dur: number): void {
    const i = this.findChannel(arg);
    if (i < 0) return;
    const ch = this.channels[i];
    if (endVol <= ch.vol) return;
    ch.fadeStart = ch.vol;
    ch.fadeEnd = endVol;
    ch.fadeDir = 'in';
    ch.fadeDur = dur;
  }

  getEventID(key: string): number {
    const i = this.findChannel(key);
    return i >= 0 ? this.channels[i].eventId : 0;
  }

  /** stepFrame（1_65.ls）：每幀（30fps）呼叫 */
  stepFrame(): void {
    for (let i = 0; i < AudioManager.CHANNEL_COUNT; i++) {
      const ch = this.channels[i];
      if (!ch.eventId) continue;
      if (ch.fadeDir === 'in') {
        let vol = ch.vol + (ch.fadeEnd - ch.fadeStart) / ch.fadeDur;
        if (vol > ch.fadeEnd) vol = ch.fadeEnd;
        this.setChannelVolume(i, vol);
        if (vol === ch.fadeEnd) { ch.fadeDir = 'none'; ch.fadeDur = 0; ch.fadeStart = 0; ch.fadeEnd = 0; }
      } else if (ch.fadeDir === 'out') {
        let vol = ch.vol - (ch.fadeStart - ch.fadeEnd) / ch.fadeDur;
        if (vol < ch.fadeEnd) vol = ch.fadeEnd;
        this.setChannelVolume(i, vol);
        if (vol === ch.fadeEnd) {
          if (vol === 0) { this.clearChannel(i); continue; }
          ch.fadeDir = 'none'; ch.fadeDur = 0; ch.fadeStart = 0; ch.fadeEnd = 0;
        }
      }
      // isPaused：切分頁 pauseAll 後聲道非 isPlaying，保險不可誤判播完重播；
      // sound.locked（自動播放未解鎖）時 play 不會真的播，保留聲道等解鎖，
      // 不每幀重試、也不誤清
      if (ch.sound && !ch.sound.isPlaying && !ch.sound.isPaused && !this.scene.sound.locked) {
        // loop 保險：loop 音效（music_* BGM、boss_spin）應無限循環，若
        // 瀏覽器/Phaser loop 失效播完，直接重播不清除聲道
        // （用戶 2026-12-21 回報大廳 BGM 停止；boss_spin 0.404s 靠 loop）。
        // fadeIn 中播完照樣重播；僅 fadeOut 到 0（即將清除）不重播
        if (ch.loop && !(ch.fadeDir === 'out' && ch.fadeEnd === 0)) {
          (ch.sound as Phaser.Sound.WebAudioSound).loop = true;
          ch.sound.play({ volume: Math.round(ch.vol * 2.55) / 255, loop: true });
        } else this.clearChannel(i); // not isBusy
      }
    }
  }
}

/** 全域單例（prepareMovie 1_111.ls：audioMgr 掛 actorList，全場景共用） */
let instance: AudioManager | null = null;
export function audioMgr(scene: Phaser.Scene): AudioManager {
  if (!instance) instance = new AudioManager(scene);
  else (instance as unknown as { scene: Phaser.Scene }).scene = scene;
  return instance;
}
