import Phaser from 'phaser';
import { clearSave, resetSession } from '../systems/SaveManager';
import { audioMgr, PRI } from '../systems/AudioManager';
import { ensureAudioFile } from '../systems/ensureAudio';
import { FLASH_INTRO_ANIM, playFlashAnim } from '../data/flashAnims';
import { bootPending, drainBootPending, evictLoaderFile, queuedLoaderFile } from './BootScene';
import { forgetAllGameTextureInFlight, forgetGameTextureInFlight } from './GameScene';
import { hideMinimap } from '../minimap';

/**
 * 進入遊戲前畫面（原版 class_Screen_*，game.dcr 反編譯 1_80/94/96/97/99/303/304/306.ls）
 * 流程照原版 screenList：TITLE -> INTRO -> CONTROLS -> INSTRUCT_1（任務）
 *   -> INSTRUCT_2（道具）-> LOAD_GAME（GET READY）-> GAME
 * 按鍵照原版：方向鍵移動 bracket 選取、Space 確認、Esc 回上一頁；
 * 預設選取 NEXT（selectionIndex=2），bracket 位置 (240,375)/(360,375) 為腳本原值。
 * 音效照原版：music_intro 音量 30、b10_menubuttondown 40、b10_menurollover 30
 *（Lingo 音量 0-100 換算為 Phaser 0-1）。
 * 所有圖皆 gui cast 原圖、原尺寸不拉伸；缺圖走 BootScene loaderror fallback，
 * 本場景以 textures.exists 檢查，缺圖只跳過該圖、不崩潰。
 * 版面座標照 Director score 全表（hidden_files/score-spans.txt，340 幀）：
 * 標題字 y≈22-28、主圖 loc y≈155-165、說明文字 y=291 起逐行延遲出現
 * （span 內 +5/+7/+12/+18/+19/+26 幀加入）、按鈕 y=375。
 * intro_anim 為 gui cast Flash member（score loc (300,160)），已抽幀接線；
 * LOAD_GAME 主圖為 level_load (300,159)（ben_loading 是 LOAD_LEVEL，見 GameScene）。
 * 標題 anim_play_button filmLoop（gui member 3）與
 * anim_play_button_bracket（member 64）座標照 filmloop-frames.md initialRect。
 */
type Page = 'title' | 'intro' | 'controls' | 'instruct1' | 'instruct2' | 'loadgame';

const NEXT: Record<Page, Page | 'game'> = {
  title: 'intro', intro: 'controls', controls: 'instruct1',
  instruct1: 'instruct2', instruct2: 'loadgame', loadgame: 'game',
};
const PREV: Partial<Record<Page, Page>> = {
  intro: 'title', controls: 'intro', instruct1: 'controls', instruct2: 'instruct1',
};

export class MenuScene extends Phaser.Scene {
  private page: Page = 'title';
  private selectionNext = true; // 原版 selectionIndex=2（NEXT）
  private bracket: Phaser.GameObjects.Image | null = null;
  private loadReady = false;
  private newGameIndex = 0; // clearSavedGameCombo index（1_75/1_99.ls）
  private versionText: Phaser.GameObjects.Text | null = null;
  private versionShown = false; // sprite(4).visible（1_99.ls load/unload/toggle）
  private introFlashLoadAt = 0; private introFlashFailedAt = 0; // intro_anim lazy 重載開始/失敗時刻（跨 create 保留，失敗冷卻同 introMusic）
  private introFallback: Phaser.GameObjects.Image | null = null; // 目前 INTRO 靜圖 fallback（離頁再回時 onLate 用最新者）
  private introLateCleanup: (() => void) | null = null; // intro addtexture once 上一 attempt 清理（離場失敗無通知防孤兒累積）
  private introFlashErrCleanup: (() => void) | null = null;
  private introFlashShownGen = -1; // 本世代 INTRO 動畫已顯示（onLate/recheck 互斥，防雙播疊加）
  private introMusicWanted = false; // music_intro 缺檔待補播（Boot stall 丟棄/遲到）
  // 事件型按鍵失焦 repeat 恢復（第134輪，同 GameScene freshPress）
  private physicallyDown = new Set<string>();
  private padPrevA=false; private repeatRecoveryArmed = false; // 同 GameScene（第135輪）：create 清空不武裝、失焦/hidden 才武裝
  private repeatRecoveryCodes = new Set<string>(); // 第136輪：僅失焦當下按住的鍵+回前景1秒窗
  private recoveryDeadline = 0;
  private freshPress(e: KeyboardEvent): boolean {
    const was = this.physicallyDown.has(e.code);
    this.physicallyDown.add(e.code); // IME 組字中亦登記，結束後 repeat 不誤判
    let recover = false;
    if (e.repeat && !was && this.repeatRecoveryArmed && this.repeatRecoveryCodes.has(e.code)) {
      if (!this.recoveryDeadline) this.recoveryDeadline = performance.now() + 1000;
      recover = performance.now() <= this.recoveryDeadline;
    }
    return !e.isComposing && (!e.repeat || recover);
  }
  private pendingCountertickExpire = 0; // NEWGAME 清存檔回饋音缺檔 pending 補播（第135輪，mainFrame 域）
  // gui 靜圖遲到補建登記（Boot stall drain 背景 re-queue、停留本頁期間
  // 抵達）：gen 世代守衛、depth 捕捉保 z-order（物件原全 depth0 靠插入序，
  // 遲到補建會蓋最上），build 前移除防重入
  private lateGui: { gen: number; key: string; build: () => void }[] = [];
  private imgDepth = 0; private suppressLate = 0;
  private registerLateGui(key: string, build: () => void): void {
    this.lateGui.push({ gen: this.pageGen, key, build });
  }

  constructor() { super('Menu'); }

  private audioClock = 0;
  // main.frame 域（1_80.ls class_Main：frame+1 後 screen.update）：score
  // filmLoop/Flash/文字延遲/bracket 全屬此域，以主幀步進不用牆鐘 timer
  private mainFrame = 0;
  private frameQueue: { due: number; fn: () => void }[] = [];
  private pageGen = 0; // show() 世代：快速來回同頁名時舊延遲回呼失效
  private mainTickers = new Set<() => void>();

  private afterMainFrames(frames: number, fn: () => void): void {
    // 捕捉世代：只以頁名守衛時，INTRO->CONTROLS->INTRO 快速來回會讓
    // 第一次的延遲文字在第二次同頁名下通過守衛、重複生成疊加
    const gen = this.pageGen;
    this.frameQueue.push({ due: this.mainFrame + frames,
      fn: () => { if (gen === this.pageGen) fn(); } });
  }

  private onMainTick(cb: () => void): () => void {
    this.mainTickers.add(cb);
    return () => { this.mainTickers.delete(cb); };
  }

  update(_time: number, delta: number): void {
    const gp=navigator.getGamepads?.().find(g=>g); const pa=!!gp?.buttons[0]?.pressed; if(pa&&!this.padPrevA&&this.page==='title'){this.scale.resize(600,400);this.goNext();} this.padPrevA=pa;
    this.audioClock = Math.min(this.audioClock + delta, 3 * (1000 / 30)); // MAX_STEPS 3，丟棄 backlog
    // 每 render 最多 1 主步（第145輪，比照彈窗第143輪）：Menu 無
    // gameplay，intro_anim 尾段/黑幕/文字 blend 皆 1 幀/格短幀，
    // 批次補步中間幀整段跳過從未畫出；正常 60/30Hz 永不觸發，
    // 僅掉幀時 main 域一致慢放，丟棄多餘整步保留餘數相位
    let menuSteps = 0;
    while (this.audioClock >= 1000 / 30 && menuSteps < 1) {
      menuSteps++;
      this.audioClock -= 1000 / 30;
      this.mainFrame++;
      [...this.mainTickers].forEach((cb) => cb()); // ticker 先於事件排空（固定序）
      const due = this.frameQueue.filter((q) => q.due <= this.mainFrame);
      this.frameQueue = this.frameQueue.filter((q) => q.due > this.mainFrame);
      due.forEach((q) => q.fn());
      audioMgr(this).stepFrame();
      // music_intro 遲到補播：wanted 且音檔已入 cache 且未在播才起
      // （進 game 的 fadeOut 處清 wanted，不違反離場停樂）
      if (this.introMusicWanted) {
        if (this.cache.audio.exists('music_intro')) {
          // 先播後清：8 聲道全 UNINTERRUPTIBLE 時 playSound 回 0，
          // 先清 wanted 會永久遺失補播（第112輪）
          if (audioMgr(this).isPlaying('music_intro')
            || audioMgr(this).playSound('music_intro', 30, PRI.UNINTERRUPTIBLE, true)) {
            this.introMusicWanted = false;
          }
        } else this.ensureIntroMusic(); // 失敗冷卻/stall 逾時後自動重試
      }
      // NEWGAME countertick 缺檔 pending 補播（第135輪）：清存檔唯一
      // 回饋，45 主幀內抵達才補、離開 title 或過期清除防孤兒補播
      if (this.pendingCountertickExpire) {
        if (this.page !== 'title' || this.mainFrame > this.pendingCountertickExpire) {
          this.pendingCountertickExpire = 0;
        } else if (this.cache.audio.exists('b10_countertick')) {
          this.pendingCountertickExpire = 0;
          this.sfx('b10_countertick', 0.9);
        } else ensureAudioFile(this, 'b10_countertick'); // 冷卻邊界屆滿重試（第136輪）
      }
    }
    this.audioClock %= 1000 / 30; // cap1 丟棄多餘整步、保留餘數（第145輪）
  }

  create(): void {
    hideMinimap(); // 小地圖只在遊戲地圖內顯示
    this.mainFrame = 0; this.frameQueue = []; this.mainTickers.clear(); this.audioClock = 0; this.pageGen = 0; this.introFlashShownGen = -1; this.introMusicWanted = false; this.physicallyDown.clear();
    this.repeatRecoveryArmed = false; this.repeatRecoveryCodes.clear(); this.recoveryDeadline = 0; this.pendingCountertickExpire = 0;
    // 離場 LoaderPlugin shutdown 清 listener，舊 attempt 回呼永不觸發、
    // LoadAt 不清會擋重試最長 25 秒；清值+cleanup（failedAt 冷卻保留
    // 防反覆進出連打；舊回呼以時間戳 token 守衛不 clobber 新 attempt）
    this.introFlashErrCleanup?.(); this.introFlashErrCleanup = null;
    this.introLateCleanup?.(); this.introLateCleanup = null;
    this.introFlashLoadAt = 0; this.introFallback = null;
    this.newGameIndex = 0; // NEWGAME combo 每進標題重建（1_75/1_99.ls）
    // 測試捷徑：?skip=1 直接進遊戲（不影響正常流程）
    if (new URLSearchParams(location.search).get('skip') === '1') {
      this.scene.start('Game');
      return;
    }
    // Game 專用大圖集回 Menu 即移除：win_screen 約 14.3MiB、popup
    // 一位約 30MiB、模式 A map-* 約 7.3MiB/張，Menu 皆不引用；不移除
    // 時 WIN 回標題再進 INTRO 與 intro_anim/ben_loading 並存峰值約
    // 130MiB（ben_loading 每場進 Game 都用、保留）。in-flight 遲到
    // 抵達者由 addtexture 守衛即到即移除，同步清 in-flight 記錄
    // 防重進 Game 被 stall 守衛擋重載（第116輪）
    const evictGameOnly = (key: string): void => {
      if (key !== 'flash-win_screen' && !key.startsWith('flash-popup-')
        && !key.startsWith('map-')) return;
      if (this.textures.exists(key)) this.textures.remove(key);
      forgetGameTextureInFlight(key);
    };
    for (const k of this.textures.getTextureKeys()) evictGameOnly(k);
    forgetAllGameTextureInFlight(); // Menu 期間失敗的 in-flight 記錄一併清（第118輪）
    this.textures.on('addtexture', evictGameOnly);
    this.events.once('shutdown', () => this.textures.off('addtexture', evictGameOnly));
    this.input.keyboard!.on('keydown', (e: KeyboardEvent) => {
      if (!this.freshPress(e)) return; // KeyManager 長按不重送；失焦 repeat 恢復第134輪
      this.checkTitleCombos(e);
      this.onKey(e.code);
    });
    this.input.keyboard!.on('keyup', (e: KeyboardEvent) =>
      this.physicallyDown.delete(e.code));
    const onBlur = () => {
      this.repeatRecoveryCodes = new Set(this.physicallyDown);
      this.physicallyDown.clear();
      this.repeatRecoveryArmed = true; this.recoveryDeadline = 0; // 失焦/hidden 後 repeat 恢復武裝（第135/136輪）
      this.input.keyboard?.resetKeys(); // HIDDEN 路徑補 resetKeys 防卡鍵（同 GameScene）
    };
    this.game.events.on(Phaser.Core.Events.BLUR, onBlur);
    this.game.events.on(Phaser.Core.Events.HIDDEN, onBlur); // 切分頁不送 blur（第135輪）
    const onFocus = () => { if (this.repeatRecoveryArmed && !this.recoveryDeadline)
      this.recoveryDeadline = performance.now() + 1000; }; // 恢復窗起算（第136輪）
    this.game.events.on(Phaser.Core.Events.FOCUS, onFocus);
    this.game.events.on(Phaser.Core.Events.VISIBLE, onFocus);
    this.events.once('shutdown', () => {
      this.game.events.off(Phaser.Core.Events.BLUR, onBlur);
      this.game.events.off(Phaser.Core.Events.HIDDEN, onBlur);
      this.game.events.off(Phaser.Core.Events.FOCUS, onFocus);
      this.game.events.off(Phaser.Core.Events.VISIBLE, onFocus);
    });
    drainBootPending(this); // Boot stall 丟棄素材背景 re-queue（正常恆空）
    // 750 主幀週期 recheck 直到清空（比照 Game）：第108輪 inflight/
    // queue 給 25 秒寬限後，Menu 只 drain 一次會跳過寬限中檔案、原
    // inflight 真掛死或 drain 檔失敗時停留標題頁永不重試。直接 push
    // frameQueue 不經 afterMainFrames（其 pageGen 捕捉換頁即失效）
    const recheckBoot = (): void => {
      if (!bootPending.length) return;
      drainBootPending(this);
      if (bootPending.length) {
        this.frameQueue.push({ due: this.mainFrame + 750, fn: recheckBoot });
      }
    };
    if (bootPending.length) {
      this.frameQueue.push({ due: this.mainFrame + 750, fn: recheckBoot });
    }
    const onLateGui = (key: string): void => {
      if (!key.startsWith('gui-')) return;
      const due = this.lateGui.filter((e) => e.key === key && e.gen === this.pageGen);
      this.lateGui = this.lateGui.filter((e) => !due.includes(e));
      due.forEach((e) => e.build());
    };
    this.textures.on('addtexture', onLateGui);
    this.events.once('shutdown', () => this.textures.off('addtexture', onLateGui));
    this.show('title');
  }

  // gui 圖 reg 例外（gui Members.csv，非 floor 中心）：mission_graphic
  // 325x194 reg(162,90)、text_load_1 418x14 reg(211,7)、
  // load_01 7x21 reg(40,10)（score loc 300+6i，見 loadgame）
  private static readonly GUI_REG: Record<string, [number, number]> = {
    'gui-mission_graphic': [162 / 325, 90 / 194],
    'gui-text_load_1': [211 / 418, 7 / 14],
    'gui-load_01': [40 / 7, 10 / 21],
  };

  // score rect 拉伸例外（VWSC 穩態 rect vs PNG 原尺寸，reg 在圖內中心；
  // Director 以 reg 為錨縮放，origin+displaySize 等效）
  private static readonly SCORE_RECT: Record<string, [number, number]> = {
    'gui-items_graphic': [460, 100],
    // text_* 一律原尺寸（2026-12-22 用戶回報第二行字變小：score rect
    // 誤讀使 mission_2/items_2 被縮到約一半寬，移除拉伸）
  };

  private img(x: number, y: number, key: string): Phaser.GameObjects.Image | null {
    const depth = this.imgDepth++;
    if (!this.textures.exists(key)) {
      if (!this.suppressLate) this.registerLateGui(key, () => {
        this.suppressLate++; const o = this.img(x, y, key); this.suppressLate--;
        o?.setDepth(depth);
      });
      return null;
    }
    const img = this.add.image(x, y, key).setDepth(depth); // 原尺寸（score rect 例外見下表）
    // loc 為 reg point：多數 gui 圖 reg=(floor(w/2),floor(h/2))，例外查表
    const reg = MenuScene.GUI_REG[key];
    if (reg) img.setOrigin(reg[0], reg[1]);
    else {
      const f = this.textures.getFrame(key);
      if (f && f.width > 0) {
        img.setOrigin(Math.floor(f.width / 2) / f.width, Math.floor(f.height / 2) / f.height);
      }
    }
    const rect = MenuScene.SCORE_RECT[key];
    if (rect) img.setDisplaySize(rect[0], rect[1]);
    // controls_bg score rect：CONTROLS 頁 602x227、INSTRUCT 頁 602x223
    if (key === 'gui-controls_bg') img.setDisplaySize(602, this.page === 'controls' ? 227 : 223);
    return img;
  }

  /** score black 黑幕（cast2 member17，600x400）：每畫面開頭 4 幀
   * blend 0/79/168/255（INTRO 第二幀 81），alpha=1-blend/255，之後移除 */
  private blackFade(): void {
    const page = this.page;
    const alphas = page === 'intro'
      ? [1, 174 / 255, 87 / 255, 0] : [1, 176 / 255, 87 / 255, 0];
    const obj: Phaser.GameObjects.Image | Phaser.GameObjects.Rectangle =
      this.textures.exists('gui-black')
        ? this.add.image(300, 200, 'gui-black').setDisplaySize(600, 400)
        : this.add.rectangle(300, 200, 600, 400, 0x000000);
    obj.setDepth(1000).setAlpha(alphas[0]);
    // i=-1：show() 由事件呼叫不在 drain 內，下個 update ticker 先於
    // render 執行，i=0 會先推到 alphas[1]、全黑首幀永不上畫面只剩
    // 3 幀（第146輪；Game 版在 drain 內建立故正確 4 幀）
    let i = -1;
    const unsub = this.onMainTick(() => {
      i++;
      if (!obj.active || this.page !== page || i >= alphas.length) { unsub(); obj.destroy(); return; }
      obj.setAlpha(alphas[i]);
    });
  }

  // score 文字異常 rect + blend（VWSC score 逐幀抽值，2026-12-21）：
  // 本頁 11 字皆 8 幀 229->196->163->130->99->66->33->0，異常 rect
  // 恰在首幀與 blend=0 幀、其餘穩態（text_mission_3 全程穩態）
  // [firstRect, lastRect, steadyRect]
  private static readonly TEXT_FADE: Record<string,
    [[number, number], [number, number], [number, number]]> = {
    'gui-text_intro_01': [[567, 52], [567, 52], [582, 14]],
    'gui-text_intro_02': [[526, 10], [526, 10], [537, 14]],
    'gui-text_intro_03': [[523, 10], [523, 10], [581, 14]],
    'gui-text_intro_04': [[206, 10], [206, 10], [213, 14]],
    'gui-text_mission_1': [[389, 23], [389, 23], [407, 11]],
    'gui-text_mission_2': [[346, 10], [346, 10], [505, 14]],
    // text_mission_3 無異常 rect（全程 184x14）
    'gui-text_items_1': [[351, 20], [351, 20], [240, 14]],
    'gui-text_items_2': [[351, 20], [351, 20], [331, 14]],
    'gui-text_load_1': [[413, 23], [413, 23], [418, 14]],
    'gui-text_load_2': [[413, 23], [413, 23], [258, 14]],
  };

  /** score 文字 sprite 延遲加入（span 內 +N 幀，30fps）+ 8 幀 blend 淡入
   * 229->196->163->130->99->66->33->0（alpha=1-blend/255），首幀與
   * blend=0 幀用異常 rect、次幀還原穩態；換頁後 page 守衛 */
  private delayedImg(frames: number, x: number, y: number, key: string): void {
    const page = this.page;
    // show() 為事件/create 建立、span 第0幀下個 update 才 render，
    // delay 為 span 內偏移須 +1（比照 blackFade i=-1/dial/bracket
    // 第148輪；原少 +1 文字與 8 幀淡入整段早 1 幀）（第150輪）
    this.afterMainFrames(frames + 1, () => {
      if (this.page !== page) return;
      this.suppressLate++; const img = this.img(x, y, key); this.suppressLate--;
      if (!img) { // 遲到補建穩態（不重播 fade，時序已過）
        const depth = this.imgDepth - 1;
        this.registerLateGui(key, () => {
          this.suppressLate++; const o = this.img(x, y, key); this.suppressLate--;
          if (!o) return;
          o.setDepth(depth).setAlpha(1);
          const f = MenuScene.TEXT_FADE[key];
          if (f) o.setDisplaySize(f[2][0], f[2][1]);
        });
        return;
      }
      const blends = [229, 196, 163, 130, 99, 66, 33, 0];
      const fade = MenuScene.TEXT_FADE[key];
      const apply = (i: number) => {
        img.setAlpha(1 - blends[Math.min(i, blends.length - 1)] / 255);
        if (fade) {
          const [w, h] = fade[2]; // 穩態尺寸全程不變（異常 rect 會首幀放大跳動）
          img.setDisplaySize(w, h);
        }
      };
      apply(0);
      let i = 0;
      const unsub = this.onMainTick(() => {
        i++;
        // 多跑一幀把 rect 還原穩態（blend 已 0）
        if (!img.active || i > blends.length || (!fade && i >= blends.length)) {
          unsub(); return;
        }
        apply(i);
      });
    });
  }

  private sfx(key: string, vol: number): void {
    audioMgr(this).playSound(key, vol * 100, PRI.LOW); // class_AudioManager 1_65.ls
  }

  private startIntroMusic(): void {
    // 原版 INTRO / LOAD 頁：music_intro 未播放才以音量 30 循環
    if (audioMgr(this).isPlaying('music_intro')) { this.introMusicWanted = false; return; }
    const id = audioMgr(this).playSound('music_intro', 30, PRI.UNINTERRUPTIBLE, true); // 1_96.ls
    // 缺檔（Boot stall 丟棄/遲到）回 0：記 wanted 並背景重載，update 補播，
    // 否則整段停留/整場 session 無 intro 音樂（圖集有 recheck、音樂原無）
    this.introMusicWanted = id === 0;
    if (this.introMusicWanted) this.ensureIntroMusic();
  }

  /** music_intro 背景重載（in-flight/失敗冷卻各 25 秒，同 GameScene ensureBgmTrack） */
  private ensureIntroMusic(): void {
    ensureAudioFile(this, 'music_intro'); // 中央共用（第135輪，原複本刪除）
  }


  /**
   * intro_anim lazy 重載：載入中不重複 queue（離場 shutdown 不 abort
   * XHR）；逾 25 秒未到視為失敗允許重試（離場失敗無通知，靠逾時
   * 自癒）。抵達且仍停 INTRO 頁才換上動畫、銷毀靜圖 fallback。
   */
  private ensureIntroFlash(fallback: Phaser.GameObjects.Image | null): void {
    if (fallback) this.introFallback = fallback;
    if (this.textures.exists('flash-intro_anim')) return;
    if (this.introFlashLoadAt
      && performance.now() - this.introFlashLoadAt <= 25000) return;
    // 失敗冷卻（同其他 ensure）：404/解碼失敗時快速進出 INTRO 不
    // 立即 re-queue 整張圖集；60 主幀 recheck 在冷卻屆滿後 2 秒內重試（第148輪）
    if (this.introFlashFailedAt
      && performance.now() - this.introFlashFailedAt <= 25000) return;
    this.introFlashLoadAt = performance.now();
    const myFlashLoadAt = this.introFlashLoadAt;
    const onLate = (): void => {
      if (this.introFlashLoadAt !== myFlashLoadAt) return; // 舊 attempt 不清新值
      this.introLateCleanup = null;
      this.introFlashErrCleanup = null;
      this.load.off('loaderror', onErr);
      this.introFlashLoadAt = 0;
      const fb = this.introFallback?.active ? this.introFallback : fallback;
      // fallback 為 null（gui-controls_bg 同時缺檔）仍須換上遲到動畫，
      // 不可因無靜圖可銷毀就放棄（page 守衛已確保仍停 INTRO 頁）
      if (!this.scene.isActive() || this.page !== 'intro') return;
      if (this.introFlashShownGen === this.pageGen) return; // recheck 已換上，不雙播
      const late = playFlashAnim(this, 300, 160, 'flash-intro_anim',
        FLASH_INTRO_ANIM,
        { origin: [300 / 600, 120 / 241], displaySize: [600, 225],
          depth: -1, anchorNextFrame: true, // 遲到加入須仍在 kirby_dots/標題/文字之下
          driver: { after: (f, fn) => this.afterMainFrames(f, fn),
            onTick: (cb) => this.onMainTick(cb), now: () => this.mainFrame } });
      if (late) this.introFlashShownGen = this.pageGen;
      if (late && fb?.active) { fb.destroy(); if (this.introFallback === fb) this.introFallback = null; }
    };
    let myFile: Phaser.Loader.File | undefined;
    const onErr = (file: Phaser.Loader.File): void => {
      if (file.key !== 'flash-intro_anim') return;
      if (myFile && file !== myFile) return; // 舊 attempt 遲到 error 不誤傷本 attempt
      if (this.introFlashLoadAt !== myFlashLoadAt) return;
      this.load.off('loaderror', onErr);
      this.introFlashErrCleanup = null;
      this.textures.off('addtexture-flash-intro_anim', onLate);
      this.introLateCleanup = null;
      this.introFlashLoadAt = 0;
      this.introFlashFailedAt = performance.now();
      console.warn('[MenuScene] Flash intro_anim 載入失敗，已略過並使用 fallback');
    };
    this.introFlashErrCleanup?.(); // off 上一 attempt 殘留 onErr
    this.introFlashErrCleanup = () => this.load.off('loaderror', onErr);
    this.load.on('loaderror', onErr);
    this.introLateCleanup?.(); // off 上一 attempt 殘留 once（新 listener 同事件接遲到）
    this.introLateCleanup = () => this.textures.off('addtexture-flash-intro_anim', onLate);
    this.textures.once('addtexture-flash-intro_anim', onLate);
    evictLoaderFile(this.load, 'spritesheet', 'flash-intro_anim');
    this.load.spritesheet('flash-intro_anim', 'assets/flash/intro_anim.webp',
      { frameWidth: 600, frameHeight: 241 });
    myFile = queuedLoaderFile(this.load, 'spritesheet', 'flash-intro_anim');
    this.load.start();
  }

  private show(page: Page): void {
    this.pageGen++;
    this.lateGui = []; this.imgDepth = 0;
    this.page = page;
    this.selectionNext = true;
    this.loadReady = false;
    this.children.removeAll(true); // 舊 ticker 靠 active/page 守衛自清
    this.bracket = null; // 已銷毀參照不清，新頁 bracket 全缺時 moveSelection 對死物件 setX
    this.versionText = null;
    // 版本字 sprite(4) 僅 SCREEN_TITLE 幀段（score ch4 cast1 m302，loc (495,381)
    // 100x16）；load 時 visible=0、Shift+V 切換，離開標題 ch4 換 kirby_dots 不再顯示。
    this.versionShown = false;
    this.cameras.main.setBackgroundColor('#000000');
    this.blackFade(); // score 每畫面開頭 black 4 幀（depth 最上層）

    if (page === 'title') {
      // Battle Ready II 新 PLAY 頁（2026-12-25 用戶定）：600x443 完整置中、無 PLAY 按鈕、任意鍵/點擊進下一幕 v2
      this.scale.resize(600, 443);
      this.img(300, 221, 'gui-cover2');
      const hint = this.add.text(300, 375, 'Press any key or click anywhere', { fontFamily: 'Arial, Helvetica, sans-serif', fontSize: '20px', color: '#ffffff', stroke: '#000000', strokeThickness: 4 }).setOrigin(0.5).setAlpha(1).setDepth(9999);
      this.tweens.add({ targets: hint, alpha: 0.45, duration: 700, yoyo: true, repeat: -1 });
      const adv = () => { if (this.page === 'title') { this.scale.resize(600, 400); this.goNext(); } };
      this.input.once('pointerdown', adv);
      this.input.keyboard!.once('keydown', adv);
      return;
      // anim_play_button filmLoop 16f 不循環（filmloop-frames.md）：
      // omni_load_03(3f) -> omni_load_04(3f) -> omni_load_05(10f 停住)，
      // loc (309,346)、81x81 原尺寸、reg (40,40)
      // any-frame（第122輪）：任一階缺席/遲到都不整顆缺席或停在低階。
      // 依已過主幀選應顯示階（0-2->_03、3-5->_04、6+->_05），該階缺
      // 則取不超過該階的最高現有幀、全缺取最低現有幀，只升不降
      const dialKeys = ['gui-omni_load_03', 'gui-omni_load_04', 'gui-omni_load_05'];
      const dialStart = this.mainFrame + 1; // 事件/create 建立：stage0 首幀下一 update 才上畫面（第148輪）
      const dialDepth = this.imgDepth;
      let dial: Phaser.GameObjects.Image | null = null;
      let dialStage = -1;
      const applyDial = (): void => {
        if (this.page !== 'title') return;
        const want = Math.min(2, Math.floor((this.mainFrame - dialStart) / 3));
        let stage = -1;
        for (let s = want; s >= 0; s--) {
          if (this.textures.exists(dialKeys[s])) { stage = s; break; }
        }
        if (stage < 0) stage = dialKeys.findIndex((k) => this.textures.exists(k));
        if (stage < 0 || stage <= dialStage) return;
        dialStage = stage;
        if (!dial?.active) {
          this.suppressLate++;
          dial = this.img(309, 346, dialKeys[stage])?.setOrigin(40 / 81, 40 / 81) ?? null;
          this.suppressLate--;
          dial?.setDepth(dialDepth);
        } else {
          dial.setTexture(dialKeys[stage]).setOrigin(40 / 81, 40 / 81);
        }
      };
      applyDial();
      dialKeys.filter((k) => !this.textures.exists(k))
        .forEach((k) => this.registerLateGui(k, applyDial));
      this.afterMainFrames(4, applyDial);
      this.afterMainFrames(7, applyDial);
      // play_on 不在 score 340 幀內、腳本無引用（未使用素材）；按鈕即錶盤本身，
      // 以透明點擊區覆蓋 anim_play_button (309,346) 81x81，行為照
      // behavior_NextButton（1_300.ls）：rollover 音、按下位移 (1,2)（錶盤圖
      // 位移、bracket 不動）、mouseUp 須 clicked 才觸發、mouseUpOutSide 清 clicked。
      const hit = this.add.rectangle(309, 346, 81, 81, 0x000000, 0).setDepth(this.imgDepth++)
        .setInteractive({ useHandCursor: true });
      hit.once('destroy', () => this.input.setDefaultCursor('default')); // hover 中銷毀不殘留手型
      let clicked = false;
      let suppressRollover = false;
      hit.on('pointerover', () => {
        if (clicked) dial?.setPosition(310, 348);
        else if (suppressRollover) suppressRollover = false;
        else this.sfx('b10_menurollover', 0.4);
      }).on('pointerout', () => { suppressRollover = false; if (clicked) dial?.setPosition(309, 346); })
        .on('pointerdown', (p: Phaser.Input.Pointer) => {
          if (p.button !== 0) return;
          clicked = true;
          dial?.setPosition(310, 348);
          this.sfx('b10_negativeselection', 0.3);
        }).on('pointerup', (p: Phaser.Input.Pointer) => {
          if (p.button !== 0 || !clicked) return;
          clicked = false;
          dial?.setPosition(309, 346);
          this.goNext();
        }).on('pointerupoutside', () => { clicked = false; dial?.setPosition(309, 346); });
      const ptr = this.input.activePointer; // beginSprite：指標已在 rect 內不播 rollover
      if (ptr && hit.getBounds().contains(ptr.x, ptr.y)) {
        suppressRollover = true;
        // 新物件不在 Phaser _over 內，先移出不觸發 pointerout：
        // 以 pointermove 監看移出 bounds 清 suppress，免吞再移入的真 rollover（第148輪）
        const clearOutside = (p: Phaser.Input.Pointer) => {
          if (!hit.getBounds().contains(p.x, p.y)) {
            suppressRollover = false;
            this.input.setDefaultCursor('default'); // 先移出不觸發 pointerout，手型游標須在此還原（第149輪）
            this.input.off('pointermove', clearOutside);
          }
        };
        this.input.on('pointermove', clearOutside);
        hit.once('destroy', () => this.input.off('pointermove', clearOutside));
        this.input.setDefaultCursor('pointer');
        hit.once('pointerout', () => this.input.setDefaultCursor('default'));
        hit.once('destroy', () => this.input.setDefaultCursor('default'));
      }
      // anim_play_button_bracket initialRect 中心 (309,345)
      this.makeBracket(309, 345, ['gui-bracket_01', 'gui-bracket_02', 'gui-bracket_03'], undefined, true);
      this.renderVersion();
      return;
    }

    if (page === 'intro') this.startIntroMusic(); // 僅 Intro 啟動 music_intro（1_96.ls）
    if (page === 'loadgame') {
      // score LOAD_GAME：level_load (300,159) ch3、kirby_dots ch4、
      // title_getready (300,23)、text_load_1/2 (300,291)/(300,307) 於 +5/+12 幀加入
      this.img(300, 159, 'gui-level_load');
      this.img(300, 200, 'gui-kirby_dots');
      this.img(300, 23, 'gui-title_getready');
      this.delayedImg(5, 300, 291, 'gui-text_load_1');
      this.delayedImg(12, 300, 307, 'gui-text_load_2');
      // class_Screen_LoadGame（1_306.ls）：isDone 即進 WAIT、無最短幀數，但 LOAD
      // 幀段（trans_load_01 pill + 13 格 load_01，loc 300+6i,375）至少呈現 1 幀
      // 才跳 .DONE；WAIT 換 trans_play + bracket。素材已預載，1 幀後進 WAIT。
      const loadObjs: Phaser.GameObjects.Image[] = [];
      const loadImg = (x: number, key: string): void => {
        this.suppressLate++; const o = this.img(x, 375, key); this.suppressLate--;
        if (o) { loadObjs.push(o); return; }
        const depth = this.imgDepth - 1;
        this.registerLateGui(key, () => { // WAIT 後已被銷毀、不可復活
          if (this.loadReady) return;
          this.suppressLate++; const late = this.img(x, 375, key); this.suppressLate--;
          if (late) { late.setDepth(depth); loadObjs.push(late); }
        });
      };
      loadImg(300, 'gui-trans_load_01');
      for (let i = 0; i < 13; i++) loadImg(300 + i * 6, 'gui-load_01');
      // after 2：pill 由事件建立，下個 update drain 即銷毀會 0 幀
      // 上畫面；延 1 主幀至少呈現 1 幀再進 WAIT（第146輪）
      this.afterMainFrames(2, () => {
        if (this.page !== 'loadgame' || this.loadReady) return;
        loadObjs.forEach((o) => o.destroy());
        this.loadReady = true;
        this.button(300, 375, 'gui-trans_play', () => this.goNext());
        this.makeBracket(300, 375, ['gui-brackets_01', 'gui-brackets_02', 'gui-brackets_03']);
      });
      this.renderVersion();
      return;
    }

    // INTRO / CONTROLS / INSTRUCT_1 / INSTRUCT_2 版面照 score loc：
    // 主圖 ch2/ch3（controls_bg (300,160)、graphic (304,155)/(300,159)/(300,165)）、
    // kirby_dots ch4 在 graphic 之上、標題字 ch5 y=22-28、文字 ch6+ y=291 起
    // 逐行延遲（INTRO +5/+12/+19/+26、INSTRUCT_1 +5/+12/+19、INSTRUCT_2 +5/+12）。
    // INTRO 主圖 intro_anim Flash score loc (300,160)（reg (300,120)）70f 停末幀；
    // 圖集缺檔 fallback controls_bg (300,160)。
    const conf: Record<string, {
      graphic?: [string, number, number]; title: [string, number];
      lines: [string, number, number][];
    }> = {
      intro: { title: ['gui-title_intro', 23], lines: [
        ['gui-text_intro_01', 291, 5], ['gui-text_intro_02', 305, 12],
        ['gui-text_intro_03', 319, 19], ['gui-text_intro_04', 334, 26]] },
      controls: { graphic: ['gui-controls_graphic', 304, 155],
        title: ['gui-title_controls', 22], lines: [] },
      instruct1: { graphic: ['gui-mission_graphic', 300, 159],
        title: ['gui-title_missions', 28], lines: [
          ['gui-text_mission_1', 291, 5], ['gui-text_mission_2', 307, 12],
          ['gui-text_mission_3', 323, 19]] },
      instruct2: { graphic: ['gui-items_graphic', 300, 165],
        title: ['gui-title_items', 23], lines: [
          ['gui-text_items_1', 291, 5], ['gui-text_items_2', 305, 12]] },
    };
    const c = conf[page];
    if (page === 'intro') {
      const flash = playFlashAnim(this, 300, 160, 'flash-intro_anim', FLASH_INTRO_ANIM,
        { origin: [300 / 600, 120 / 241], displaySize: [600, 225], anchorNextFrame: true,
          driver: { after: (f, fn) => this.afterMainFrames(f, fn),
            onTick: (cb) => this.onMainTick(cb), now: () => this.mainFrame } });
      if (flash) this.introFlashShownGen = this.pageGen;
      if (!flash) {
        // 圖集進遊戲時已移除釋放約 33MiB（GameScene.create），回 INTRO
        // lazy 重載：靜圖 fallback 先行，抵達且仍停本頁才換上動畫
        this.suppressLate++;
        const fallback = this.img(300, 160, 'gui-controls_bg');
        this.suppressLate--;
        if (!fallback) { // 遲到補建靜圖；動畫已換上則不蓋回去
          const depth = this.imgDepth - 1; const gen = this.pageGen;
          this.registerLateGui('gui-controls_bg', () => {
            if (this.introFlashShownGen === gen) return;
            this.suppressLate++;
            const o = this.img(300, 160, 'gui-controls_bg');
            this.suppressLate--;
            if (o) { o.setDepth(depth); this.introFallback = o; }
          });
        }
        this.ensureIntroFlash(fallback);
        // 同頁停留不動時失敗/stall 無重試入口：每 60 主幀（2 秒）
        // 重查（ensure 自帶冷卻/in-flight 守衛不 spam；原 750 幀輪詢
        // 撞冷卻邊界最長延至約 49 秒，第148輪），離頁自動失效
        const gen = this.pageGen;
        const recheck = (): void => {
          // fallback null（靜圖同時缺檔）不可退出重查，改 pageGen 世代守衛
          if (this.page !== 'intro' || this.pageGen !== gen) return;
          if (this.introFlashShownGen === gen) return; // onLate 已換上，不重播疊加
          if (this.textures.exists('flash-intro_anim')) {
            // 圖已抵達但 onLate 綁的是舊 fallback（離頁再回）：就地換圖
            const late = playFlashAnim(this, 300, 160, 'flash-intro_anim',
              FLASH_INTRO_ANIM,
              { origin: [300 / 600, 120 / 241], displaySize: [600, 225],
                depth: -1,
                driver: { after: (f, fn) => this.afterMainFrames(f, fn),
                  onTick: (cb) => this.onMainTick(cb), now: () => this.mainFrame } });
            if (late) this.introFlashShownGen = gen;
            if (late && fallback?.active) { fallback.destroy(); if (this.introFallback === fallback) this.introFallback = null; }
            return;
          }
          this.ensureIntroFlash(fallback);
          this.afterMainFrames(60, recheck);
        };
        this.afterMainFrames(60, recheck);
      }
    } else {
      this.img(300, 160, 'gui-controls_bg'); // score ch2
      if (c.graphic) this.img(c.graphic[1], c.graphic[2], c.graphic[0]); // ch3，kirby 之下
    }
    this.img(300, 200, 'gui-kirby_dots'); // score ch4
    this.img(300, c.title[1], c.title[0]);
    c.lines.forEach(([key, y, delay]) => this.delayedImg(delay, 300, y, key));
    this.button(240, 375, 'gui-back_on', () => this.goPrev());
    this.button(360, 375, 'gui-next_on', () => this.goNext());
    this.makeBracket(360, 375, ['gui-brackets_01', 'gui-brackets_02', 'gui-brackets_03'], undefined, true);
    this.renderVersion();
  }

  /** sprite(4) 版本字（score ch4 loc (495,381) 100x16，僅標題、預設隱藏） */
  private renderVersion(): void {
    if (!this.versionShown || this.page !== 'title') { this.versionText = null; return; }
    this.versionText = this.add.text(495, 381, 'ver 0.033', { fontSize: '12px', color: '#ffffff' })
      .setDepth(100);
  }

  /**
   * 滑鼠按鈕（behavior_NextButton 1_300 / BackButton 1_301.ls）：
   * mouseEnter 手型游標 + b10_menurollover vol40（鍵盤切換為 vol30，見 moveSelection）；
   * mouseDown 位移 (1,2) + b10_negativeselection vol30；mouseUp（仍在按鈕上）還原並觸發；
   * mouseLeave 還原位移。原版觸發在 mouseUp，非 mouseDown。
   */
  private button(x: number, y: number, key: string, onClick: () => void, depth?: number): void {
    if (!this.textures.exists(key)) { // 遲到補建整顆（含 interactive）
      const slot = depth ?? this.imgDepth++; // 捕捉 z-order 槽，補建不蓋 bracket
      this.registerLateGui(key, () => this.button(x, y, key, onClick, slot));
      return;
    }
    const b = this.img(x, y, key);
    if (!b) return;
    if (depth !== undefined) b.setDepth(depth);
    // 按鈕 reg (49,10)/99x21（gui Members.csv）= (floor(w/2), floor(h/2))
    const bf = this.textures.getFrame(key);
    if (bf && bf.width > 0) {
      b.setOrigin(Math.floor(bf.width / 2) / bf.width, Math.floor(bf.height / 2) / bf.height);
    }
    let clicked = false;
    let suppressRollover = false;
    b.setInteractive({ useHandCursor: true });
    b.once('destroy', () => this.input.setDefaultCursor('default')); // hover 中銷毀不殘留手型
    b.on('pointerover', () => {
        if (clicked) b.setPosition(x + 1, y + 2);
        else if (suppressRollover) suppressRollover = false;
        else this.sfx('b10_menurollover', 0.4);
      })
      .on('pointerout', () => { suppressRollover = false; if (clicked) b.setPosition(x, y); })
      .on('pointerdown', (p: Phaser.Input.Pointer) => {
        if (p.button !== 0) return; // Director mouseDown 僅左鍵（1_300/1_301.ls）
        clicked = true;
        b.setPosition(x + 1, y + 2);
        this.sfx('b10_negativeselection', 0.3);
      })
      .on('pointerup', (p: Phaser.Input.Pointer) => {
        if (p.button !== 0 || !clicked) return;
        clicked = false;
        b.setPosition(x, y);
        onClick();
      })
      // mouseUpOutSide（1_300/1_301.ls）：拖出按鈕放開只歸零 clicked、不觸發
      .on('pointerupoutside', () => { clicked = false; });
    // beginSprite（1_300/1_301.ls:4-9）：按鈕出現時滑鼠已在 rect 內立即
    // 手型游標且不播 rollover 音（Phaser 靜止指標不觸發 pointerover）
    const ptr = this.input.activePointer;
    if (ptr && b.getBounds().contains(ptr.x, ptr.y)) {
      suppressRollover = true;
      const clearOutside = (p: Phaser.Input.Pointer) => {
        if (!b.getBounds().contains(p.x, p.y)) {
          suppressRollover = false;
          this.input.setDefaultCursor('default'); // 先移出不觸發 pointerout，手型游標須在此還原（第149輪）
          this.input.off('pointermove', clearOutside);
        }
      };
      this.input.on('pointermove', clearOutside);
      b.once('destroy', () => this.input.off('pointermove', clearOutside));
      this.input.setDefaultCursor('pointer');
      b.once('pointerout', () => this.input.setDefaultCursor('default'));
      b.once('destroy', () => this.input.setDefaultCursor('default'));
    }
  }

  private makeBracket(x: number, y: number, frames: string[], slot?: number, startNext = false): void {
    const avail = frames.filter((f) => this.textures.exists(f));
    const depth = slot ?? this.imgDepth++;
    // 缺幀重建前先移除同幀舊登記：否則每到一幀登記倍增、缺 3 幀
    // 共重建 6 次；bracket key 在 Menu 無其他用途，整批移除安全
    this.lateGui = this.lateGui.filter((e) => !frames.includes(e.key));
    frames.filter((f) => !this.textures.exists(f)).forEach((f) =>
      this.registerLateGui(f, () => { // 缺幀遲到：銷毀降級 bracket 重建全幀
        // 三幀全缺期間 bracket=null、moveSelection 只改 selectionNext：
        // 補建 x 依當下選取推導（240/360 雙鈕頁），不顯示在錯誤側
        const curX = this.bracket?.active ? this.bracket.x
          : (x === 240 || x === 360) && this.page !== 'title' && this.page !== 'loadgame'
            ? (this.selectionNext ? 360 : 240) : x;
        this.bracket?.destroy(); this.bracket = null;
        this.makeBracket(curX, y, frames, depth, true); // addtexture 重建首幀下一 update 才上畫面
      }));
    if (!avail.length) return;
    this.bracket = this.add.image(x, y, avail[0]).setDepth(depth);
    // bracket reg = (floor(w/2), floor(h/2))：bracket 41,40 / brackets 56,17
    const setBracketOrigin = () => {
      if (!this.bracket) return;
      const f = this.textures.getFrame(this.bracket.texture.key);
      if (f && f.width > 0) {
        this.bracket.setOrigin(
          Math.floor(f.width / 2) / f.width, Math.floor(f.height / 2) / f.height);
      }
    };
    setBracketOrigin();
    // anim_*_button_bracket filmLoop 14f 循環：01(6f)->02(1f)->03(6f)->02(1f)
    const seq = avail.length >= 3
      ? [0,0,0,0,0,0, 1, 2,2,2,2,2,2, 1] : avail.map((_, k) => k);
    let i = startNext ? -1 : 0; // 事件/addtexture 建立首格少畫 1 幀（第148輪）
    const bracket = this.bracket; // 捕獲常數：舊 ticker 不驅動換頁後的新 bracket
    const unsub = this.onMainTick(() => {
      if (!bracket?.active) { unsub(); return; }
      i = (i + 1) % seq.length;
      bracket.setTexture(avail[seq[i]]);
      setBracketOrigin();
    });
  }

  private moveSelection(next: boolean): void {
    if (this.page === 'title' || this.page === 'loadgame') return;
    if (this.selectionNext === next) return;
    this.selectionNext = next;
    this.bracket?.setX(next ? 360 : 240); // 腳本原值 (240,375)/(360,375)
    this.sfx('b10_menurollover', 0.3);
  }

  private goNext(): void {
    if (this.page === 'loadgame' && !this.loadReady) return; // 原版 WAIT 狀態才可 Space
    this.sfx('b10_menubuttondown', 0.4);
    const n = NEXT[this.page];
    if (n === 'game') {
      // 原版 LOAD_GAME nextScreen：music_intro 淡出後進 SCREEN_GAME
      this.introMusicWanted = false; // 離場停樂：遲到音檔不補播
      audioMgr(this).fadeOutSound('music_intro', 0, 0.5); // LOAD_GAME nextScreen（1_306.ls）
      this.scene.start('Game');
    } else this.show(n);
  }

  private goPrev(): void {
    const p = PREV[this.page];
    if (!p) return;
    this.sfx('b10_menubuttondown', 0.4);
    this.show(p);
  }

  /**
   * 標題畫面密技（class_Screen_Title keyMgr_keyDown 1_99.ls）：
   * NEWGAME 清除存檔（missionCompleted 全 0、points 0 後 save）+ b10_countertick vol90；
   * Shift+V 切換版本顯示（sprite(4)，score loc (495,381)，僅標題畫面）。
   */
  private checkTitleCombos(e: KeyboardEvent): void {
    if (this.page !== 'title') return; // repeat 已由 freshPress 過濾（第134輪）
    if (e.code === 'KeyV' && e.shiftKey) {
      // toggleVersionDisplay（1_99.ls）；原版切換後仍照查 combo，不 return
      this.versionShown = !this.versionShown;
      if (this.versionShown) this.renderVersion();
      else { this.versionText?.destroy(); this.versionText = null; }
    }
    // class_KeyManager（1_77.ls）只輪詢字母/數字/Space/Esc/方向鍵：
    // 這些鍵送達 title 即 checkKey（不符重置 combo）；未輪詢鍵（/、-、; 等）不影響。
    const polled = /^Key[A-Z]$/.test(e.code) || /^Digit[0-9]$/.test(e.code)
      || e.code === 'Space' || e.code === 'Escape' || e.code.startsWith('Arrow');
    if (!polled) return;
    const combo = 'NEWGAME';
    const key = /^Key[A-Z]$/.test(e.code) ? e.code.slice(3) : '';
    if (key === combo[this.newGameIndex]) {
      this.newGameIndex++;
      if (this.newGameIndex === combo.length) {
        this.newGameIndex = 0;
        clearSave();
        resetSession(); // session 權威值同步清零，不重讀 pref（1_111.ls）
        // 缺檔登記 pending 補播（第135輪）：ensure-only 只保證下次，
        // 當次無聲用戶無從確認清存檔、可能重打密技
        if (this.cache.audio.exists('b10_countertick')) {
          this.sfx('b10_countertick', 0.9);
        } else {
          ensureAudioFile(this, 'b10_countertick');
          this.pendingCountertickExpire = this.mainFrame + 45;
        }
      }
    } else {
      this.newGameIndex = 0; // class_KeyCombo：錯鍵 index 歸 1（不重查該鍵）
    }
  }

  private onKey(code: string): void {
    switch (code) {
      case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown':
        // 原版 moveSelection（1_94/303/304.ls）：PREV 時任一方向 -> NEXT；
        // NEXT 時左/上/下 -> PREV、右不動
        if (!this.selectionNext) this.moveSelection(true);
        else if (code !== 'ArrowRight') this.moveSelection(false);
        break;
      case 'Space':
        if (this.page === 'title' || this.page === 'loadgame' || this.selectionNext) this.goNext();
        else this.goPrev();
        break;
      case 'Escape': this.goPrev(); break;
    }
  }
}
