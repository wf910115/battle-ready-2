/**
 * 全角色攻擊／投射命中特效序列（原版 class_Effect_* 腳本逐幀抽取，
 * 2026-12-20 第 24 輪）。
 *
 * - frames = class_Animation_OneTime 的 member 幀序（member 名小寫 =
 *   public/assets/characters/<owner>/<幀名>.png）；每幀停留 1 幀（30fps，
 *   class_Effect.update 1_165.ls：age>1 才 advance，播完 kill）。
 * - alphas = 每幀 blend/100（Director blend 為不透明度%）：swipe 類
 *   update 依 age 設定（age1=80、age2=40），ripjaw/ghostfreak/boss_spin
 *   為 new 時固定 blend（60/60/80），boss punch age2~7 遞減 90→15。
 * - 生成點（age/偏移/posZ）寫在 GameScene 各攻擊處，照各 attack 腳本：
 *   ben 1_47 age3 pos、fourarms 1_151 age3 pos、xlr8 1_196 age3 pos、
 *   ripjaw 1_55 age4 +79/posZ68（swim 1_324 +65/posZ50）、
 *   ghostfreak 1_172 age4 +55/posZ65、heatblast 1_178 age4 +45/posZ65、
 *   stinkfly 1_188 age4 +20/posZ65、upgrade 1_279 age4 +20,+2/posZ50、
 *   diamondhead 1_120 age3 +70/posZ70、nosebot 1_210 age1 +50,+1/posZ35、
 *   bugbot 1_215 age1 +27,+1/posZ13（原版怪癖：用的是 NosebotAttack
 *   特效，bugbot 自己的 class_Effect_BugbotAttack 1_373.ls 從未被生成）、
 *   largebugbot 1_220 age1 +55,+1/posZ22、boss punch 1_78 age10 pos、
 *   boss spin whirl 1_139 START age5 生成、每幀跟隨 pos+(0,20)/posZ20、
 *   END 首幀 kill、Dir 每幀反轉（1_377.ls）。
 * - 投射命中 burst（triggerPayoff，pos/posZ = 子彈當下）：diamondhead
 *   1_355/1_362、heatblast 1_358/1_363、stinkfly 1_361/1_360、
 *   upgrade 1_365/1_364。
 * - 影格未填入時播放端走 fallback（meleeSwipe 占位或不呈現），不崩潰；
 *   用戶把 char_*.cct 匯出的 PNG 以 member 名小寫放進 characters/<owner>/
 *   即自動生效、原尺寸不拉伸。reg point 隨各 cast Members.csv 入
 *   FRAME_REG（frameReg.ts）/EFFECT_REG，未到齊者腳底 origin。
 */
export interface EffectSeq {
  script: string;
  owner: string;
  frames: string[];
  alphas?: number[];
}

const swipe = (name: string): Pick<EffectSeq, 'frames' | 'alphas'> => ({
  frames: [name, name, name],
  alphas: [0.8, 0.4, 0.4],
});
const burst = (prefix: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => `${prefix}_${i + 1}`);
const botEffect = (prefix: string): string[] => [
  ...burst(prefix, 3), ...burst(prefix, 3), ...burst(prefix, 3),
];

export const EFFECT_SEQUENCES: Record<string, EffectSeq> = {
  benSwipe: { script: '1_354.ls', owner: 'ben', ...swipe('ben_swipe') },
  fourarmsSwipe: { script: '1_353.ls', owner: 'fourarms', ...swipe('fourarms_swipe') },
  xlr8Swipe: { script: '1_367.ls', owner: 'xlr8', ...swipe('xlr8_swipe') },
  ripjawEffect: {
    script: '1_369.ls', owner: 'ripjaw',
    frames: ['ripjaw_effect_attack_1', 'ripjaw_effect_attack_2', 'ripjaw_effect_attack_2'],
    alphas: [0.6, 0.6, 0.6],
  },
  ghostfreakSpray: {
    script: '1_334.ls', owner: 'ghostfreak',
    frames: burst('ghostfreak_spray', 6),
    alphas: [0.6, 0.6, 0.6, 0.6, 0.6, 0.6],
  },
  heatblastFire: { script: '1_357.ls', owner: 'heatblast', frames: burst('heatblast_effect_fire', 6) },
  stinkflyPoof: { script: '1_359.ls', owner: 'stinkfly', frames: burst('stinkfly_poof', 4) },
  upgradeBurst: { script: '1_366.ls', owner: 'upgrade', frames: burst('upgrade_attack_burst', 4) },
  diamondheadBurst: {
    script: '1_356.ls', owner: 'diamondhead',
    frames: [1, 2, 3, 4, 5].map((i) => `diamondhead_effect_burst_0${i}`),
  },
  diamondheadProjectileBurst: {
    script: '1_362.ls', owner: 'diamondhead',
    frames: burst('diamondhead_projectile_burst', 5),
  },
  heatblastProjectileBurst: {
    script: '1_363.ls', owner: 'heatblast',
    frames: burst('heatblast_projectile_burst', 5),
  },
  stinkflyProjectileBurst: {
    script: '1_360.ls', owner: 'stinkfly',
    frames: burst('stinkfly_projectile_burst', 5),
  },
  upgradeProjectileBurst: {
    script: '1_364.ls', owner: 'upgrade',
    frames: burst('upgrade_projectile_burst', 5),
  },
  nosebotEffect: { script: '1_375.ls', owner: 'nosebot', frames: botEffect('nosebot_effect_attack') },
  largebugbotEffect: {
    script: '1_374.ls', owner: 'largebugbot',
    frames: botEffect('largebugbot_effect_attack'),
  },
  bossSwipe: {
    script: '1_376.ls', owner: 'boss',
    frames: Array.from({ length: 8 }, () => 'boss_punch_swipe'),
    alphas: [1, 0.9, 0.75, 0.6, 0.45, 0.3, 0.15, 0.15],
  },
  bossSpin: {
    script: '1_377.ls', owner: 'boss',
    frames: ['boss_spin_effect'], alphas: [0.8],
  },
};

/** 每角色特效影格檔清單（BootScene 預載用；缺檔只警告不崩潰，放檔即生效） */
export const EFFECT_FRAME_FILES: Record<string, string[]> = {};
for (const seq of Object.values(EFFECT_SEQUENCES)) {
  const list = (EFFECT_FRAME_FILES[seq.owner] ??= []);
  for (const f of seq.frames) if (!list.includes(f)) list.push(f);
}
