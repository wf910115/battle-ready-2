import Phaser from 'phaser';
import { BEN, resolveStateTextureKey, type AlienDef, type CharacterState } from '../data/aliens';
import { FRAME_REG } from '../data/frameReg';
import {
  getCharacterProfile,
  type ActionState,
  type FrameSequence,
} from '../data/characterProfiles';

/**
 * 玩家實體：俯視角移動、腳底圓形碰撞箱、Y-Sort 深度、原版影格序列切換。
 * 小班與原版十位外星人皆用 char_* cast 左右影格（原尺寸 1:1、reg origin），
 * 序列與幀數照各 action 腳本（characterProfiles / actionSequences）；
 * 缺幀 fallback 占位狀態圖（<id>_default 等，第二階段角色資產槽同）。
 *
 * 原版手感（class_PlayerKeyController）：
 * - 8 方向移動，斜向速度乘 0.7143 正規化（不是除以 sqrt(2) 的 0.7071）
 * - 忙錄（busy：攻擊中 / 變身中）時禁止移動；變身中無敵（invincible）且圖層最前
 */
export class Player extends Phaser.Physics.Arcade.Sprite {
  form: AlienDef | null = null;
  /** 任務關變體 profile（greymatterzoom / ripjawswim），GameScene 進出任務時設定 */
  profileIdOverride: string | null = null;
  /** 目前地面類型（getGroundType 1_92.ls，GameScene 每幀更新）：stinkfly ready 飛行版 /
   *  ghostfreak、stinkfly 空中死亡版依此在 action reset 時選序列 */
  groundType: 'WALL' | 'PHASE' | 'AIR' | 'normal' = 'normal';
  // stinkfly Ready reset 時 latch 的 flying 選擇（1_186.ls:28-46）：
  // idle 影格與 posZ 浮動皆跟著 reset 時選定的動畫，不即時重查地面
  stinkflyFlyingIdle = false;
  facing: 1 | -1 = 1;
  hp = 100; // CHAR_HEALTH[#CHAR_BEN]=100（1_158.ls）
  maxHp = 100;
  /** 忙錄鎖定：攻擊中或變身中為 true，禁止移動與再次攻擊 */
  busy = false;
  /** 無敵：變身期間為 true，不受傷害、不可被中斷 */
  invincible = false;
  /** 變身期間圖層拉至最前，暫停 Y-Sort */
  depthLocked = false;
  private busyTimer = 0;
  // 影格序列播放器（characterProfiles 設定表驅動）
  private seq: FrameSequence | null = null;
  private seqFrames: string[] = [];
  private seqState: ActionState | null = null;
  private seqIndex = 0;
  private seqClock = 0;
  /** playAction 當次 updateState 首幀守衛：序列在該次 render 內啟動
   * （useSkill/pending HIT/移動），本 render 已流逝的邏輯步不算入 age，
   * frame0 至少渲染一次、hit 後退 age1 單步、黑剪影落在 age1 */
  private seqJustStarted = false;
  /** GameScene 注入 gameFrame（比照 TransformSystem）；未注入恆 0 */
  getGameFrame: () => number = () => 0;
  /** 序列邏輯啟動幀 S（原版 actionStartAt，1_69.ls）：批次中段/末段
   * 啟動時守衛推進量 = min(steps-1, E-S)，不多推進 1-2 幀 */
  private seqStartFrame = 0;
  private seqOnHitFrame: ((overdue: number) => void) | null = null; // overdue=批次補步判定幀逾期（第129輪）
  private seqOnComplete: (() => void) | null = null;
  private moving = false;
  /** moveBy 回呼（GameScene 注入 collideWithGrid 夾牆，1_70.ls） */
  onMoveBy: ((dx: number, dy: number) => void) | null = null;
  private hitRetreatSteps = 0;
  private hitElapsed = 0;

  constructor(scene: Phaser.Scene, x: number, y: number) {
    super(scene, x, y, 'ben_default');
    scene.add.existing(this);
    scene.physics.add.existing(this);
    this.setOrigin(0.5, 1);
    this.applyFormSize(BEN.displayHeight, BEN.hitboxRadius);
    this.setCollideWorldBounds(true);
  }

  get charId(): string {
    return this.form ? this.form.id : 'ben';
  }

  /** 影格 origin 照 Members.csv reg point（frameReg.ts）；無 reg 維持腳底 (0.5,1) */
  applyFrameOrigin(): void {
    const reg = FRAME_REG[this.texture.key];
    if (reg) this.setOrigin(this.flipX ? 1 - reg[0] : reg[0], reg[1]);
    else this.setOrigin(0.5, 1);
  }

  /** 依顯示高縮放貼圖，並把腳底圓形碰撞箱設為指定半徑（世界座標 px） */
  private applyFormSize(displayHeight: number, hitboxRadius: number): void {
    // 已接原版影格的角色（小班 / 鑽石戰神）一律原尺寸 1:1，不拉伸任何影格：
    // 各影格高度本來就不同（小班 ready 66 / run 69 / dead 46），
    // 統一縮放到 displayHeight 會把每一格都扯變形。占位角色才用 displayHeight。
    // 目前貼圖是原版影格（<id>_[rl]_* / <id>_*_green / 單向 <id>_ready 等）即原尺寸 1:1；
    // 占位圖（<id>_default/_run_1/_hurt/_attack）才縮放到 displayHeight。
    // 用戶日後把 char_*.cct 影格放進 characters/<id>/，自動改原尺寸、不拉伸。
    const key = this.texture.key;
    // 占位狀態圖（120x160）不可判 native：ben_ 前綴與 run_\d 尾綴會誤判
    // ben_default/run_1/run_2/hurt/attack，缺真影格 fallback 時以 160px
    // 高（原版小班 66px 的 2.4 倍）顯示；占位一律縮放到 displayHeight
    // 尺寸條件涵蓋日後 stage2 英雄占位 <id>_run_1/run_2（120x160 占位
    // 畫布，characters 內該尺寸全為占位狀態圖、無真影格命中）；不可把
    // 正則擴成通用 _run_[12]$，heatblast/xlr8 等該尾綴是真影格
    // 不可加通用 _(...|attack)$：ghostfreak_r/l_attack 為真影格（87x82/80），
    // 會被誤判占位縮至 displayHeight；占位 _default/_hurt/_attack 本就不符
    // native 規則、小班占位已由 ben_ 專屬 regex 涵蓋
    const placeholder = /^ben_(default|run_[12]|hurt|attack)$/.test(key)
      || (this.width === 120 && this.height === 160);
    const native = !placeholder && (key.startsWith('ben_') || /_(r|l)_/.test(key)
      || key.endsWith('_green')
      || /_(ready(_\d)?|stand|victory|hit|run_\d|attack_\d|swim_\d|small_\w+)$/.test(key));
    const scale = native ? 1 : displayHeight / this.height;
    this.setScale(scale);
    this.applyFrameOrigin();
    const body = this.body as Phaser.Physics.Arcade.Body;
    const r = hitboxRadius / scale; // body 尺寸以未縮放的貼圖座標計
    body.setCircle(r, this.width / 2 - r, this.height - r * 2);
  }


  /**
   * 影格貼圖解析：左右獨立圖優先（<id>_r_<影格> / <id>_l_<影格>），
   * 缺某側 fallback 另一側加 flipX，再缺走 resolveStateTextureKey(<id>_default)。
   * origin 照 Members.csv reg point（applyFrameOrigin）；無 reg 者腳底 (0.5,1)。
   */
  private setFrameTexture(frame: string): void {
    const tex0 = this.scene.textures;
    if (frame === '') { this.setVisible(false); return; } // member(0) 空幀
    this.setVisible(true);
    // 完整 member 幀名（actionSequences.ts）：左右獨立圖不翻轉；
    // 單向影格（heatblast_ready 等無 _r_/_l_）面向左時 flipH（原版 paint flipH=Dir<0，1_62.ls）
    // 完整 member 幀名（ben_r_run_1 / fourarms_r_run_1 / graymatter_small_run_1 等）
    // 才走全名解析；小班/鑽石戰神 profile 的短幀名（run_1/attack_1/transform_1）
    // 含底線但不是全名，須走下方左右獨立圖解析，否則誤落占位圖。
    const isFullName = /^(ben|wildmutt|fourarms|heatblast|xlr8|ghostfreak|ripjaw|stinkfly|greymatter|graymatter|diamondhead|upgrade)_/.test(frame);
    if (isFullName) {
      if (tex0.exists(frame)) {
        if (this.texture.key !== frame) {
          this.setTexture(frame);
          const def = this.form ?? BEN;
          this.applyFormSize(def.displayHeight, def.hitboxRadius);
        }
        // HIT 左右互換特例（全遊戲僅兩條：fourarms 1_56.ls / ghostfreak 1_169.ls，
        // right 用 _L_hit、left 用 _R_hit；原版 paint flipH=Dir<0 恆套用 1_62/1_69.ls，
        // 受擊姿勢背向 Dir）。專案 L 圖已預鏡像朝左（ghostfreak_l_hit 為唯一未鏡像、
        // 與 r_hit 同朝左），故：fourarms hit 兩邊皆 flip；ghostfreak hit 僅面向左 flip；
        // ghostfreak death 左向的 l_hit 亦須 flip（右向 hit 同名影格不 flip，以 seqState 區分）。
        // reg origin 由 applyFrameOrigin 在 flip 時取 1-regX 自動正確，勿改圖檔/frameReg。
        const hitSwapFlip =
          (this.seqState === 'hit' && /^fourarms_[rl]_hit$/.test(frame)) ||
          (this.seqState === 'hit' && frame === 'ghostfreak_r_hit') ||
          (this.seqState === 'death' && frame === 'ghostfreak_l_hit');
        this.setFlipX(hitSwapFlip || (!/_(r|l)_/.test(frame) && this.facing < 0));
        this.applyFrameOrigin();
        return;
      }
      // 影格未填入：依幀名尾綴走占位狀態圖（安全 fallback）
      const state: CharacterState = frame.includes('_attack')
        ? 'attack' : frame.includes('_hit') ? 'hurt'
        : frame.includes('_run_') || frame.includes('_swim_') ? 'run_1' : 'default';
      const key = resolveStateTextureKey(tex0, this.charId, state);
      if (this.texture.key !== key) {
        this.setTexture(key);
        const def = this.form ?? BEN;
        this.applyFormSize(def.displayHeight, def.hitboxRadius);
      }
      this.setFlipX(this.facing < 0);
      this.applyFrameOrigin();
      return;
    }
    const side = this.facing > 0 ? 'r' : 'l';
    const other = side === 'r' ? 'l' : 'r';
    const tex = this.scene.textures;
    let key: string;
    let flip = false;
    if (tex.exists(`${this.charId}_${side}_${frame}`)) {
      key = `${this.charId}_${side}_${frame}`;
      flip = false; // 左右獨立圖命中：嚴禁再套 facing 翻轉
    } else if (tex.exists(`${this.charId}_${other}_${frame}`)) {
      key = `${this.charId}_${other}_${frame}`;
      flip = true;
    } else if (frame === 'ready' || frame === 'default') {
      key = resolveStateTextureKey(tex, this.charId, 'default');
      flip = this.facing < 0;
    } else {
      key = resolveStateTextureKey(
        tex, this.charId,
        (frame.startsWith('run') ? frame : frame === 'hit' || frame === 'hurt' ? 'hurt' : 'attack') as CharacterState,
      );
      flip = this.facing < 0;
    }
    if (this.texture.key !== key) {
      this.setTexture(key);
      const def = this.form ?? BEN;
      this.applyFormSize(def.displayHeight, def.hitboxRadius);
    }
    this.setFlipX(flip);
    this.applyFrameOrigin();
  }

  /**
   * 播放角色行為序列（依 characterProfiles 設定表）：
   * hitFrame 拍觸發 onHitFrame（攻擊判定），播完觸發 onComplete。
   * 回傳序列總時長 ms。
   */
  /** 外部指定影格（變身蹲姿等），繞過序列引擎 */
  frameLocked = false;
  private externalFrameKey: string | null = null;
  setExternalFrame(key: string): void {
    this.frameLocked = true;
    this.externalFrameKey = key;
    if (this.scene.textures.exists(key)) {
      this.setTexture(key);
      this.setFlipX(false); // 外部影格皆左右獨立圖（ben_[rl]_transform），不清除會繼承缺側占位的 flipX 再鏡像一次
      this.setScale(1); // 外部影格皆原版影格原尺寸（同 applySeqFrame）；不重設會繼承占位縮放，輪盤蹲姿整段尺寸錯誤
      this.applyFrameOrigin(); // 換幀當下即套 reg origin，不等 PRE_UPDATE 還原
    }
  }
  /** Boot watchdog 遲到圖：蹲姿影格遲到時補套，否則整個輪盤期間停在舊姿勢 */
  refreshExternalFrame(key: string): void {
    if (this.frameLocked && this.externalFrameKey === key) this.setExternalFrame(key);
  }
  clearExternalFrame(): void {
    this.frameLocked = false;
    this.externalFrameKey = null;
    this.playAction('idle');
  }

  playAction(
    state: ActionState,
    opts?: { onHitFrame?: (overdue: number) => void; onComplete?: () => void; startFrame?: number },
  ): number {
    let seq = getCharacterProfile(this.profileIdOverride ?? this.charId).sequences[state];
    // stinkfly Ready reset（1_186.ls）：地面 #normal 用 stinkfly_stand，
    // 非地面（AIR/PHASE/WALL）改 flyingAnimation = ready_1/ready_2 交替 Looped
    if (state === 'idle' && this.charId === 'stinkfly') {
      this.stinkflyFlyingIdle = this.groundType !== 'normal';
      if (this.stinkflyFlyingIdle) {
        seq = { frames: ['stinkfly_ready_1', 'stinkfly_ready_2'], frameMs: 1000 / 30, loop: true };
      }
    }
    if (!seq) {
      // 缺序列（如日後替換英雄 profile 無 victory）須清舊 action，
      // 否則前段 death 續播、其重生 onComplete 會在結算期誤觸發；
      // 但 victory/death 的狀態語意須保留（結算期無敵/不可推擠/
      // canPickup 全靠 actionState，seqState=null 會全失效）
      if (this.seqState === 'hit') this.clearTint();
      this.seq = null; this.seqFrames = [];
      this.seqState = state === 'victory' || state === 'death' ? state : null;
      this.seqOnHitFrame = null; this.seqOnComplete = null;
      // 首幀守衛旗標一併清，否則 busy 錨定脫鉤（最多早 2 幀解除）
      this.seqJustStarted = false; this.hitRetreatSteps = 0; this.hitElapsed = 0;
      // death 的 onComplete（重生）不可同步呼叫：45f stopMusic/75f
      // 失敗訊息排程照常，同步重生會被其蓋上；回傳 0 由呼叫端
      // 以 afterFrames(45) 同錨排程。其餘狀態維持同步
      if (state !== 'death') opts?.onComplete?.();
      return 0;
    }
    // hit action stop()：foreColor=255（1_123.ls）；被 death/victory 中斷
    // 時黑剪影不殘留
    if (this.seqState === 'hit' && state !== 'hit') this.clearTint();
    this.seq = seq;
    // 左右 action 幀數不同時依面向選序列（鑽石戰神原版左5/右8，
    // 用戶要求現左右皆 8 幀、勿改回左5，見 characterProfiles）
    this.seqFrames = this.facing < 0 && seq.framesLeft ? seq.framesLeft : seq.frames;
    // ghostfreak Dead illegal 版（1_173.ls）/ stinkfly Dead airborne 版（1_189.ls）：
    // 非 #normal 地面死亡時序列尾端只有 ben_*_fall、無 ben_*_dead（age45 照常結算）
    if (state === 'death' && this.groundType !== 'normal'
      && (this.charId === 'ghostfreak' || this.charId === 'stinkfly')) {
      this.seqFrames = this.seqFrames.map((f) =>
        f === 'ben_r_dead' ? 'ben_r_fall' : f === 'ben_l_dead' ? 'ben_l_fall' : f);
    }
    this.seqState = state;
    this.seqIndex = 0;
    this.seqClock = 0;
    this.seqJustStarted = true;
    this.seqStartFrame = opts?.startFrame ?? this.getGameFrame();
    // HIT age1 即 moveBy(-10*Dir)（hit 全系列），其後每幀一步共 4 步（repeat4）
    this.hitRetreatSteps = 0;
    this.hitElapsed = 0;
    if (state === 'hit') {
      this.hitRetreatSteps = 1;
      if (this.onMoveBy) this.onMoveBy(-10 * this.facing, 0);
      else this.x -= 10 * this.facing;
    }
    this.seqOnHitFrame = opts?.onHitFrame ?? null;
    this.seqOnComplete = opts?.onComplete ?? null;
    this.setFrameTexture(this.seqFrames[0]);
    if (seq.hitFrame === 0) this.seqOnHitFrame?.(0);
    return this.seqFrames.length * (seq.frameMs ?? 66);
  }

  get actionState(): ActionState | null {
    return this.seqState;
  }

  /** 受擊改 Dir 後立即刷新當幀影格面向（paint flipH=Dir<0 每幀套用，
   * 1_62/1_69.ls）：pending HIT 下一幀才啟動，當幀先翻向攻擊者。
   * 換到新面向的序列幀表（同 seqIndex 夾制），hitSwapFlip 等規則
   * 仍由 setFrameTexture 統一決定；frameLocked（變身蹲姿）不碰 */
  refreshFacing(): void {
    if (this.frameLocked) return;
    if (!this.seq || !this.seqFrames.length) {
      // 缺序列但保留 victory/death 語意（fallback 英雄）：至少翻面+reg
      if (this.seqState === 'victory' || this.seqState === 'death') {
        this.setFlipX(this.facing < 0);
        this.applyFrameOrigin();
      }
      return;
    }
    this.seqFrames = this.facing < 0 && this.seq.framesLeft
      ? this.seq.framesLeft : this.seq.frames;
    if (this.seqIndex >= this.seqFrames.length) {
      this.seqIndex = this.seqFrames.length - 1;
    }
    this.setFrameTexture(this.seqFrames[this.seqIndex]);
  }


  /** 變身 / 變回小班：切換型態並同步縮放比例與碰撞箱 */
  setForm(form: AlienDef | null): void {
    this.form = form;
    this.seq = null;
    this.seqState = null;
    // 即使貼圖 key 沒變（同角色重設），也要重新套用尺寸與碰撞箱
    this.setTexture(resolveStateTextureKey(this.scene.textures, this.charId, 'default'));
    const def = form ?? BEN;
    this.applyFormSize(def.displayHeight, def.hitboxRadius);
    this.playAction('idle'); // flipX 由 setFrameTexture 統一決定
  }

  get speed(): number {
    // GraymatterZoom CHAR_SPEED=10（1_156/1_158.ls），小隻版 6
    if (this.profileIdOverride === 'greymatterzoom') return 10 * 30;
    return this.form ? this.form.speed : BEN.speed;
  }

  /** 關卡切換重置（原版 loadLevel 重新 spawnPlayer）：清序列/忙錄/無敵/鎖定殘留 */
  resetForLevelChange(): void {
    this.busy = false;
    this.busyTimer = 0;
    this.invincible = false;
    this.depthLocked = false;
    this.frameLocked = false;
    this.seq = null;
    this.seqState = null;
    this.seqOnHitFrame = null;
    this.seqOnComplete = null;
    this.setAlpha(1).setVisible(true).clearTint();
    const body = this.body as Phaser.Physics.Arcade.Body | null;
    if (body) body.enable = true;
    this.stopMoving();
  }

  /** 進入忙錄狀態 ms 毫秒（攻擊動畫期間），期間禁止移動與攻擊 */
  setBusy(ms: number): void {
    this.busy = true;
    this.busyTimer = ms; // setAction busy 依新 action（1_69.ls），HIT 中斷攻擊不延長
    this.stopMoving();
  }

  /** 變身結束清 busy 殘留計時（HIT 期間被變回截斷時 busyTimer 未扣完） */
  clearBusy(): void {
    this.busy = false;
    this.busyTimer = 0;
  }

  /** 每邏輯幀（30fps）呼叫一次，回傳本幀位移 delta（原版 moveBy 即時位移，
   * 1_89/1_70.ls；不再用 Arcade velocity 連續積分） */
  move(vx: number, vy: number, delta: number): [number, number] {
    const body = this.body as Phaser.Physics.Arcade.Body;
    body.setVelocity(0, 0);
    if (this.busy) return [0, 0];
    // 原版斜向正規化：x *= 0.7143; y *= 0.7143
    let nx = vx;
    let ny = vy;
    if (vx !== 0 && vy !== 0) {
      nx *= 0.7143;
      ny *= 0.7143;
    }
    if (vx !== 0) {
      const next = vx > 0 ? 1 : -1;
      if (next !== this.facing) {
        this.facing = next;
        // class_PlayerKeyController（1_89.ls）：Dir 改變時 getAction().reset()，
        // 目前 action（READY/RUN）序列 age 歸零重播，非延續原幀序換側。
        if (this.seq && (this.seqState === 'run' || this.seqState === 'idle')) {
          this.playAction('run');
        } else if (this.seq) {
          this.setFrameTexture(this.seqFrames[this.seqIndex]);
        }
      }
    }
    this.moving = true;
    if (!this.seq || this.seqState === 'idle') this.playAction('run');
    // speed 為 px/s（CHAR_SPEED*30），每幀 delta = speed/30；垂直 VERTICAL_SCALAR=0.8
    return [nx * this.speed / 30, ny * this.speed * 0.8 / 30];
  }

  /** freeze=true（popup/CHANGE_LEVEL/載入畫面）：原版 player action 不
   * update、paint 畫凍結當前 member（1_158.ls:709-713,425-432），只歸零
   * velocity、不切 idle；frameLocked（輪盤蹲姿）同理不被 idle 覆蓋 */
  stopMoving(freeze = false): void {
    (this.body as Phaser.Physics.Arcade.Body).setVelocity(0, 0);
    this.moving = false;
    if (freeze || this.frameLocked) return;
    // 缺序列保留的 victory/death 語意（seq=null）：不可被 idle 洗掉，
    // 結算期無敵/不可拾取/不可推擠靠 seqState（替換英雄 fallback 路徑）
    if (this.seqState === 'victory' || this.seqState === 'death') return;
    // 非 looping 序列（攻擊/受擊/死亡）播放中不切 idle，flip 不被覆寫
    if (!this.seq || this.seqState === 'run' || this.seqState === 'idle') {
      if (this.seqState !== 'idle') this.playAction('idle');
    }
  }

  /** steps = 本 render 流逝的 gameFrame 邏輯步數（GameScene frameClock
   * 迴圈計數，與 fxAfter/敵人 anim 同相位；原版 action age 以 tempo
   * 30fps 幀推進 1_69.ls，不用牆鐘 ms，避免 delta jitter 使影格與
   * 判定 age 差一幀） */
  updateState(steps: number): void {
    const delta = steps * (1000 / 30);
    if (this.frameLocked) return; // 變身蹲姿鎖定，不被 idle 序列覆蓋
    // 首幀守衛（startFrame 時間戳）：推進量 = min(steps-1, E-S)。
    // 批次末段才邏輯啟動（攻擊輪詢/pending due=E）只到 age1，不多
    // 推進 1-2 幀（hitFrame 判定/後退/黑剪影/死亡 onComplete 與
    // busy/skillCd 同錨）；pending 首步到期（S=E-2）照常補 2 步；
    // 事件型啟動（S 在批次前）被 steps-1 cap，維持補步行為。
    // busy 扣 min(steps, 推進量+1)，與序列同錨不脫鉤
    let seqDelta = delta;
    let busyDelta = delta;
    if (this.seq && this.seqJustStarted) {
      this.seqJustStarted = false;
      if (this.seqState === 'hit') this.setTintFill(0x000000); // age1 黑剪影
      const seqSteps = Math.min(Math.max(0, steps - 1),
        Math.max(0, this.getGameFrame() - this.seqStartFrame));
      seqDelta = seqSteps * (1000 / 30);
      busyDelta = Math.min(steps, seqSteps + 1) * (1000 / 30);
    }
    if (this.seq && seqDelta > 0) {
      // 受擊（1_123/1_112.ls）：每幀（30fps）moveBy(-10*Dir) 共 4 步（age1
      // 已在 playAction 執行，age5 已切 READY 不再後退），age1 黑、age2=255
      if (this.seqState === 'hit') {
        this.hitElapsed += seqDelta;
        const steps = Math.min(4, Math.floor(this.hitElapsed / (1000 / 30)) + 1);
        while (this.hitRetreatSteps < steps) {
          this.hitRetreatSteps++;
          if (this.onMoveBy) this.onMoveBy(-10 * this.facing, 0);
          else this.x -= 10 * this.facing;
        }
        // 黑剪影僅 age1（守衛分支已套 foreColor=0）；本分支為 age>=2，
        // foreColor=255 一律清除，否則 seqIndex 遞增前再套一次黑、多停 1 幀
        if (seqDelta > 0) this.clearTint();
      }
      this.seqClock += seqDelta;
      const frameMs = this.seq.frameMs ?? 66;
      while (this.seq && this.seqClock >= frameMs) {
        this.seqClock -= frameMs;
        this.seqIndex++;
        if (this.seqIndex >= this.seqFrames.length) {
          if (this.seq.loop) {
            this.seqIndex = 0;
          } else {
            const done = this.seqOnComplete;
            this.seq = null;
            this.seqState = null;
            this.seqOnHitFrame = null;
            this.seqOnComplete = null;
            this.setAlpha(1);
            this.clearTint(); // hit action stop()：foreColor=255
            done?.();
            if (!this.seq) this.playAction(this.moving ? 'run' : 'idle');
            break;
          }
        }
        this.setFrameTexture(this.seqFrames[this.seqIndex]);
        if (this.seq.hitFrame === this.seqIndex) {
          // 批次補步一次推進跨過判定幀：回呼在批次末、邏輯判定幀已過，
          // 逾期量傳呼叫端錨定敵人 hit 排程（第129輪）；無批次時為 0
          const expected = this.seqStartFrame
            + this.seqIndex * (frameMs * 30 / 1000);
          this.seqOnHitFrame?.(Math.min(2,
            Math.max(0, Math.round(this.getGameFrame() - expected))));
        }
      }
    }
    if (this.busyTimer > 0) {
      this.busyTimer -= busyDelta;
      // 浮點 epsilon 歸零（同 skillCd）：10/11/12/17 幀 busy 殘留正
      // epsilon 會晚一幀解鎖移動；合法最小正值為一幀 33.3ms
      if (this.busyTimer < 1) this.busyTimer = 0;
      if (this.busyTimer <= 0 && !this.invincible) this.busy = false;
    }
  }

  /** Y-Sort：depth = 腳底 Y（origin 在腳底），走過障礙物前後遮擋正確 */
  ySort(): void {
    if (this.depthLocked) return; // 變身中圖層最前，不被 Y-Sort 蓋掉
    this.setDepth(this.y);
  }
}
