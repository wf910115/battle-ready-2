import Phaser from 'phaser';
import type { AlienDef } from '../data/aliens';
import { audioMgr, PRI } from './AudioManager';
import {
  TRANSFORM_SEQUENCES, UNTRANSFORM_SEQUENCES, QUICK_TRANSFORM_RAYS,
} from '../data/transformSequences';

/**
 * Omnitrix 轉盤狀態機（原版 class_HUDOmnitrix，1_147.ls，tempo 30fps）
 * - STATE_IDLE：小錶面 omn_small_*＋omn_small_lite_open_* 燈（可用角色亮）
 * - STATE_ACTIVATE：omn_large_transition_1~4（age 1~4），age 6 進 ROTATE；
 *   init 播 b10_omin_switch vol80、燈換 omn_large_lite_open_*
 * - STATE_ROTATE：showTransformBG；age mod 15 = 1 切下一個可用角色
 *   （大錶面 omn_large_*＋omn_large_lite_select_*＋名稱），每切播 omin_switch
 * - STATE_SELECT：hideTransformBG、燈回 small；age mod 16 <= 3 綠錶面
 *   omn_green_*、其餘小錶面，age 30 進 TRANSFORMED；init 播 hero_sel vol80
 * - STATE_TRANSFORMED：小錶面＋small 燈（同 IDLE 呈現）
 * - STATE_TIME_LOW：init 播 hero_sel；age mod 30 = 1 紅錶面＋b10_timertick、
 *   6 小錶面、16 紅、21 小（1_147.ls）
 * - STATE_TIME_UP：紅錶面常亮、init 播 hero_sel，age 22 進 DEACTIVATE
 * - STATE_DEACTIVATE：hideTransformBG；omn_small_closing_1~4（age 1~4）後 IDLE
 * 按鍵（class_Game keyMgr_keyDown/Up，1_158.ls）：僅大廳（levelID 1）與
 * Boss 關（12）可變身；小班按 X 立即 ACTION_TRANSFORM 蹲姿＋Activate，
 * 按住期間 transformKey=1，AI/敵人/物件/特效/投射物/碰撞全部凍結；
 * 放開 X 先 getSelection 再 deactivate：selection=0（ACTIVATE 期間放開）
 * 取消回 ACTION_READY，>0 進 SELECT。外星人按 X 立即變回小班。
 * 變身時長 transformDuration：一般 900 幀、Boss 關 450 幀；剩 180 幀
 * 進 TIME_LOW；歸零播 b10_lose vol80 並變回（1_158.ls GAMESTATE_PLAY）。
 */
export enum OmnitrixState {
  STATE_IDLE = 'STATE_IDLE',
  STATE_ACTIVATE = 'STATE_ACTIVATE',
  STATE_ROTATE = 'STATE_ROTATE',
  STATE_SELECT = 'STATE_SELECT',
  STATE_TRANSFORMED = 'STATE_TRANSFORMED',
  STATE_TIME_LOW = 'STATE_TIME_LOW',
  STATE_TIME_UP = 'STATE_TIME_UP',
  STATE_DEACTIVATE = 'STATE_DEACTIVATE',
}

/** 變身目標（Player）：變身期間鎖定移動、無敵、圖層最前、位置抖動 */
export interface TransformTarget extends Phaser.GameObjects.Sprite {
  busy: boolean;
  invincible: boolean;
  depthLocked: boolean;
  facing?: number;
  setExternalFrame?: (key: string) => void;
  applyFrameOrigin?: () => void;
  clearExternalFrame?: () => void;
  clearBusy?: () => void;
}

// hud Members.csv Registration Point（reg 點對準錶盤中心 300,355）
const LITE_SMALL_REG: [number, number][] = [
  [-1, 36], [-20, 29], [-30, 10], [-19, -11], [-1, -26],
  [20, -26], [34, -11], [36, 10], [34, 29], [20, 36],
];
const LITE_LARGE_REG: [number, number][] = [
  [-1, 40], [-21, 33], [-34, 11], [-22, -12], [-1, -29],
  [23, -30], [38, -12], [40, 14], [38, 32], [22, 40],
];
const LITE_SELECT_REG: [number, number][] = [
  [-2, 40], [-22, 31], [-34, 11], [-21, -12], [-2, -30],
  [22, -30], [38, -12], [40, 10], [38, 32], [23, 40],
];

// anim_transform_bg filmLoop 28f 循環（game member 167，filmloop-frames.md）：
// transform_bg 恆在，transform_ray_* 於下列幀單幀閃現（blend76 -> alpha 0.7，
// loc (300,184)，reg point 照 game Members.csv）；其餘幀無射線。
// anim_transform_rays_quick 全腳本無引用（僅 cast 內存在），不呈現。
const TRANSFORM_BG_RAYS: Record<number, string> = {
  1: 'transform_ray_04', 3: 'transform_ray_05', 6: 'transform_ray_01',
  8: 'transform_ray_03', 10: 'transform_ray_02', 13: 'transform_ray_06',
  15: 'transform_ray_02', 17: 'transform_ray_03', 20: 'transform_ray_02',
  24: 'transform_ray_05', 26: 'transform_ray_06', 28: 'transform_ray_03',
};
const TRANSFORM_RAY_REG: Record<string, [number, number]> = {
  transform_ray_01: [290, 257], transform_ray_02: [290, 257],
  transform_ray_03: [328, 154], transform_ray_04: [344, 154],
  transform_ray_05: [333, 15], transform_ray_06: [347, 328],
};

export class TransformSystem {
  /** transformDuration（1_158.ls）：一般 900 幀、Boss 關 450 幀 */
  static readonly ENERGY_FRAMES = 900;
  static readonly ENERGY_FRAMES_BOSS = 450;
  /** 剩 180 幀進 STATE_TIME_LOW（1_158.ls i = 180） */
  static readonly TIME_LOW_FRAMES = 180;
  /** 變身序列 30 幀 / 變回 20 幀（class_Action_*_Transform / Ben_Untransform_*） */
  static readonly TRANSFORM_FRAMES = 30;
  static readonly UNTRANSFORM_FRAMES = 20;

  private scene: Phaser.Scene;
  private getRoster: () => AlienDef[];
  private onTransform: (form: AlienDef | null) => void;
  private getTarget?: () => TransformTarget | null;

  state: OmnitrixState = OmnitrixState.STATE_IDLE;
  /** 任務中鎖定該英雄：X 不開輪盤也不變回（原版任務關不可變身） */
  locked = false;
  /** 變身動畫進行中（不可移動、無敵、不可中斷） */
  transforming = false;
  /** 本次變身總時長幀數（GameScene 依關卡設定：大廳 900 幀 / Boss 450 幀） */
  energyDurationFrames = TransformSystem.ENERGY_FRAMES;
  energyLeft = 0; // 剩餘幀數（整數，>0 表示變身中；ms 浮點扣減 900 幀版差一幀）
  /** 能量可倒數（class_Game.update 1_158.ls：僅 GAMESTATE_PLAY 且無 popup
   * 時 gameFrame 推進並檢查 transform 計時；彈窗/INTRO/COUNTDOWN/死亡/
   * 載入畫面期間凍結）。GameScene 每幀設定。 */
  energyCounting = true;

  private selected = -1; // 輪盤目前選中（-1 = 尚未選，ACTIVATE 期間放開即取消）
  // age 錨定 gameFrame（1_147.ls stateAt=game.gameFrame、age=gameFrame-stateAt）：
  // GameScene 注入 getGameFrame；未注入時恆 0（狀態機不推進，安全 fallback）
  getGameFrame: () => number = () => 0;
  private stateAtFrame = 0;
  private lastAge = -1;
  private pendingForm: AlienDef | null = null;
  private currentForm: AlienDef | null = null;
  private initPos = { x: 0, y: 0 };
  private worldPaused = false;

  private wheelText: Phaser.GameObjects.Image;
  private badge: Phaser.GameObjects.Image | Phaser.GameObjects.Arc;
  private liteSelect: Phaser.GameObjects.Image;
  private liteOpen: Phaser.GameObjects.Image[] = [];
  private greenBg: Phaser.GameObjects.Image | Phaser.GameObjects.Rectangle | null = null;
  private seqFrames: string[] = []; // 本次變身/變回逐幀 member key（已展開 RLE）
  private seqAge = -1;
  private quickRays: Phaser.GameObjects.Image | null = null; // QuickTransformRays（世界座標，勿與 this.ray 共用）
  private quickRaysAge = -1;
  /** 影子尺寸依此角色（變身 age<22 小班、變回 age<13 外星人；其餘 null 用玩家型態） */
  shadowFormId: string | null = null;
  /** 變回小班前檢查（transformPlayer 1_158.ls）：地面非 #normal 時回傳 true，
   *  由 GameScene 處理死亡（health=0 + ACTION_DEAD），變回取消 */
  onIllegalUntransform: (() => boolean) | null = null;
  /** 一次性長音效缺檔 pending 補播（第134輪）：GameScene 接 playOneShotSfx，
   * 複用 pendingSfx backdate/換關清除/dedup；短音/重複音不補播防錯拍 */
  onOneShotSfx: ((key: string, vol: number, pri: number, expireSteps: number) => void) | null = null;
  private crouchPos: { x: number; y: number } | null = null; // Ben_Transform initPos（X 按住期間抖動基準）
  private ray: Phaser.GameObjects.Image | null = null;
  private bgFrame = -1; // anim_transform_bg 目前幀（30fps 推進、每幀 flipX）
  private bgStep = 0; // 綠光 filmLoop 整數步（main 域，與 gameFrame 同源步進）
  private bgFlip = false; // flipH 僅可見時逐幀反轉、隱藏凍結（1_73.ls:107-109）
  private seqJustStarted = false; // 首幀守衛：age1 至少渲染一 render（比照 Player）
  private seqStartFrame = 0; // 變身序列邏輯啟動幀 S（守衛推進 min(steps-1,E-S)）

  constructor(
    scene: Phaser.Scene,
    getRoster: () => AlienDef[],
    onTransform: (form: AlienDef | null) => void,
    getTarget?: () => TransformTarget | null,
  ) {
    this.scene = scene;
    this.getRoster = getRoster;
    this.onTransform = onTransform;
    this.getTarget = getTarget;
    this.wheelText = scene.add
      .image((385 / 600) * scene.scale.width, (354 / 400) * scene.scale.height, 'omn_text_ben')
      .setOrigin(48 / 101, 7 / 15) // omn_text_ben reg (48,7)，loc (385,354)
      .setScale(scene.scale.width / 600)
      .setScrollFactor(0)
      .setDepth(9999) // charName locZ=HUD_FG（1_147.ls:88），燈在其上
      .setVisible(false);
    // 中央錶盤 bgOverlay（300,355）：有原圖就用原圖，缺圖綠圓 fallback
    this.badge = scene.textures.exists('omn_small_ben')
      ? scene.add.image(0, 0, 'omn_small_ben')
      : scene.add.circle(0, 0, 36, 0x8dc63f);
    // bgOverlay locZ=HUD_FG（1_147.ls:66）；charOpenLights HUD_FG+10、
    // charSelectLight HUD_FG+20，燈段不可被錶面蓋住
    this.badge.setScrollFactor(0).setDepth(9998).setVisible(false);
    // 外圈選中指標 omn_large_lite_select_*（21x11 小段圖，reg 定位）
    this.liteSelect = scene.add.image(0, 0, 'omn_large_lite_select_1')
      .setScrollFactor(0).setDepth(10002).setVisible(false);
    // 可用角色燈 charOpenLights x10：常駐顯示，small/large 依狀態切換
    for (let i = 0; i < 10; i++) {
      const img = scene.add.image(0, 0, `omn_small_lite_open_${i + 1}`)
        .setOrigin(0, 0).setScrollFactor(0).setDepth(10000);
      this.liteOpen.push(img);
    }
    this.updateLiteOpen(false);
  }

  get transformed(): boolean {
    return this.energyLeft > 0;
  }

  /** 輪盤已選中英雄（keyup 放開即變身）；pending DEAD 仲裁用 */
  get hasSelection(): boolean {
    return this.selected >= 0;
  }

  /** 按住 X 期間（transformKey）：世界凍結、玩家鎖定 */
  get wheelHeld(): boolean {
    return this.state === OmnitrixState.STATE_ACTIVATE
      || this.state === OmnitrixState.STATE_ROTATE;
  }

  /** 名稱字圖由本系統 wheelText 呈現期間（ROTATE/SELECT，1_147.ls 單一 charName） */
  get nameOverlayActive(): boolean {
    // ACTIVATE init 不改 charName（仍 ben，hbName 呈現）；TIME_UP/DEACTIVATE
    // init 亦不改，英雄名保留到 IDLE init 才換回 ben（1_147.ls）
    return this.state === OmnitrixState.STATE_ROTATE
      || this.state === OmnitrixState.STATE_SELECT
      || this.state === OmnitrixState.STATE_TIME_UP
      || this.state === OmnitrixState.STATE_DEACTIVATE;
  }

  /** 錶面 badge 顯示中：原版只有單一 bgOverlay，常駐小錶面須隱藏
   * 避免從 badge 透明區透出（1_147.ls:66） */
  get badgeVisible(): boolean {
    return this.badge.visible;
  }

  /** transformBG 綠光顯示中（玩家/影子須在其上、HUD 之下） */
  get greenBgVisible(): boolean {
    return !!this.greenBg?.visible;
  }

  /** 忙錄中：按住 X、選擇/收合中、變身動畫中，皆禁止移動與攻擊 */
  get busy(): boolean {
    return this.wheelHeld || this.transforming
      || this.state === OmnitrixState.STATE_SELECT;
  }

  /**
   * 任務關生成（loadLevel 1_158.ls）：spawnPlayer(LEVEL_DEFAULT_CHARS) 直接
   * 以該英雄生成，INTRO init 只 setSelection 進 STATE_TRANSFORMED——無
   * Transform action、無 b10_transformation、無 transformBG 綠光。
   */
  beginExternalTransform(form: AlienDef): void {
    this.currentForm = form;
    this.energyLeft = this.energyDurationFrames; // 鎖定期間不倒數（locked）
    this.onTransform(form);
    this.setState(OmnitrixState.STATE_TRANSFORMED);
  }

  /** 任務結束清殘留能量與錶盤狀態，避免回大廳被強制變回 */
  clearEnergy(): void {
    this.energyLeft = 0;
    this.selected = -1; // 衛生：IDLE/TRANSFORMED 不殘留選中，hasSelection 消費者免靠 wheelHeld 守衛
    this.currentForm = null;
    this.resumeWorld();
    this.clearCrouch();
    this.setState(OmnitrixState.STATE_IDLE);
  }

  /** 關卡切換取消輪盤/變身（原版 loadLevel transformKey=0、transformAt=0） */
  cancelForLevelChange(): void {
    this.resumeWorld();
    this.crouchPos = null;
    this.transforming = false;
    this.pendingForm = null;
    this.seqFrames = [];
    this.cleanupTransformFx();
    this.clearEnergy();
    this.locked = false;
  }

  /** pending DEAD 優先權 6 > TRANSFORM 5（1_158.ls ACTION_PRIORITY）：
   *  輪盤按住期間致命傷到期，取消輪盤讓死亡序列推進（原版保留
   *  transformKey 但 player update 照跑；現行 frameLocked 架構下取消
   *  輪盤為防死亡凍結/放開 X 復活/軟鎖的最小等效）。放開 X 後
   *  wheelHeld 已假、onXUp 無作用，死亡 busy 擋再按 X。 */
  cancelWheelForDeath(): void {
    if (!this.wheelHeld) return;
    this.resumeWorld();
    this.clearCrouch();
    this.hideGreenBg();
    this.crouchPos = null;
    this.selected = -1;
    this.setState(OmnitrixState.STATE_IDLE);
  }

  setLocked(locked: boolean): void {
    this.locked = locked;
    if (locked && this.wheelHeld) {
      this.resumeWorld();
      // 比照 cancelWheelForDeath：歸位 initPos 並清 crouchPos/selected，
      // IDLE 不殘留選中（hasSelection 消費者免靠 wheelHeld 守衛）
      const t = this.getTarget?.();
      if (t && this.crouchPos) t.setPosition(this.crouchPos.x, this.crouchPos.y);
      this.crouchPos = null;
      this.selected = -1;
      this.clearCrouch();
      this.hideGreenBg();
      this.setState(OmnitrixState.STATE_IDLE);
    }
  }

  /**
   * X 按下（keyMgr_keyDown）：小班 -> 蹲姿＋Activate；外星人 -> 立即變回。
   * 原版僅 levelID 1/12 且 player 不 busy 時觸發（任務鎖定由 locked 擋）。
   */
  onXDown(_now: number): void {
    if (this.locked || this.busy) return;
    const target = this.getTarget?.();
    if (target?.busy) return; // player.isBusy()
    if (this.transformed) {
      this.untransformNow();
      return;
    }
    this.selected = -1;
    if (target) this.crouchPos = { x: target.x, y: target.y };
    // ACTION_TRANSFORM 蹲姿（ben_transform_1，1_128.ls）
    const t = target as unknown as { setExternalFrame?: (k: string) => void; facing?: number } | null;
    t?.setExternalFrame?.(t.facing === -1 ? 'ben_l_transform_1' : 'ben_r_transform_1');
    this.pauseWorld(); // transformKey=1：AI/敵人/投射物/碰撞凍結
    this.setState(OmnitrixState.STATE_ACTIVATE);
  }

  /**
   * X 放開（keyMgr_keyUp）：getSelection 後 deactivate；
   * selection=0 取消（ACTION_READY），>0 進 STATE_SELECT。
   */
  onXUp(_now: number): void {
    if (!this.wheelHeld) return;
    this.resumeWorld(); // transformKey=0
    // Ben_Transform stop()：pos 精準歸位 initPos（1_128.ls）
    const t = this.getTarget?.();
    if (t && this.crouchPos) t.setPosition(this.crouchPos.x, this.crouchPos.y);
    this.crouchPos = null;
    const roster = this.getRoster();
    const pick = this.selected >= 0 ? roster[this.selected % roster.length] : undefined;
    if (!pick) {
      this.clearCrouch(); // ACTION_READY
      this.setState(OmnitrixState.STATE_DEACTIVATE);
      return;
    }
    this.pendingForm = pick;
    this.setState(OmnitrixState.STATE_SELECT);
    // keyMgr_keyUp（1_158.ls）：deactivate 進 SELECT 的同幀即 transformPlayer，
    // SELECT 30 幀閃爍與 Transform 30 幀序列並行、transformAt 自放開 X 起算
    this.beginTransform(pick);
  }

  /** popup 延遲變回（1_158.ls transformPlayerToID=CHAR_BEN）：繞過 locked，
   *  CHANGE_LEVEL 淡出中亦執行；未變身時無作用 */
  forceUntransform(): void {
    if (this.transformed) this.untransformNow();
  }

  /** popup 延遲 Activate（1_158.ls:1659-1677 小班 X）：繞過 locked（accept
   *  已 setLocked(true)），CHANGE_LEVEL 淡出期 HUD.update 呈現 ACTIVATE->
   *  ROTATE（1_147.ls）；不 pauseWorld（physics pause 會殘留）、不設 crouchPos
   *  （淡出期玩家 action 不 update、不抖動，1_158.ls:425-441） */
  forceActivate(): void {
    if (this.transformed || this.busy) return;
    this.selected = -1;
    this.setState(OmnitrixState.STATE_ACTIVATE);
  }

  /** popup 內 X 按下又放開的延遲 deactivate（1_158.ls keyMgr_keyUp）：
   *  selection=0，播 DEACTIVATE closing_1~4 後 IDLE（1_147.ls） */
  playDeactivate(): void {
    if (this.state !== OmnitrixState.STATE_IDLE) return;
    if (this.scene.textures.exists('omn_text_ben')) {
      this.wheelText.setTexture('omn_text_ben');
      const f = this.scene.textures.getFrame('omn_text_ben');
      if (f && f.width > 0) this.wheelText.setOrigin(48 / f.width, 7 / f.height);
      this.wheelText.setVisible(true); // charName ben 保留至 IDLE（1_147.ls）
    } else {
      this.wheelText.setVisible(false); // 缺圖不殘留上一位英雄名
    }
    this.setState(OmnitrixState.STATE_DEACTIVATE);
  }

  /** 手動左右切換（用戶規格：手動左右鍵或自動輪換皆可），重置輪換節奏 */
  onCycle(dir: 1 | -1): void {
    if (this.state !== OmnitrixState.STATE_ROTATE) return;
    const n = this.getRoster().length;
    if (n === 0) return;
    this.selected = this.selected < 0
      ? (dir > 0 ? 0 : n - 1)
      : (this.selected + dir + n) % n;
    // 手動切換比照自動輪換事件（1_147.ls:199-211）：播 switch 音，
    // 且停留完整 15 幀才被下一次 age%15=1 自動切換（age 16）
    this.stateAtFrame = this.getGameFrame() - 1; // age=1 起算，停留完整 15 幀
    this.lastAge = 1;
    this.showSelection();
    this.playSfx('b10_omin_switch');
  }

  // ---- 狀態機 ----

  private setState(next: OmnitrixState, atFrame = this.getGameFrame()): void {
    this.state = next;
    // stateAt=gameFrame（1_147.ls）；多步 render 批次補步跨門檻轉換時
    // 錨定跨越門檻的邏輯幀（atFrame），餘數由 updateStateMachine 續補，
    // 不以批次末幀重錨遺失 0-2 幀
    this.stateAtFrame = atFrame;
    this.lastAge = -1;
    switch (next) {
      case OmnitrixState.STATE_IDLE:
      case OmnitrixState.STATE_TRANSFORMED:
        this.updateLiteOpen(false);
        this.liteSelect.setVisible(false);
        this.badgeWantedVisible = false;
        this.badge.setVisible(false); // 小錶面由 GameScene dialIcon 常駐呈現
        this.wheelText.setVisible(false);
        this.hideGreenBg();
        break;
      case OmnitrixState.STATE_ACTIVATE:
        this.updateLiteOpen(true);
        this.playSfx('b10_omin_switch');
        // TIME_UP/DEACTIVATE 期間再按 X：上一位英雄名 wheelText 仍顯示、
        // 與 hbName 的 BEN 同座標雙層重疊，badge 亦殘留紅色英雄錶面。
        // ACTIVATE 期 charName 仍 ben 由 hbName 呈現，先隱藏 wheelText
        // 並回小錶面（ROTATE init 會再顯示 ben 名）
        this.wheelText.setVisible(false);
        this.setBadgeKey('omn_small_ben');
        // init 只換 large 燈+播 switch，bg 維持小錶面；age1~4 才 transition_1~4
        break;
      case OmnitrixState.STATE_ROTATE:
        this.updateLiteOpen(true);
        this.showGreenBg(); // showTransformBG（ROTATE init）
        // 第一次選中（age mod15=1）前 charName 仍 ben，不殘留上一位英雄名
        if (this.scene.textures.exists('omn_text_ben')) {
          this.wheelText.setTexture('omn_text_ben');
          // 上次英雄名 origin (48/96,5/11) 不沿用到 ben 圖（101x15，
          // reg (48,7)），否則首次 showSelection 前名稱偏約 2.5px
          const f = this.scene.textures.getFrame('omn_text_ben');
          if (f && f.width > 0) this.wheelText.setOrigin(48 / f.width, 7 / f.height);
        }
        this.wheelText.setVisible(this.scene.textures.exists('omn_text_ben'));
        break;
      case OmnitrixState.STATE_SELECT:
        this.updateLiteOpen(false);
        this.liteSelect.setVisible(false);
        this.hideGreenBg();
        this.playSfx('b10_omin_hero_sel');
        if (this.pendingForm) {
          this.setBadgeKey(`omn_green_${this.pendingForm.id}`);
          this.showName(this.pendingForm);
        }
        break;
      case OmnitrixState.STATE_TIME_LOW:
        this.updateLiteOpen(false);
        this.liteSelect.setVisible(false);
        this.playSfx('b10_omin_hero_sel');
        break;
      case OmnitrixState.STATE_TIME_UP:
        this.updateLiteOpen(false);
        this.liteSelect.setVisible(false);
        this.hideGreenBg();
        this.playSfx('b10_omin_hero_sel');
        if (this.currentForm) {
          this.setBadgeKey(`omn_red_${this.currentForm.id}`);
          this.showName(this.currentForm); // 英雄名保留至 IDLE（1_147.ls）
        }
        break;
      case OmnitrixState.STATE_DEACTIVATE:
        this.updateLiteOpen(false);
        this.liteSelect.setVisible(false);
        // ACTIVATE 取消路徑（輕點 X）：ACTIVATE init 已隱藏 wheelText、
        // hbName 又因 nameOverlayActive 隱藏，名稱區空白至 IDLE；補顯 ben 名。
        // TIME_UP 來者 wheelText 可見英雄名，不受影響
        if (!this.wheelText.visible && this.scene.textures.exists('omn_text_ben')) {
          this.wheelText.setTexture('omn_text_ben');
          const f = this.scene.textures.getFrame('omn_text_ben');
          if (f && f.width > 0) this.wheelText.setOrigin(48 / f.width, 7 / f.height);
          this.wheelText.setVisible(true);
        }
        // charName 不改：英雄名保留至 IDLE 才換 ben（1_147.ls；age>=5 轉換補償同步 init，closing_4 呈現一幀）
        this.hideGreenBg();
        // init bg 維持前一狀態（紅/大錶面）；age1~4 才 closing_1~4（1_147.ls）
        break;
      default:
        break;
    }
  }

  private updateStateMachine(): void {
    // age=gameFrame-stateAt 逐幀必經（1_147.ls:107-114）：補步時逐 age
    // 補跑，ROTATE age%15=1/閃爍幀不整格跳過；轉換以跨門檻邏輯幀錨定
    // （stepStateAge 傳 stateAtFrame+age），餘數 age 由本迴圈續補。
    // popup 期間 gameFrame 凍結、age 不動（1_158.ls）。
    for (let guard = 0; guard < 4; guard++) {
      const targetAge = this.getGameFrame() - this.stateAtFrame;
      let transitioned = false;
      while (this.lastAge < targetAge) {
        const age = this.lastAge + 1;
        this.lastAge = age;
        if (this.stepStateAge(age)) { transitioned = true; break; }
      }
      if (!transitioned) return;
    }
  }

  /** 單一 age 步進；回傳 true 表示已 setState（時鐘重置、本輪停止補步） */
  private stepStateAge(age: number): boolean {
    switch (this.state) {
      case OmnitrixState.STATE_ACTIVATE:
        if (age >= 1 && age <= 4) this.setBadgeKey(`omn_large_transition_${age}`);
        else if (age >= 6) { this.setState(OmnitrixState.STATE_ROTATE, this.stateAtFrame + age); return true; }
        break;
      case OmnitrixState.STATE_ROTATE:
        // age mod 15 = 1 切下一個可用角色（availableChars 全開）
        if (age % 15 === 1) {
          const n = this.getRoster().length;
          if (n > 0) {
            this.selected = (this.selected + 1) % n;
            this.showSelection();
            this.playSfx('b10_omin_switch');
          }
        }
        break;
      case OmnitrixState.STATE_SELECT:
        if (this.pendingForm) {
          const green = age % 16 <= 3;
          this.setBadgeKey(green
            ? `omn_green_${this.pendingForm.id}`
            : `omn_small_${this.pendingForm.id}`);
        }
        if (age >= 30) { this.setState(OmnitrixState.STATE_TRANSFORMED, this.stateAtFrame + age); return true; }
        break;
      case OmnitrixState.STATE_TIME_LOW: {
        if (!this.currentForm) break;
        const m = age % 30;
        if (m === 1) {
          this.playSfx('b10_timertick');
          this.setBadgeKey(`omn_red_${this.currentForm.id}`);
        } else if (m === 6 || m === 21) {
          this.setBadgeKey(`omn_small_${this.currentForm.id}`);
        } else if (m === 16) {
          this.setBadgeKey(`omn_red_${this.currentForm.id}`);
        }
        break;
      }
      case OmnitrixState.STATE_TIME_UP:
        if (age >= 22) {
          this.selected = -1;
          this.setState(OmnitrixState.STATE_DEACTIVATE, this.stateAtFrame + age);
          return true;
        }
        break;
      case OmnitrixState.STATE_DEACTIVATE:
        if (age >= 1 && age <= 4) this.setBadgeKey(`omn_small_closing_${age}`);
        else if (age >= 5) { this.setState(OmnitrixState.STATE_IDLE, this.stateAtFrame + age); return true; }
        break;
      default:
        break;
    }
    return false;
  }

  /** ROTATE 顯示目前選中：大錶面＋lite_select 指標＋名稱字圖 */
  private showSelection(): void {
    const pick = this.getRoster()[this.selected];
    if (!pick) return;
    this.setBadgeKey(`omn_large_${pick.id}`);
    this.showName(pick);
    const sx = this.scene.scale.width / 600;
    const liteKey = `omn_large_lite_select_${this.selected + 1}`;
    const reg = LITE_SELECT_REG[this.selected % LITE_SELECT_REG.length];
    if (reg && this.scene.textures.exists(liteKey)) {
      const frame = this.scene.textures.getFrame(liteKey);
      this.liteSelect.setTexture(liteKey)
        .setOrigin(0, 0)
        .setPosition(
          this.scene.scale.width / 2 - reg[0] * sx,
          (355 / 400) * this.scene.scale.height - reg[1] * sx,
        )
        .setDisplaySize(frame.width * sx, frame.height * sx)
        .setVisible(true);
    } else this.liteSelect.setVisible(false); // 缺圖不殘留舊指標
  }

  private showName(form: AlienDef): void {
    const nk = `omn_text_${form.id === 'ripjaw' ? 'ripjaws' : form.id}`;
    if (!this.scene.textures.exists(nk)) {
      this.wheelText.setVisible(false); // 缺圖不殘留上一位名稱
      return;
    }
    this.wheelText.setTexture(nk);
    const nameFrame = this.scene.textures.getFrame(this.wheelText.texture.key);
    if (nameFrame && nameFrame.width > 0) {
      this.wheelText.setOrigin(48 / nameFrame.width, 5 / nameFrame.height); // omn_text_* reg (48,5)
    }
    this.wheelText
      .setScale(this.scene.scale.width / 600)
      .setPosition((385 / 600) * this.scene.scale.width, (354 / 400) * this.scene.scale.height)
      .setVisible(this.wheelText.texture.key !== '__MISSING');
  }

  /** Boot watchdog 遲到圖補刷：依目前狀態重套常駐燈（IDLE 期間
   * omn_small_lite_open_* 遲到入 cache 後不亮、須等下次 setState） */
  refreshLiteOpen(): void {
    this.updateLiteOpen(this.state === OmnitrixState.STATE_ACTIVATE
      || this.state === OmnitrixState.STATE_ROTATE);
  }

  /** charOpenLights：small（IDLE 等）/ large（ACTIVATE/ROTATE），reg 定位原尺寸 */
  private updateLiteOpen(large: boolean): void {
    const sx = this.scene.scale.width / 600;
    const regs = large ? LITE_LARGE_REG : LITE_SMALL_REG;
    const prefix = large ? 'omn_large_lite_open_' : 'omn_small_lite_open_';
    this.liteOpen.forEach((img, i) => {
      const key = `${prefix}${i + 1}`;
      const reg = regs[i];
      if (!reg || !this.scene.textures.exists(key)) {
        img.setVisible(false); // 缺圖 fallback：不顯示、不崩潰
        return;
      }
      const frame = this.scene.textures.getFrame(key);
      img.setTexture(key)
        .setPosition(
          this.scene.scale.width / 2 - reg[0] * sx,
          (355 / 400) * this.scene.scale.height - reg[1] * sx,
        )
        .setDisplaySize(frame.width * sx, frame.height * sx)
        .setVisible(true);
    });
  }

  private lastBadgeKey = '';
  private badgeWantedVisible = false; // setBadgeKey 設 true、IDLE/TRANSFORMED 設 false

  /** 遲到圖補刷：建構缺圖綠圓占位/缺圖隱藏的 badge，目前錶面圖
   *  抵達時重套；不可見（IDLE 由 dialIcon 呈現）勿呼叫會誤顯示 */
  refreshBadgeLate(key: string): void {
    // 不可查 badge.visible：缺圖時 setBadgeKey 正是把 badge 設不可見，
    // 查 visible 會使 Image 路徑永不補刷（綠圓占位可見才補得到）
    if (key === this.lastBadgeKey && this.badgeWantedVisible) this.setBadgeKey(key);
  }

  /** ROTATE 名稱字圖/選中指標缺圖隱藏：遲到抵達重跑 showSelection，
   *  不必等下次切換（15 幀）；尚未選中時 ben 名同理補顯 */
  refreshSelectionLate(key: string): void {
    // SELECT/TIME_UP 名稱字圖遲到補顯（第123輪）：init showName 缺圖
    // 隱藏，原只在 TRANSFORMED/IDLE 才補上、整段名稱區空白
    if (this.state === OmnitrixState.STATE_SELECT && this.pendingForm
      && key === `omn_text_${this.pendingForm.id === 'ripjaw' ? 'ripjaws' : this.pendingForm.id}`) {
      this.showName(this.pendingForm);
      return;
    }
    if (this.state === OmnitrixState.STATE_TIME_UP && this.currentForm
      && key === `omn_text_${this.currentForm.id === 'ripjaw' ? 'ripjaws' : this.currentForm.id}`) {
      this.showName(this.currentForm);
      return;
    }
    // DEACTIVATE ben 名遲到補顯：僅 wheelText 不可見時（TIME_UP 來者
    // 可見英雄名不可覆蓋，同 init 守衛）
    if (this.state === OmnitrixState.STATE_DEACTIVATE && key === 'omn_text_ben'
      && !this.wheelText.visible && this.scene.textures.exists(key)) {
      this.wheelText.setTexture(key);
      const f = this.scene.textures.getFrame(key);
      if (f && f.width > 0) this.wheelText.setOrigin(48 / f.width, 7 / f.height);
      this.wheelText.setVisible(true);
      return;
    }
    if (this.state !== OmnitrixState.STATE_ROTATE) return;
    if (key.startsWith('omn_text_') || key.startsWith('omn_large_lite_select_')) {
      if (this.selected >= 0) this.showSelection();
      else if (key === 'omn_text_ben' && this.scene.textures.exists(key)) {
        this.wheelText.setTexture(key);
        const f = this.scene.textures.getFrame(key);
        if (f && f.width > 0) this.wheelText.setOrigin(48 / f.width, 7 / f.height);
        this.wheelText.setVisible(true);
      }
    }
  }

  private setBadgeKey(key: string): void {
    this.lastBadgeKey = key;
    this.badgeWantedVisible = true;
    // 遲到圖升級：建構時缺圖的綠圓占位，真圖入 cache 後換 Image（watchdog）
    if (!(this.badge instanceof Phaser.GameObjects.Image) && this.scene.textures.exists(key)) {
      const vis = this.badge.visible;
      this.badge.destroy();
      this.badge = this.scene.add.image(0, 0, key).setScrollFactor(0).setDepth(9998).setVisible(vis);
    }
    const cx = this.scene.scale.width / 2;
    const cy = (355 / 400) * this.scene.scale.height;
    if (this.badge instanceof Phaser.GameObjects.Image) {
      if (this.scene.textures.exists(key)) {
        const sx = this.scene.scale.width / 600;
        this.badge.setTexture(key).clearTint();
        const frame = this.scene.textures.getFrame(key);
        this.badge.setDisplaySize(frame.width * sx, frame.height * sx); // 原尺寸
        // 錶面 reg = 中心-0.5（73x73->36,36 / 81x81->40,40，hud Members.csv），
        // 與常駐 dialIcon 同定位、輪盤開關不跳 0.5px；唯一例外
        // omn_large_transition_2 為 81x82、csv reg (40,40)，floor 中心 y 會多 1px
        const regY = key === 'omn_large_transition_2' ? 40 : Math.floor(frame.height / 2);
        this.badge.setOrigin(
          Math.floor(frame.width / 2) / frame.width,
          regY / frame.height);
      } else {
        this.badge.setVisible(false); // 缺圖不殘留上一位錶面
        return;
      }
    }
    this.badge.setPosition(cx, cy).setVisible(true);
  }

  private playSfx(key: string): void {
    // vol80；timertick / lose 為 HIGH（1_147.ls），transformation /
    // untransformation 為 HIGH（1_158.ls），其餘 LOW（1_147.ls）
    const pri = ['b10_timertick', 'b10_lose', 'b10_transformation', 'b10_untransformation']
      .includes(key) ? PRI.HIGH : PRI.LOW;
    // 長音缺檔登記 pending 補播（expire 對齊變身30f/變回20f/hero_sel窗）；
    // cache 有檔或短音照常直播（聲道全滿照原版丟棄）
    const longExpire: Record<string, number> = {
      b10_transformation: 30, b10_untransformation: 20,
      b10_lose: 45, b10_omin_hero_sel: 30,
    };
    if (longExpire[key] && this.onOneShotSfx
      && !this.scene.cache.audio.exists(key)) {
      this.onOneShotSfx(key, 80, pri, longExpire[key]);
      return;
    }
    audioMgr(this.scene).playSound(key, 80, pri);
  }

  private pauseWorld(): void {
    if (!this.worldPaused) {
      this.worldPaused = true;
      this.scene.physics.world.pause();
    }
  }

  private resumeWorld(): void {
    if (this.worldPaused) {
      this.worldPaused = false;
      this.scene.physics.world.resume();
    }
  }

  private clearCrouch(): void {
    const t = this.getTarget?.() as unknown as { clearExternalFrame?: () => void } | null;
    t?.clearExternalFrame?.();
  }

  private showGreenBg(): void {
    const { width, height } = this.scene.scale;
    // anim_transform_bg filmLoop：HUDOverlay loc (300,193)（1_73.ls:24），
    // 內部 transform_bg 600x400 滿版 -> 畫面中心 (300,200) 原尺寸不拉伸；
    // 射線 loc (300,184)、blend76。showTransformBG 由 STATE_ROTATE init
    // 呼叫（1_147.ls:197），hide 於 DEACTIVATE/SELECT/TRANSFORMED/TIME_UP。
    // 遲到圖升級：首次缺圖的純色矩形占位，真圖入 cache 後換 Image
    if (this.greenBg && !(this.greenBg instanceof Phaser.GameObjects.Image)
      && this.scene.textures.exists('core-transform-bg')) {
      this.greenBg.destroy();
      this.greenBg = null;
    }
    if (!this.greenBg) {
      this.greenBg = this.scene.textures.exists('core-transform-bg')
        ? this.scene.add.image((300 * width) / 600, (200 * height) / 400, 'core-transform-bg')
        : this.scene.add.rectangle((300 * width) / 600, (200 * height) / 400, width, height, 0x1a5c00);
      // 綠光背景螢幕滿版固定（原版 HUDOverlay loc (300,193)，600x400 滿版）：
      // 跟隨小班會在畫面邊緣露出地圖穿幫（用戶 2026-12-21 回報）；
      // 射線才跟隨小班中心（見 updateTransformBg）。
      this.greenBg.setScrollFactor(0).setDepth(9050); // SCREEN_FLASH 低於 HUD_BG（1_73/1_158.ls）
    }
    this.greenBg.setVisible(true).setAlpha(1);
    this.bgFrame = -1; // bgStep 不重置（filmLoop 由引擎逐幀推進）；bgFlip 隱藏期凍結不重置
    this.updateTransformBg();
  }

  /** anim_transform_bg 逐幀：28f 循環射線 + 整體每幀 flipX（class_HUD.update 1_73.ls） */
  private updateTransformBg(): void {
    // 每幀跟隨小班位置（蹲姿抖動/攝影機延遲下光芒中心不偏）
    const t = this.getTarget?.();
    if (t) {
      this.ray?.setPosition(t.x, t.y - 16); // 射線匯聚點 = 腳底上 16px（原 loc (300,184) 對中心 (300,200)）
    }
    const frame = this.bgStep % 28 + 1;
    if (frame === this.bgFrame) return;
    this.bgFrame = frame;
    if (this.greenBg instanceof Phaser.GameObjects.Image) {
      // HUD.update 可見時每幀 flipX 反轉（1_73.ls:107-109）；bgFlip 由
      // updateHudDomain 僅可見步 toggle，隱藏凍結
      this.greenBg.setFlipX(this.bgFlip);
    }
    const key = TRANSFORM_BG_RAYS[frame];
    if (!key || !this.scene.textures.exists(key)) {
      this.ray?.setVisible(false);
      return;
    }
    const { width, height } = this.scene.scale;
    if (!this.ray) {
      this.ray = this.scene.add.image(0, 0, key)
        .setDepth(9050.5).setAlpha(179 / 255); // blend76；影子 9051 之下
    }
    const tex = this.scene.textures.getFrame(key);
    const [rx, ry] = TRANSFORM_RAY_REG[key];
    this.ray.setTexture(key)
      .setPosition(t ? t.x : (300 * width) / 600, t ? t.y - 16 : (184 * height) / 400)
      // flip 時 originX 鏡像（Phaser flipX 以 bbox 鏡像，不鏡像 reg 匯聚點
      // 偏 w-2rx；原版整體 filmLoop flipH 內部 reg 自動鏡像，1_74.ls）
      .setOrigin(this.bgFlip ? 1 - rx / tex.width : rx / tex.width, ry / tex.height)
      .setScale(1) // 射線原尺寸
      .setFlipX(this.bgFlip)
      .setVisible(true);
  }

  /** core-transform-bg 遲到：輪盤按住/變身中占位矩形即時升級真圖，
   * 保留 visible/alpha 與 bgFlip 相位（第120輪；原只在下次 showGreenBg 升級，
   * 按住期間整段深綠矩形蓋畫面） */
  refreshGreenBgLate(): void {
    if (!this.greenBg || this.greenBg instanceof Phaser.GameObjects.Image) return;
    if (!this.scene.textures.exists('core-transform-bg')) return;
    const { width, height } = this.scene.scale;
    const wasVisible = this.greenBg.visible;
    const alpha = this.greenBg.alpha;
    this.greenBg.destroy();
    this.greenBg = this.scene.add.image((300 * width) / 600, (200 * height) / 400, 'core-transform-bg')
      .setScrollFactor(0).setDepth(9050).setVisible(wasVisible).setAlpha(alpha)
      .setFlipX(this.bgFlip);
  }

  private hideGreenBg(): void {
    this.greenBg?.setVisible(false);
    this.ray?.setVisible(false);
  }

  /** 外星人 dead action reset：omnitrix.setState(STATE_TIME_UP)（如 1_122.ls） */
  forceTimeUpOnDeath(atFrame = this.getGameFrame()): void {
    if (!this.currentForm) return;
    this.energyLeft = 0;
    // 錨死亡啟動幀（第134輪）：批次補步/pending 逾期時原錨批次末，
    // age22 DEACTIVATE 跟著晚、與死亡 age45 脫鉤；updateStateMachine
    // 逐 age 補步自動補齊、無逐 age 副作用不重播音效
    this.setState(OmnitrixState.STATE_TIME_UP, atFrame);
  }

  /** 變回小班（手動 X / 時間到）：紅錶面 TIME_UP 22 幀 -> DEACTIVATE 收合 */
  private untransformNow(atFrame = this.getGameFrame()): void {
    // transformPlayer（1_158.ls）：變回小班時地面非 #normal（AIR/PHASE/WALL）
    // -> player.setHealth(0) + ACTION_DEAD（空中死亡版）、transform 取消；
    // dead action reset 設 STATE_TIME_UP（各 dead action，如 1_173/1_189.ls）
    if (this.onIllegalUntransform?.()) {
      this.energyLeft = 0;
      this.currentForm = null;
      this.setState(OmnitrixState.STATE_TIME_UP, atFrame);
      return;
    }
    this.beginTransform(null, atFrame);
    this.setState(OmnitrixState.STATE_TIME_UP, atFrame);
  }

  /**
   * 變身 / 變回（class_Game.transformPlayer 1_158.ls）：先 spawnPlayer 新型態
   * （型態/能量 transformAt 立即切換），再播該角色 Transform 30 幀 /
   * Ben_Untransform 20 幀 OneTime 序列（transformSequences.ts）。
   * 期間 immobile、invulnerable、interruptible=0；影子尺寸變身 age22 /
   * 變回 age13 才切換。音效 b10_transformation / b10_untransformation vol80。
   * 綠光背景維持顯示（用戶規格；showTransformBG 原版僅 ROTATE 呼叫）。
   */
  private beginTransform(form: AlienDef | null, startFrame = this.getGameFrame()): void {
    this.playSfx(form ? 'b10_transformation' : 'b10_untransformation');
    this.transforming = true;
    this.seqAge = 1; // age1 同步套用（下方 applySeqFrame(1)），首幀守衛保渲染
    this.seqJustStarted = true;
    this.seqStartFrame = startFrame;
    this.quickRaysAge = -1;
    this.quickRays?.destroy(); // 前次 QuickRays 尾幀未播完即再變身：清掉不殘留
    this.quickRays = null;
    const prevForm = this.currentForm;
    this.pendingForm = form;
    const target = this.getTarget?.();
    const seqDef = form
      ? TRANSFORM_SEQUENCES[form.id]
      : (prevForm ? UNTRANSFORM_SEQUENCES[prevForm.id] : undefined);
    const rle = seqDef ? (target?.facing === -1 ? seqDef.left : seqDef.right) : [];
    this.seqFrames = rle.flatMap(([key, count]) => Array<string>(count).fill(key));
    this.shadowFormId = form ? 'ben' : (prevForm?.id ?? null);
    if (target) {
      this.initPos = { x: target.x, y: target.y };
      target.busy = true;
      target.invincible = true;
      target.depthLocked = true;
      target.setDepth(9052); // SCREEN_FLASH+2，仍低於 HUD（1_128/1_73.ls）
      const body = target.body as Phaser.Physics.Arcade.Body | null;
      body?.setVelocity(0, 0);
      if (body) body.enable = false; // immobile：影格尺寸變化不觸發牆面/推擠碰撞
    }
    // spawnPlayer：型態與能量立即切換（transformAt = gameFrame）
    this.currentForm = form;
    this.energyLeft = form ? this.energyDurationFrames : 0;
    this.onTransform(form);
    this.showGreenBg();
    this.applySeqFrame(1);
  }

  /** 序列第 age 幀（1 起）：影格未填入維持上一幀（安全 fallback，不崩潰） */
  private applySeqFrame(age: number): void {
    const target = this.getTarget?.();
    const key = this.seqFrames[age - 1];
    if (target && key && this.scene.textures.exists(key)) {
      target.setExternalFrame?.(key);
      // 左右獨立圖（_r_/_l_）不翻轉；單向綠剪影面向左 flipH（paint
      // flipH=Dir=-1，1_62.ls），與 setFrameTexture 全名規則一致
      // ghostfreak_l_hit 為唯一未預鏡像 L 圖（原圖朝左），原版 paint 面左
      // 恆 flipH 故呈現朝右（1_201/1_69.ls，與 Player hitSwapFlip 同怪癖）
      // 快閃之星變身原版只有右序列、左右共用（1_198.ls 無 leftAnimation），
      // 面左時 ben_r_transform_* 靠 paint flipH 鏡像朝左——_r_ 幀面左須翻；
      // 不可對稱化 _l_ 面右（ghostfreak_l_hit 專屬處理會被誤傷）
      target.setFlipX((!/_(r|l)_/.test(key) || /_r_/.test(key)
        || key === 'ghostfreak_l_hit') && target.facing === -1);
      target.applyFrameOrigin?.(); // flip 轉換幀重套 reg origin（setExternalFrame 用舊 flip 算）
      target.setScale(1); // 原尺寸 1:1（占位角色變身期間亦照原版影格尺寸）
    }
    // 影子尺寸切換點：變身 age22 外星人、變回 age13 小班
    if ((this.pendingForm && age >= 22) || (!this.pendingForm && age >= 13)) {
      this.shadowFormId = null;
    }
    // age7：QuickTransformRays（僅變身，1_127/1_153 等各 Transform action）
    if (this.pendingForm && age === 7) this.quickRaysAge = 0;
  }

  /** QuickTransformRays 逐幀（1_166.ls）：26 幀 blend60、posZ30、loc 玩家+(0,-1) */
  private updateQuickRays(): void {
    if (this.quickRaysAge < 0) return;
    const key = QUICK_TRANSFORM_RAYS[this.quickRaysAge];
    if (key && this.scene.textures.exists(key)) {
      if (!this.quickRays) {
        this.quickRays = this.scene.add.image(0, 0, key).setAlpha(0.6); // depth 依地面 posY（actor 層）
      }
      const tex = this.scene.textures.getFrame(key);
      const [rx, ry] = TRANSFORM_RAY_REG[key];
      this.quickRays.setTexture(key)
        .setPosition(this.initPos.x, this.initPos.y - 1 - 30) // pos+(0,-1)、posZ30（1_166.ls）
        .setDepth(this.initPos.y + 1) // zSortActors 地面 posY，低於綠光/HUD
        .setOrigin(rx / tex.width, ry / tex.height)
        .setScale(1) // 射線原尺寸
        .setVisible(true);
    } else {
      this.quickRays?.setVisible(false); // member(0) 空幀
    }
    this.quickRaysAge++;
    if (this.quickRaysAge >= QUICK_TRANSFORM_RAYS.length) {
      this.quickRaysAge = -1;
      this.quickRays?.destroy();
      this.quickRays = null;
    }
  }

  /** 清理變身殘留：綠光、射線、無敵/忙錄旗標，結束或取消都走這裡。
   *  keepQuickRays：正常播完時 QuickTransformRays 為獨立 actor（1_166.ls
   *  26 幀），不隨變身 action 結束銷毀，尾幀由 updatePlayerDomain 續播自毀 */
  private cleanupTransformFx(keepQuickRays = false): void {
    this.hideGreenBg();
    if (!keepQuickRays) {
      this.quickRays?.destroy();
      this.quickRays = null;
      this.quickRaysAge = -1;
    }
    this.shadowFormId = null;
    this.ray?.destroy();
    this.ray = null;
    const target = this.getTarget?.();
    if (target) {
      const body = target.body as Phaser.Physics.Arcade.Body | null;
      if (body) body.enable = true;
      target.busy = false;
      target.clearBusy?.(); // HIT busyTimer 在 frameLocked 期凍結，勿殘留
      target.invincible = false;
      target.depthLocked = false;
      target.clearTint();
      target.clearExternalFrame?.(); // 回新型態 idle 序列（setForm 已切換）
    }
  }

  private finishTransform(): void {
    this.pendingForm = null;
    this.transforming = false;
    const target = this.getTarget?.();
    if (target) target.setPosition(this.initPos.x, this.initPos.y); // 精準歸位
    this.cleanupTransformFx(true);
  }

  /**
   * HUD 域（原版 HUD.update omnitrix + 能量檢查，1_73/1_158.ls:483-504）：
   * GameScene 於 collisions 後呼叫；active=false（popup 入口）時僅餵
   * bgStep（filmLoop 整數步、hide/popup 期間照走，mainSteps 已 cap 3），
   * 狀態機/能量凍結。flip 僅可見步反轉（1_73.ls:107-109）。
   */
  updateHudDomain(rawDelta: number, active: boolean, gameSteps = 0, mainSteps = 0): void {
    void rawDelta;
    if (this.greenBg?.visible && mainSteps % 2 === 1) this.bgFlip = !this.bgFlip;
    this.bgStep += mainSteps;
    if (this.greenBg?.visible) this.updateTransformBg();
    if (!active) return;
    this.updateStateMachine();

    // 能量倒數（1_158.ls）：剩 180 幀 TIME_LOW，歸零 b10_lose＋變回
    // 任務鎖定期間不倒數（原版任務關 transformAt 不啟動）
    if (this.energyLeft > 0 && !this.locked && this.energyCounting
      && this.state !== OmnitrixState.STATE_TIME_UP
      && this.state !== OmnitrixState.STATE_DEACTIVATE) {
      // 能量以本 render 實際 gameFrame 步數扣（transformDuration 與
      // gameFrame 差，1_158.ls:484-504）：到期/TIME_LOW 對齊幀邊界，
      // 閘門（PLAY 子集）不變、不直接以 startFrame 錨定
      const before = this.energyLeft;
      this.energyLeft -= gameSteps; // 整數幀：剩 180 進 TIME_LOW、0 到期（1_158.ls）
      // 跨門檻錨定跨越邏輯幀（多步批次不晚 0-2 幀，1_158.ls 精確 i=180/0）
      const atThreshold = (th: number) => this.getGameFrame() - gameSteps + (before - th);
      if (this.energyLeft <= 0) {
        this.energyLeft = 0;
        this.playSfx('b10_lose'); // i = 0（levelID 1/12）
        this.untransformNow(atThreshold(0));
        this.updateStateMachine(); // 消費 TIME_UP 餘數 age
      } else if (
        this.energyLeft <= TransformSystem.TIME_LOW_FRAMES
        && this.state !== OmnitrixState.STATE_TIME_LOW
      ) {
        this.setState(OmnitrixState.STATE_TIME_LOW, atThreshold(TransformSystem.TIME_LOW_FRAMES));
        this.updateStateMachine(); // 消費 TIME_LOW 餘數 age（age1 紅錶面+tick）
      }
    }
  }

  /**
   * 玩家域（Ben_Transform 抖動 + Transform action 序列，1_128.ls）：
   * GameScene 於 controller/移動後、player.updateState 前呼叫
   * （原版 updatePlayer 位置，collisions 前恢復脆弱性）。
   */
  updatePlayerDomain(steps: number): void {
    // steps = 本 render 流逝的 player 邏輯步數（GameScene playerSteps，
    // 與 Player.updateState 同相位/同凍結：popup/CHANGE_LEVEL/載入不推進，
    // 原版 player action 不 update，1_158.ls:425-441）。不用 ms 累積器，
    // 免 delta 抖動跳首幀/age7 QuickTransformRays。
    // Ben_Transform（X 按住期間，1_128.ls）：每幀 initPos 周圍抖動
    // x=random(5)-3（-2..2）、y=random(3)-2（-1..1）；放開 X 歸位（onXUp）。
    // 批次多步只剩最終位置，抖一次即可。
    if (this.wheelHeld && this.crouchPos && steps > 0) {
      const t = this.getTarget?.();
      t?.setPosition(
        this.crouchPos.x + Phaser.Math.Between(-2, 2),
        this.crouchPos.y + Phaser.Math.Between(-1, 1),
      );
    }

    // 首幀守衛（startFrame 時間戳，比照 Player）：推進量
    // min(steps-1, E-S)；age1 已同步套用至少渲染一次（變回 age1 為
    // 唯一外星人綠剪影不可跳過），popup 回呼批次末段啟動不多推進
    // （age7 rays/影子切換/finish 不提早），事件型啟動維持補步
    if (this.transforming && this.seqJustStarted) {
      this.seqJustStarted = false;
      steps = Math.min(Math.max(0, steps - 1),
        Math.max(0, this.getGameFrame() - this.seqStartFrame));
      if (steps === 0) return;
    }
    const total = this.seqFrames.length
      || (this.pendingForm ? TransformSystem.TRANSFORM_FRAMES : TransformSystem.UNTRANSFORM_FRAMES);
    for (let s = 0; s < steps; s++) {
      if (this.transforming) {
        this.seqAge++;
        if (this.seqAge <= total) this.applySeqFrame(this.seqAge); // 逐 age 補步，age7/13/22 不跳過
        this.updateQuickRays();
        if (this.seqAge > total) this.finishTransform(); // QuickRays 尾幀續播（keepQuickRays）
        // 能量自 transformAt（放開 X）起倒數，變身動畫期間不暫停（1_158.ls）
      } else if (this.quickRaysAge >= 0) {
        this.updateQuickRays(); // 獨立 actor 播至 26 幀自毀（1_166.ls）
      } else break;
    }
  }

}
