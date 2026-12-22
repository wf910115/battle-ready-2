/**
 * 全角色 action 影格序列（原版 class_Action_* 腳本逐幀抽取，2026-12-20 第 21 輪）。
 *
 * - 每條序列：right = 右向（或單向角色唯一）幀序、left = 左向專屬幀序（有才填）；
 *   幀名為原版 member 名小寫（= public/assets/characters/<id>/<幀名>.png 檔名，
 *   與小班 ben_r_ready / 鑽石戰神 diamondhead_r_ready 既有慣例一致），
 *   '' = member(0) 空幀（不顯示）。
 * - RLE 寫法 [幀名, 連續幀數]；repeat = class_Animation.setRepeat（每格停留 repeat 幀，
 *   1_141.ls），loop = class_Animation_Looped（其餘 OneTime/Manual）。
 * - 左右獨立影格角色：ben / wildmutt / fourarms / ghostfreak / ripjaw(+swim) / diamondhead；
 *   單向影格 + flipH 角色：heatblast / xlr8 / stinkfly / greymatter(+zoom) / upgrade /
 *   全部敵人與 boss（腳本只有 me.animation 一條序列）。
 * - 變身/變回序列在 transformSequences.ts，不在此重複。
 * - 影格未填入時播放端走占位 fallback（安全 fallback，不崩潰）；
 *   用戶把 char_*.cct 匯出的 PNG 以 member 名小寫放進 characters/<id>/ 即自動生效。
 */
export interface ActionSeq {
  script: string;
  loop: boolean;
  repeat: number;
  right: [string, number][];
  left?: [string, number][];
}
export type ActionName = 'ready' | 'run' | 'hit' | 'dead' | 'victory' | 'attack' | 'spinattack' | 'laserattack';

export const ACTION_SEQUENCES: Record<string, Partial<Record<ActionName, ActionSeq>>> = {
  ben: {
    ready: { script: '1_124.ls', loop: true, repeat: 8, right: [["ben_r_ready", 1]], left: [["ben_l_ready", 1]] },
    run: { script: '1_125.ls', loop: true, repeat: 2, right: [["ben_r_run_1", 1], ["ben_r_run_2", 2], ["ben_r_run_3", 1], ["ben_r_run_4", 2]], left: [["ben_l_run_1", 1], ["ben_l_run_2", 2], ["ben_l_run_3", 1], ["ben_l_run_4", 2]] },
    attack: { script: '1_47.ls', loop: false, repeat: 1, right: [["ben_r_attack_1", 2], ["ben_r_attack_2", 6]], left: [["ben_l_attack_1", 2], ["ben_l_attack_2", 6]] },
    hit: { script: '1_123.ls', loop: false, repeat: 4, right: [["ben_r_hit", 1]], left: [["ben_l_hit", 1]] },
    dead: { script: '1_48.ls', loop: false, repeat: 1, right: [["ben_r_hit", 3], ["ben_r_fall", 3], ["ben_r_dead", 1]], left: [["ben_l_hit", 3], ["ben_l_fall", 3], ["ben_l_dead", 1]] },
    victory: { script: '1_336.ls', loop: true, repeat: 8, right: [["ben_r_transform_2", 1]], left: [["ben_l_transform_2", 1]] },
  },
  wildmutt: {
    ready: { script: '1_50.ls', loop: true, repeat: 8, right: [["wildmutt_r_ready", 1]], left: [["wildmutt_l_ready", 1]] },
    run: { script: '1_51.ls', loop: true, repeat: 1, right: [["wildmutt_r_run_1", 1], ["wildmutt_r_run_2", 4], ["wildmutt_r_run_3", 4], ["wildmutt_r_run_4", 1]], left: [["wildmutt_l_run_1", 1], ["wildmutt_l_run_2", 4], ["wildmutt_l_run_3", 4], ["wildmutt_l_run_4", 1]] },
    attack: { script: '1_121.ls', loop: false, repeat: 1, right: [["wildmutt_r_run_1", 1], ["wildmutt_r_attack_1", 1], ["wildmutt_r_attack_2", 1], ["wildmutt_r_attack_1", 1], ["wildmutt_r_attack_2", 1], ["wildmutt_r_attack_1", 1], ["wildmutt_r_attack_2", 1], ["wildmutt_r_attack_1", 1], ["wildmutt_r_attack_2", 1], ["wildmutt_r_attack_1", 1], ["wildmutt_r_attack_2", 1], ["wildmutt_r_attack_1", 1], ["wildmutt_r_attack_2", 1], ["wildmutt_r_attack_1", 1], ["wildmutt_r_attack_2", 1], ["wildmutt_r_attack_1", 1], ["wildmutt_r_attack_2", 1], ["wildmutt_r_attack_1", 1], ["wildmutt_r_attack_2", 1]], left: [["wildmutt_l_run_1", 1], ["wildmutt_l_attack_1", 1], ["wildmutt_l_attack_2", 1], ["wildmutt_l_attack_1", 1], ["wildmutt_l_attack_2", 1], ["wildmutt_l_attack_1", 1], ["wildmutt_l_attack_2", 1], ["wildmutt_l_attack_1", 1], ["wildmutt_l_attack_2", 1], ["wildmutt_l_attack_1", 1], ["wildmutt_l_attack_2", 1], ["wildmutt_l_attack_1", 1], ["wildmutt_l_attack_2", 1], ["wildmutt_l_attack_1", 1], ["wildmutt_l_attack_2", 1], ["wildmutt_l_attack_1", 1], ["wildmutt_l_attack_2", 1], ["wildmutt_l_attack_1", 1], ["wildmutt_l_attack_2", 1]] },
    hit: { script: '1_49.ls', loop: false, repeat: 4, right: [["wildmutt_r_hit", 1]], left: [["wildmutt_l_hit", 1]] },
    dead: { script: '1_122.ls', loop: false, repeat: 1, right: [["wildmutt_untransform_green", 1], ["wildmutt_r_hit", 3], ["wildmutt_untransform_green", 1], ["wildmutt_r_hit", 2], ["wildmutt_untransform_green", 1], ["ben_hit_green", 1], ["wildmutt_untransform_green", 1], ["ben_hit_green", 1], ["wildmutt_untransform_green", 1], ["ben_r_hit", 1], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_r_fall", 4], ["ben_r_dead", 1]], left: [["wildmutt_untransform_green", 1], ["wildmutt_l_hit", 3], ["wildmutt_untransform_green", 1], ["wildmutt_l_hit", 2], ["wildmutt_untransform_green", 1], ["ben_hit_green", 1], ["wildmutt_untransform_green", 1], ["ben_hit_green", 1], ["wildmutt_untransform_green", 1], ["ben_l_hit", 1], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_l_fall", 2], ["ben_l_dead", 1]] },
    victory: { script: '1_335.ls', loop: true, repeat: 8, right: [["wildmutt_r_victory", 1]], left: [["wildmutt_l_victory", 1]] },
  },
  fourarms: {
    ready: { script: '1_149.ls', loop: true, repeat: 8, right: [["fourarms_r_ready", 1]], left: [["fourarms_l_ready", 1]] },
    run: { script: '1_150.ls', loop: true, repeat: 1, right: [["fourarms_r_run_1", 4], ["fourarms_r_run_2", 2], ["fourarms_r_run_3", 2], ["fourarms_r_run_4", 4], ["fourarms_r_run_5", 2], ["fourarms_r_run_6", 2]], left: [["fourarms_l_run_1", 4], ["fourarms_l_run_2", 2], ["fourarms_l_run_3", 2], ["fourarms_l_run_4", 4], ["fourarms_l_run_5", 2], ["fourarms_l_run_6", 2]] },
    attack: { script: '1_151.ls', loop: false, repeat: 1, right: [["fourarms_r_attack_1", 2], ["fourarms_r_attack_2", 6], ["fourarms_r_attack_1", 1]], left: [["fourarms_l_attack_1", 2], ["fourarms_l_attack_2", 6], ["fourarms_l_attack_1", 1]] },
    hit: { script: '1_56.ls', loop: false, repeat: 4, right: [["fourarms_l_hit", 1]], left: [["fourarms_r_hit", 1]] },
    dead: { script: '1_164.ls', loop: false, repeat: 1, right: [["fourarms_untransform_green", 1], ["fourarms_r_hit", 3], ["fourarms_untransform_green", 1], ["fourarms_r_hit", 2], ["fourarms_untransform_green", 1], ["ben_hit_green", 1], ["fourarms_untransform_green", 1], ["ben_hit_green", 1], ["fourarms_untransform_green", 1], ["ben_r_hit", 1], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_r_fall", 4], ["ben_r_dead", 1]], left: [["fourarms_untransform_green", 1], ["fourarms_l_hit", 3], ["fourarms_untransform_green", 1], ["fourarms_l_hit", 2], ["fourarms_untransform_green", 1], ["ben_hit_green", 1], ["fourarms_untransform_green", 1], ["ben_hit_green", 1], ["fourarms_untransform_green", 1], ["ben_l_hit", 1], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_l_fall", 2], ["ben_l_dead", 1]] },
    victory: { script: '1_339.ls', loop: true, repeat: 8, right: [["fourarms_r_attack_1", 1]], left: [["fourarms_l_attack_1", 1]] },
  },
  heatblast: {
    ready: { script: '1_176.ls', loop: true, repeat: 8, right: [["heatblast_ready", 1]] },
    run: { script: '1_177.ls', loop: true, repeat: 1, right: [["heatblast_run_1", 3], ["heatblast_run_2", 4], ["heatblast_run_3", 3], ["heatblast_run_4", 3], ["heatblast_run_5", 4], ["heatblast_run_6", 3]] },
    attack: { script: '1_178.ls', loop: false, repeat: 1, right: [["heatblast_attack_1", 2], ["heatblast_attack_2", 6]] },
    hit: { script: '1_175.ls', loop: false, repeat: 4, right: [["heatblast_hit", 1]] },
    dead: { script: '1_179.ls', loop: false, repeat: 1, right: [["heatblast_untransform_green", 1], ["heatblast_hit", 3], ["heatblast_untransform_green", 1], ["heatblast_hit", 2], ["heatblast_untransform_green", 1], ["ben_hit_green", 1], ["heatblast_untransform_green", 1], ["ben_hit_green", 1], ["heatblast_untransform_green", 1], ["ben_r_hit", 1], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_r_fall", 4], ["ben_r_dead", 1]], left: [["heatblast_untransform_green", 1], ["heatblast_hit", 3], ["heatblast_untransform_green", 1], ["heatblast_hit", 2], ["heatblast_untransform_green", 1], ["ben_hit_green", 1], ["heatblast_untransform_green", 1], ["ben_hit_green", 1], ["heatblast_untransform_green", 1], ["ben_l_hit", 1], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_l_fall", 2], ["ben_l_dead", 1]] },
    victory: { script: '1_341.ls', loop: true, repeat: 8, right: [["heatblast_victory", 1]] },
  },
  xlr8: {
    ready: { script: '1_194.ls', loop: true, repeat: 8, right: [["xlr8_ready", 1]] },
    run: { script: '1_195.ls', loop: true, repeat: 1, right: [["xlr8_run_1", 2], ["xlr8_run_2", 2], ["xlr8_run_3", 2], ["xlr8_run_4", 2]] },
    attack: { script: '1_196.ls', loop: false, repeat: 1, right: [["xlr8_attack_1", 2], ["xlr8_attack_2", 8]] },
    hit: { script: '1_193.ls', loop: false, repeat: 4, right: [["xlr8_hit", 1]] },
    dead: { script: '1_197.ls', loop: false, repeat: 1, right: [["xlr8_untransform_green", 1], ["xlr8_hit", 3], ["xlr8_untransform_green", 1], ["xlr8_hit", 2], ["xlr8_untransform_green", 1], ["ben_hit_green", 1], ["xlr8_untransform_green", 1], ["ben_hit_green", 1], ["xlr8_untransform_green", 1], ["ben_r_hit", 1], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_r_fall", 4], ["ben_r_dead", 1]], left: [["xlr8_untransform_green", 1], ["xlr8_hit", 3], ["xlr8_untransform_green", 1], ["xlr8_hit", 2], ["xlr8_untransform_green", 1], ["ben_hit_green", 1], ["xlr8_untransform_green", 1], ["ben_hit_green", 1], ["xlr8_untransform_green", 1], ["ben_l_hit", 1], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_l_fall", 2], ["ben_l_dead", 1]] },
    victory: { script: '1_343.ls', loop: true, repeat: 8, right: [["xlr8_attack_1", 1]] },
  },
  ghostfreak: {
    ready: { script: '1_170.ls', loop: true, repeat: 1, right: [["ghostfreak_r_ready_1", 4], ["ghostfreak_r_ready_2", 4], ["ghostfreak_r_ready_3", 4], ["ghostfreak_r_ready_4", 4], ["ghostfreak_r_ready_5", 9]], left: [["ghostfreak_l_ready_1", 4], ["ghostfreak_l_ready_2", 4], ["ghostfreak_l_ready_3", 4], ["ghostfreak_l_ready_4", 4], ["ghostfreak_l_ready_5", 9]] },
    run: { script: '1_171.ls', loop: true, repeat: 1, right: [["ghostfreak_r_run_1", 1], ["ghostfreak_r_run_2", 1], ["ghostfreak_r_run_3", 1], ["ghostfreak_r_run_4", 1], ["ghostfreak_r_run_5", 4]], left: [["ghostfreak_l_run_1", 1], ["ghostfreak_l_run_2", 1], ["ghostfreak_l_run_3", 1], ["ghostfreak_l_run_4", 1], ["ghostfreak_l_run_5", 4]] },
    attack: { script: '1_172.ls', loop: false, repeat: 1, right: [["ghostfreak_r_attack", 11]], left: [["ghostfreak_l_attack", 11]] },
    hit: { script: '1_169.ls', loop: false, repeat: 4, right: [["ghostfreak_l_hit", 1]], left: [["ghostfreak_r_hit", 1]] },
    dead: { script: '1_173.ls', loop: false, repeat: 1, right: [["ghostfreak_untransform_green", 1], ["ghostfreak_r_hit", 3], ["ghostfreak_untransform_green", 1], ["ghostfreak_r_hit", 2], ["ghostfreak_untransform_green", 1], ["ben_hit_green", 1], ["ghostfreak_untransform_green", 1], ["ben_hit_green", 1], ["ghostfreak_untransform_green", 1], ["ben_r_hit", 1], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_r_fall", 4], ["ben_r_dead", 1]], left: [["ghostfreak_untransform_green", 1], ["ghostfreak_l_hit", 3], ["ghostfreak_untransform_green", 1], ["ghostfreak_l_hit", 2], ["ghostfreak_untransform_green", 1], ["ben_hit_green", 1], ["ghostfreak_untransform_green", 1], ["ben_hit_green", 1], ["ghostfreak_untransform_green", 1], ["ben_l_hit", 1], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_l_fall", 2], ["ben_l_dead", 1]] },
    victory: { script: '1_340.ls', loop: true, repeat: 1, right: [["ghostfreak_r_ready_1", 2], ["ghostfreak_r_ready_2", 2], ["ghostfreak_r_ready_3", 2], ["ghostfreak_r_ready_4", 2], ["ghostfreak_r_ready_5", 5]], left: [["ghostfreak_l_ready_1", 2], ["ghostfreak_l_ready_2", 2], ["ghostfreak_l_ready_3", 2], ["ghostfreak_l_ready_4", 2], ["ghostfreak_l_ready_5", 5]] },
  },
  ripjaw: {
    ready: { script: '1_53.ls', loop: true, repeat: 8, right: [["ripjaw_r_ready", 1]], left: [["ripjaw_l_ready", 1]] },
    run: { script: '1_54.ls', loop: true, repeat: 1, right: [["ripjaw_r_run_1", 4], ["ripjaw_r_run_2", 3], ["ripjaw_r_run_3", 4], ["ripjaw_r_run_4", 3]], left: [["ripjaw_l_run_1", 4], ["ripjaw_l_run_2", 3], ["ripjaw_l_run_3", 4], ["ripjaw_l_run_4", 3]] },
    attack: { script: '1_55.ls', loop: false, repeat: 1, right: [["ripjaw_r_attack_1", 2], ["ripjaw_r_attack_2", 2], ["ripjaw_r_attack_3", 5]], left: [["ripjaw_l_attack_1", 2], ["ripjaw_l_attack_2", 2], ["ripjaw_l_attack_3", 5]] },
    hit: { script: '1_52.ls', loop: false, repeat: 4, right: [["ripjaw_r_hit", 1]], left: [["ripjaw_l_hit", 1]] },
    dead: { script: '1_182.ls', loop: false, repeat: 1, right: [["ripjaw_untransform_green", 1], ["ripjaw_r_hit", 3], ["ripjaw_untransform_green", 1], ["ripjaw_r_hit", 2], ["ripjaw_untransform_green", 1], ["ben_hit_green", 1], ["ripjaw_untransform_green", 1], ["ben_hit_green", 1], ["ripjaw_untransform_green", 1], ["ben_r_hit", 1], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_r_fall", 4], ["ben_r_dead", 1]], left: [["ripjaw_untransform_green", 1], ["ripjaw_l_hit", 3], ["ripjaw_untransform_green", 1], ["ripjaw_l_hit", 2], ["ripjaw_untransform_green", 1], ["ben_hit_green", 1], ["ripjaw_untransform_green", 1], ["ben_hit_green", 1], ["ripjaw_untransform_green", 1], ["ben_l_hit", 1], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_l_fall", 2], ["ben_l_dead", 1]] },
    victory: { script: '1_337.ls', loop: true, repeat: 8, right: [["ripjaw_r_attack_1", 1]], left: [["ripjaw_l_attack_1", 1]] },
  },
  ripjawswim: {
    ready: { script: '1_322.ls', loop: true, repeat: 1, right: [["ripjaw_r_swim_1", 5], ["ripjaw_r_swim_2", 3], ["ripjaw_r_swim_3", 5], ["ripjaw_r_swim_2", 3]], left: [["ripjaw_l_swim_1", 5], ["ripjaw_l_swim_2", 3], ["ripjaw_l_swim_3", 5], ["ripjaw_l_swim_2", 3]] },
    run: { script: '1_323.ls', loop: true, repeat: 1, right: [["ripjaw_r_swim_1", 3], ["ripjaw_r_swim_2", 2], ["ripjaw_r_swim_3", 3], ["ripjaw_r_swim_2", 2]], left: [["ripjaw_l_swim_1", 3], ["ripjaw_l_swim_2", 2], ["ripjaw_l_swim_3", 3], ["ripjaw_l_swim_2", 2]] },
    attack: { script: '1_324.ls', loop: false, repeat: 1, right: [["ripjaw_r_swim_attack_2", 4], ["ripjaw_r_swim_attack_1", 5]], left: [["ripjaw_l_swim_attack_2", 4], ["ripjaw_l_swim_attack_1", 5]] },
    hit: { script: '1_321.ls', loop: false, repeat: 4, right: [["ripjaw_r_swim_hit", 1]], left: [["ripjaw_l_swim_hit", 1]] },
    dead: { script: '1_325.ls', loop: false, repeat: 1, right: [["ripjaw_swim_untransform_green", 1], ["ripjaw_r_swim_hit", 3], ["ripjaw_swim_untransform_green", 1], ["ripjaw_r_swim_hit", 2], ["ripjaw_swim_untransform_green", 1], ["ben_hit_green", 1], ["ripjaw_swim_untransform_green", 1], ["ben_hit_green", 1], ["ripjaw_swim_untransform_green", 1], ["ben_r_hit", 1], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_r_fall", 4]], left: [["ripjaw_swim_untransform_green", 1], ["ripjaw_l_swim_hit", 3], ["ripjaw_swim_untransform_green", 1], ["ripjaw_l_swim_hit", 2], ["ripjaw_swim_untransform_green", 1], ["ben_hit_green", 1], ["ripjaw_swim_untransform_green", 1], ["ben_hit_green", 1], ["ripjaw_swim_untransform_green", 1], ["ben_l_hit", 1], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_l_fall", 2]] },
    victory: { script: '1_347.ls', loop: true, repeat: 1, right: [["ripjaw_r_swim_1", 3], ["ripjaw_r_swim_2", 2], ["ripjaw_r_swim_3", 3], ["ripjaw_r_swim_2", 2]], left: [["ripjaw_l_swim_1", 3], ["ripjaw_l_swim_2", 2], ["ripjaw_l_swim_3", 3], ["ripjaw_l_swim_2", 2]] },
  },
  stinkfly: {
    ready: { script: '1_186.ls', loop: true, repeat: 1, right: [["stinkfly_stand", 1]] }, // 地面站立；非 #normal 地面改 ready_1/ready_2 交替+posZ 浮動（Player/GameScene 已接）
    run: { script: '1_187.ls', loop: true, repeat: 1, right: [["stinkfly_run_1", 1], ["stinkfly_run_2", 1]] },
    attack: { script: '1_188.ls', loop: true, repeat: 1, right: [["stinkfly_attack_1", 1], ["stinkfly_attack_2", 1]] },
    hit: { script: '1_185.ls', loop: false, repeat: 4, right: [["stinkfly_hit", 1]] },
    dead: { script: '1_189.ls', loop: false, repeat: 1, right: [["stinkfly_untransform_green", 1], ["stinkfly_hit", 3], ["stinkfly_untransform_green", 1], ["stinkfly_hit", 2], ["stinkfly_untransform_green", 1], ["ben_hit_green", 1], ["stinkfly_untransform_green", 1], ["ben_hit_green", 1], ["stinkfly_untransform_green", 1], ["ben_r_hit", 1], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_r_fall", 4], ["ben_r_dead", 1]], left: [["stinkfly_untransform_green", 1], ["stinkfly_hit", 3], ["stinkfly_untransform_green", 1], ["stinkfly_hit", 2], ["stinkfly_untransform_green", 1], ["ben_hit_green", 1], ["stinkfly_untransform_green", 1], ["ben_hit_green", 1], ["stinkfly_untransform_green", 1], ["ben_l_hit", 1], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_l_fall", 2], ["ben_l_dead", 1]] },
    victory: { script: '1_342.ls', loop: true, repeat: 1, right: [["stinkfly_stand", 2]] },
  },
  greymatter: {
    ready: { script: '1_292.ls', loop: true, repeat: 8, right: [["graymatter_small_ready", 1]] },
    run: { script: '1_293.ls', loop: true, repeat: 1, right: [["graymatter_small_run_1", 2], ["graymatter_small_run_2", 1], ["graymatter_small_run_3", 2], ["graymatter_small_run_4", 1]] },
    attack: { script: '1_294.ls', loop: false, repeat: 1, right: [["graymatter_small_attack_1", 2], ["graymatter_small_attack_2", 6]] },
    hit: { script: '1_291.ls', loop: false, repeat: 4, right: [["graymatter_small_hit", 1]] },
    dead: { script: '1_295.ls', loop: false, repeat: 1, right: [["graymatter_small_untransform_green", 1], ["graymatter_small_hit", 3], ["graymatter_small_untransform_green", 1], ["graymatter_small_hit", 2], ["graymatter_small_untransform_green", 1], ["ben_hit_green", 1], ["graymatter_small_untransform_green", 1], ["ben_hit_green", 1], ["graymatter_small_untransform_green", 1], ["ben_r_hit", 1], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_r_fall", 4], ["ben_r_dead", 1]], left: [["graymatter_small_untransform_green", 1], ["graymatter_small_hit", 3], ["graymatter_small_untransform_green", 1], ["graymatter_small_hit", 2], ["graymatter_small_untransform_green", 1], ["ben_hit_green", 1], ["graymatter_small_untransform_green", 1], ["ben_hit_green", 1], ["graymatter_small_untransform_green", 1], ["ben_l_hit", 1], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_l_fall", 2], ["ben_l_dead", 1]] },
    victory: { script: '1_346.ls', loop: true, repeat: 8, right: [["graymatter_small_attack_1", 1]] },
  },
  greymatterzoom: {
    ready: { script: '1_283.ls', loop: true, repeat: 8, right: [["graymatter_ready", 1]] },
    run: { script: '1_284.ls', loop: true, repeat: 1, right: [["graymatter_run_1", 4], ["graymatter_run_2", 2], ["graymatter_run_3", 4], ["graymatter_run_4", 2]] },
    attack: { script: '1_285.ls', loop: false, repeat: 1, right: [["graymatter_attack_1", 2], ["graymatter_attack_2", 6]] },
    hit: { script: '1_282.ls', loop: false, repeat: 4, right: [["graymatter_hit", 1]] },
    dead: { script: '1_286.ls', loop: false, repeat: 1, right: [["graymatter_untransform_green", 1], ["graymatter_hit", 3], ["graymatter_untransform_green", 1], ["graymatter_hit", 2], ["graymatter_untransform_green", 1], ["ben_hit_green", 1], ["graymatter_untransform_green", 1], ["ben_hit_green", 1], ["graymatter_untransform_green", 1], ["ben_r_hit", 1], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_r_fall", 4], ["ben_r_dead", 1]], left: [["graymatter_untransform_green", 1], ["graymatter_hit", 3], ["graymatter_untransform_green", 1], ["graymatter_hit", 2], ["graymatter_untransform_green", 1], ["ben_hit_green", 1], ["graymatter_untransform_green", 1], ["ben_hit_green", 1], ["graymatter_untransform_green", 1], ["ben_l_hit", 1], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_l_fall", 2], ["ben_l_dead", 1]] },
    victory: { script: '1_345.ls', loop: true, repeat: 8, right: [["graymatter_attack_1", 1]] },
  },
  diamondhead: {
    ready: { script: '1_118.ls', loop: true, repeat: 8, right: [["diamondhead_r_ready", 1]], left: [["diamondhead_l_ready", 1]] },
    run: { script: '1_119.ls', loop: true, repeat: 1, right: [["diamondhead_r_run_1", 4], ["diamondhead_r_run_2", 3], ["diamondhead_r_run_3", 4], ["diamondhead_r_run_4", 3]], left: [["diamondhead_l_run_1", 4], ["diamondhead_l_run_2", 3], ["diamondhead_l_run_3", 4], ["diamondhead_l_run_4", 3]] },
    // 左 5 幀為原版原始數據；實際播放由 DIAMONDHEAD_PROFILE 覆寫為 8 幀（用戶定案），勿直接 seqFromAction
    attack: { script: '1_120.ls', loop: false, repeat: 1, right: [["diamondhead_r_attack_1", 2], ["diamondhead_r_attack_2", 6]], left: [["diamondhead_l_attack_1", 2], ["diamondhead_l_attack_2", 3]] },
    hit: { script: '1_112.ls', loop: false, repeat: 4, right: [["diamondhead_r_hit", 1]], left: [["diamondhead_l_hit", 1]] },
    dead: { script: '1_152.ls', loop: false, repeat: 1, right: [["diamondhead_untransform_green", 1], ["diamondhead_r_hit", 3], ["diamondhead_untransform_green", 1], ["diamondhead_r_hit", 2], ["diamondhead_untransform_green", 1], ["ben_hit_green", 1], ["diamondhead_untransform_green", 1], ["ben_hit_green", 1], ["diamondhead_untransform_green", 1], ["ben_r_hit", 1], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_r_fall", 4], ["ben_r_dead", 1]], left: [["diamondhead_untransform_green", 1], ["diamondhead_l_hit", 3], ["diamondhead_untransform_green", 1], ["diamondhead_l_hit", 2], ["diamondhead_untransform_green", 1], ["ben_hit_green", 1], ["diamondhead_untransform_green", 1], ["ben_hit_green", 1], ["diamondhead_untransform_green", 1], ["ben_l_hit", 1], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_l_fall", 2], ["ben_l_dead", 1]] },
    victory: { script: '1_338.ls', loop: true, repeat: 8, right: [["diamondhead_r_victory", 1]], left: [["diamondhead_l_victory", 1]] },
  },
  upgrade: {
    ready: { script: '1_277.ls', loop: true, repeat: 8, right: [["upgrade_ready", 1]] },
    run: { script: '1_278.ls', loop: true, repeat: 1, right: [["upgrade_run_1", 4], ["upgrade_run_2", 2], ["upgrade_run_3", 4], ["upgrade_run_4", 2]] },
    attack: { script: '1_279.ls', loop: false, repeat: 1, right: [["upgrade_attack_1", 2], ["upgrade_attack_2", 7]] },
    hit: { script: '1_276.ls', loop: false, repeat: 4, right: [["upgrade_hit", 1]] },
    dead: { script: '1_280.ls', loop: false, repeat: 1, right: [["upgrade_untransform_green", 1], ["upgrade_hit", 3], ["upgrade_untransform_green", 1], ["upgrade_hit", 2], ["upgrade_untransform_green", 1], ["ben_hit_green", 1], ["upgrade_untransform_green", 1], ["ben_hit_green", 1], ["upgrade_untransform_green", 1], ["ben_r_hit", 1], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_hit_green", 1], ["ben_r_hit", 2], ["ben_r_fall", 4], ["ben_r_dead", 1]], left: [["upgrade_untransform_green", 1], ["upgrade_hit", 3], ["upgrade_untransform_green", 1], ["upgrade_hit", 2], ["upgrade_untransform_green", 1], ["ben_hit_green", 1], ["upgrade_untransform_green", 1], ["ben_hit_green", 1], ["upgrade_untransform_green", 1], ["ben_l_hit", 1], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_hit_green", 1], ["ben_l_hit", 2], ["ben_l_fall", 2], ["ben_l_dead", 1]] },
    victory: { script: '1_344.ls', loop: true, repeat: 8, right: [["upgrade_victory", 1]] },
  },
  minion1: {
    ready: { script: '1_60.ls', loop: true, repeat: 8, right: [["minion1_ready", 1]] },
    run: { script: '1_61.ls', loop: true, repeat: 1, right: [["minion1_run_1", 3], ["minion1_run_2", 2], ["minion1_run_3", 3], ["minion1_run_4", 2]] },
    attack: { script: '1_57.ls', loop: false, repeat: 1, right: [["minion1_attack_1", 2], ["minion1_attack_2", 4]] },
    hit: { script: '1_59.ls', loop: false, repeat: 4, right: [["minion1_hit", 1]] },
    dead: { script: '1_58.ls', loop: true, repeat: 1, right: [["minion1_hit", 7], ["minion1_hit_pink_1", 1], ["minion1_hit", 2], ["minion1_hit_pink_1", 1], ["minion1_hit", 1], ["minion1_hit_pink_2", 1], ["minion1_hit_pink_1", 1], ["minion1_hit_pink_2", 1], ["minion1_hit_pink_3", 1], ["", 1], ["minion1_hit_pink_2", 1], ["minion1_hit_pink_3", 1], ["", 1], ["minion1_hit_pink_3", 1], ["minion1_hit_pink_2", 1], ["", 1], ["minion1_hit_pink_2", 1], ["", 1], ["minion1_hit_pink_3", 1], ["", 2], ["minion1_hit_pink_3", 1], ["", 1]] },
  },
  minion2: {
    ready: { script: '1_208.ls', loop: true, repeat: 8, right: [["minion2_ready", 1]] },
    run: { script: '1_209.ls', loop: true, repeat: 1, right: [["minion2_run_1", 3], ["minion2_run_2", 2], ["minion2_run_3", 3], ["minion2_run_4", 2]] },
    attack: { script: '1_129.ls', loop: false, repeat: 1, right: [["minion2_attack_1", 3], ["minion2_attack_2", 10], ["minion2_attack_1", 4]] },
    hit: { script: '1_207.ls', loop: false, repeat: 4, right: [["minion2_hit", 1]] },
    dead: { script: '1_206.ls', loop: true, repeat: 1, right: [["minion2_hit", 7], ["minion2_hit_pink_1", 1], ["minion2_hit", 2], ["minion2_hit_pink_1", 1], ["minion2_hit", 1], ["minion2_hit_pink_2", 1], ["minion2_hit_pink_1", 1], ["minion2_hit_pink_2", 1], ["minion2_hit_pink_3", 1], ["", 1], ["minion2_hit_pink_2", 1], ["minion2_hit_pink_3", 1], ["", 1], ["minion2_hit_pink_3", 1], ["minion2_hit_pink_2", 1], ["", 1], ["minion2_hit_pink_2", 1], ["", 1], ["minion2_hit_pink_3", 1], ["", 2], ["minion2_hit_pink_3", 1], ["", 1]] },
  },
  bugbot: {
    ready: { script: '1_218.ls', loop: true, repeat: 8, right: [["bugbot_run_4", 1]] },
    run: { script: '1_219.ls', loop: true, repeat: 1, right: [["bugbot_run_1", 2], ["bugbot_run_2", 1], ["bugbot_run_3", 2], ["bugbot_run_4", 2]] },
    attack: { script: '1_215.ls', loop: false, repeat: 8, right: [["bugbot_run_4", 1]] },
    hit: { script: '1_217.ls', loop: false, repeat: 4, right: [["bugbot_run_3", 1]] },
    dead: { script: '1_216.ls', loop: true, repeat: 1, right: [["bugbot_run_2", 1], ["", 1]] },
  },
  nosebot: {
    ready: { script: '1_213.ls', loop: true, repeat: 8, right: [["nosebot_run_4", 1]] },
    run: { script: '1_214.ls', loop: true, repeat: 2, right: [["nosebot_run_1", 2], ["nosebot_run_2", 1], ["nosebot_run_3", 2], ["nosebot_run_4", 2]] },
    attack: { script: '1_210.ls', loop: false, repeat: 8, right: [["nosebot_run_3", 1]] },
    hit: { script: '1_212.ls', loop: false, repeat: 4, right: [["nosebot_hit", 1]] },
    dead: { script: '1_211.ls', loop: true, repeat: 2, right: [["nosebot_hit", 1], ["", 1]] },
  },
  largebugbot: {
    ready: { script: '1_223.ls', loop: true, repeat: 8, right: [["largebugbot_run_4", 1]] },
    run: { script: '1_224.ls', loop: true, repeat: 1, right: [["largebugbot_run_1", 2], ["largebugbot_run_2", 1], ["largebugbot_run_3", 2], ["largebugbot_run_4", 2]] },
    attack: { script: '1_220.ls', loop: false, repeat: 8, right: [["largebugbot_run_4", 1]] },
    hit: { script: '1_222.ls', loop: false, repeat: 4, right: [["largebugbot_run_3", 1]] },
    dead: { script: '1_221.ls', loop: true, repeat: 2, right: [["largebugbot_run_2", 1], ["", 1]] },
  },
  mechbot: {
    ready: { script: '1_234.ls', loop: true, repeat: 8, right: [["mechbot_attack", 1]] },
    run: { script: '1_235.ls', loop: true, repeat: 1, right: [["mechbot_run_1", 2], ["mechbot_run_2", 2], ["mechbot_run_3", 2], ["mechbot_run_4", 2]] },
    attack: { script: '1_231.ls', loop: false, repeat: 15, right: [["mechbot_attack", 1]] },
    hit: { script: '1_233.ls', loop: false, repeat: 4, right: [["mechbot_hit", 1]] },
    dead: { script: '1_232.ls', loop: true, repeat: 2, right: [["mechbot_hit", 1], ["", 1]] },
  },
  flyingmechbot: {
    ready: { script: '1_239.ls', loop: true, repeat: 8, right: [["flyingmechbot_ready", 1]] },
    run: { script: '1_240.ls', loop: true, repeat: 1, right: [["flyingmechbot_ready", 1]] },
    attack: { script: '1_236.ls', loop: false, repeat: 1, right: [["flyingmechbot_attack_1", 2], ["flyingmechbot_attack_2", 6], ["flyingmechbot_attack_1", 2]] },
    hit: { script: '1_238.ls', loop: false, repeat: 4, right: [["flyingmechbot_hit", 1]] },
    dead: { script: '1_237.ls', loop: true, repeat: 2, right: [["flyingmechbot_hit", 1], ["", 1]] },
  },
  boss: {
    ready: { script: '1_137.ls', loop: true, repeat: 8, right: [["boss_run_5", 1]] },
    run: { script: '1_138.ls', loop: true, repeat: 1, right: [["boss_run_6", 1], ["boss_run_1", 1], ["boss_run_2", 1], ["boss_run_3", 1], ["boss_run_4", 1], ["boss_run_5", 1]] },
    attack: { script: '1_78.ls', loop: false, repeat: 1, right: [["boss_punch_1", 9], ["boss_punch_2", 10]] },
    hit: { script: '1_136.ls', loop: false, repeat: 4, right: [["boss_hit", 1]] },
    dead: { script: '1_135.ls', loop: false, repeat: 1, right: [["boss_hit", 7], ["boss_hit_pink", 1], ["boss_hit", 2], ["boss_hit_pink", 1], ["boss_hit", 1], ["boss_hit_pink", 1], ["boss_hit", 1], ["boss_hit_pink", 1], ["boss_hit", 1], ["boss_hit_pink", 1], ["boss_hit", 1], ["boss_hit_pink", 1], ["boss_hit", 1], ["boss_hit_pink", 1], ["boss_hit", 1], ["boss_hit_pink", 1], ["boss_hit", 1], ["boss_hit_pink", 1], ["boss_hit", 1], ["boss_hit_pink", 1], ["boss_hit", 1], ["boss_hit_pink", 1], ["boss_hit", 1], ["boss_hit_pink", 1], ["boss_hit", 1], ["boss_hit_pink", 1], ["boss_hit", 1], ["boss_hit_pink", 1], ["boss_hit", 44]] },
    spinattack: { script: '1_139.ls', loop: false, repeat: 1, right: [["boss_spin_1", 1], ["boss_spin_2", 1], ["boss_spin_3", 1], ["boss_spin_4", 1], ["boss_spin_5", 1]] },
    laserattack: { script: '1_140.ls', loop: false, repeat: 1, right: [["boss_run_5", 1], ["boss_shoot_1", 1], ["boss_shoot_2", 1], ["boss_shoot_3", 1], ["boss_shoot_4", 1]] },
  },
};

/** 展開 RLE + repeat 為逐幀幀名陣列（facing<0 且有 left 序列時用 left） */
// 序列為靜態常數：展開結果快取（applyEnemyFrame 每隻敵人每幀呼叫，
// 不快取則 30fps 持續新建陣列、boss dead 展開 79 幀，GC 壓力）
const expandCache = new WeakMap<ActionSeq, { right?: string[]; left?: string[] }>();
export function expandActionSeq(seq: ActionSeq, facing: number): string[] {
  const side = facing < 0 && seq.left ? 'left' : 'right';
  let entry = expandCache.get(seq);
  if (!entry) { entry = {}; expandCache.set(seq, entry); }
  let frames = entry[side];
  if (!frames) {
    frames = [];
    for (const [name, count] of seq[side]!) {
      for (let i = 0; i < count * seq.repeat; i++) frames.push(name);
    }
    entry[side] = frames;
  }
  return frames;
}

/** 每角色影格檔清單（BootScene 預載用；缺檔只警告不崩潰，放檔即生效） */
export const CHAR_FRAME_FILES: Record<string, string[]> = {
  ben: ["ben_l_attack_1", "ben_l_attack_2", "ben_l_dead", "ben_l_fall", "ben_l_hit", "ben_l_ready", "ben_l_run_1", "ben_l_run_2", "ben_l_run_3", "ben_l_run_4", "ben_l_transform_1", "ben_l_transform_2", "ben_r_attack_1", "ben_r_attack_2", "ben_r_dead", "ben_r_fall", "ben_r_hit", "ben_r_ready", "ben_r_run_1", "ben_r_run_2", "ben_r_run_3", "ben_r_run_4", "ben_r_transform_1", "ben_r_transform_2"],
  wildmutt: ["wildmutt_l_attack_1", "wildmutt_l_attack_2", "wildmutt_l_hit", "wildmutt_l_ready", "wildmutt_l_run_1", "wildmutt_l_run_2", "wildmutt_l_run_3", "wildmutt_l_run_4", "wildmutt_l_victory", "wildmutt_r_attack_1", "wildmutt_r_attack_2", "wildmutt_r_hit", "wildmutt_r_ready", "wildmutt_r_run_1", "wildmutt_r_run_2", "wildmutt_r_run_3", "wildmutt_r_run_4", "wildmutt_r_victory", "wildmutt_untransform_green", "wildmutt_transform_green"],
  fourarms: ["fourarms_l_attack_1", "fourarms_l_attack_2", "fourarms_l_hit", "fourarms_l_ready", "fourarms_l_run_1", "fourarms_l_run_2", "fourarms_l_run_3", "fourarms_l_run_4", "fourarms_l_run_5", "fourarms_l_run_6", "fourarms_r_attack_1", "fourarms_r_attack_2", "fourarms_r_hit", "fourarms_r_ready", "fourarms_r_run_1", "fourarms_r_run_2", "fourarms_r_run_3", "fourarms_r_run_4", "fourarms_r_run_5", "fourarms_r_run_6", "fourarms_transform_green", "fourarms_untransform_green"],
  heatblast: ["heatblast_attack_1", "heatblast_attack_2", "heatblast_hit", "heatblast_ready", "heatblast_run_1", "heatblast_run_2", "heatblast_run_3", "heatblast_run_4", "heatblast_run_5", "heatblast_run_6", "heatblast_untransform_green", "heatblast_victory", "heatblast_transform_green"],
  xlr8: ["xlr8_attack_1", "xlr8_attack_2", "xlr8_hit", "xlr8_ready", "xlr8_run_1", "xlr8_run_2", "xlr8_run_3", "xlr8_run_4", "xlr8_untransform_green", "xlr8_transform_green"],
  ghostfreak: ["ghostfreak_l_attack", "ghostfreak_l_hit", "ghostfreak_l_ready_1", "ghostfreak_l_ready_2", "ghostfreak_l_ready_3", "ghostfreak_l_ready_4", "ghostfreak_l_ready_5", "ghostfreak_l_run_1", "ghostfreak_l_run_2", "ghostfreak_l_run_3", "ghostfreak_l_run_4", "ghostfreak_l_run_5", "ghostfreak_r_attack", "ghostfreak_r_hit", "ghostfreak_r_ready_1", "ghostfreak_r_ready_2", "ghostfreak_r_ready_3", "ghostfreak_r_ready_4", "ghostfreak_r_ready_5", "ghostfreak_r_run_1", "ghostfreak_r_run_2", "ghostfreak_r_run_3", "ghostfreak_r_run_4", "ghostfreak_r_run_5", "ghostfreak_untransform_green", "ghostfreak_transform_green"],
  ripjaw: ["ripjaw_l_attack_1", "ripjaw_l_attack_2", "ripjaw_l_attack_3", "ripjaw_l_hit", "ripjaw_l_ready", "ripjaw_l_run_1", "ripjaw_l_run_2", "ripjaw_l_run_3", "ripjaw_l_run_4", "ripjaw_r_attack_1", "ripjaw_r_attack_2", "ripjaw_r_attack_3", "ripjaw_r_hit", "ripjaw_r_ready", "ripjaw_r_run_1", "ripjaw_r_run_2", "ripjaw_r_run_3", "ripjaw_r_run_4", "ripjaw_untransform_green", "ripjaw_transform_green"],
  ripjawswim: ["ripjaw_l_swim_1", "ripjaw_l_swim_2", "ripjaw_l_swim_3", "ripjaw_l_swim_attack_1", "ripjaw_l_swim_attack_2", "ripjaw_l_swim_hit", "ripjaw_r_swim_1", "ripjaw_r_swim_2", "ripjaw_r_swim_3", "ripjaw_r_swim_attack_1", "ripjaw_r_swim_attack_2", "ripjaw_r_swim_hit", "ripjaw_swim_untransform_green", "ripjaw_swim_transform_green"],
  stinkfly: ["stinkfly_attack_1", "stinkfly_attack_2", "stinkfly_hit", "stinkfly_run_1", "stinkfly_ready_1", "stinkfly_ready_2", "stinkfly_run_2", "stinkfly_stand", "stinkfly_untransform_green", "stinkfly_transform_green"],
  greymatter: ["graymatter_small_attack_1", "graymatter_small_attack_2", "graymatter_small_hit", "graymatter_small_ready", "graymatter_small_run_1", "graymatter_small_run_2", "graymatter_small_run_3", "graymatter_small_run_4", "graymatter_small_untransform_green", "graymatter_small_transform_green"],
  greymatterzoom: ["graymatter_attack_1", "graymatter_attack_2", "graymatter_hit", "graymatter_ready", "graymatter_run_1", "graymatter_run_2", "graymatter_run_3", "graymatter_run_4", "graymatter_untransform_green", "graymatter_transform_green"],
  diamondhead: ["diamondhead_l_attack_1", "diamondhead_l_attack_2", "diamondhead_l_hit", "diamondhead_l_ready", "diamondhead_l_run_1", "diamondhead_l_run_2", "diamondhead_l_run_3", "diamondhead_l_run_4", "diamondhead_l_victory", "diamondhead_r_attack_1", "diamondhead_r_attack_2", "diamondhead_r_hit", "diamondhead_r_ready", "diamondhead_r_run_1", "diamondhead_r_run_2", "diamondhead_r_run_3", "diamondhead_r_run_4", "diamondhead_r_victory", "diamondhead_transform_green", "diamondhead_untransform_green"],
  upgrade: ["upgrade_attack_1", "upgrade_attack_2", "upgrade_hit", "upgrade_ready", "upgrade_run_1", "upgrade_run_2", "upgrade_run_3", "upgrade_run_4", "upgrade_untransform_green", "upgrade_victory", "upgrade_transform_green"],
  minion1: ["minion1_attack_1", "minion1_attack_2", "minion1_hit", "minion1_hit_pink_1", "minion1_hit_pink_2", "minion1_hit_pink_3", "minion1_ready", "minion1_run_1", "minion1_run_2", "minion1_run_3", "minion1_run_4"],
  minion2: ["minion2_attack_1", "minion2_attack_2", "minion2_hit", "minion2_hit_pink_1", "minion2_hit_pink_2", "minion2_hit_pink_3", "minion2_ready", "minion2_run_1", "minion2_run_2", "minion2_run_3", "minion2_run_4"],
  bugbot: ["bugbot_run_1", "bugbot_run_2", "bugbot_run_3", "bugbot_run_4"],
  nosebot: ["nosebot_hit", "nosebot_run_1", "nosebot_run_2", "nosebot_run_3", "nosebot_run_4"],
  largebugbot: ["largebugbot_run_1", "largebugbot_run_2", "largebugbot_run_3", "largebugbot_run_4"],
  mechbot: ["mechbot_attack", "mechbot_hit", "mechbot_run_1", "mechbot_run_2", "mechbot_run_3", "mechbot_run_4"],
  flyingmechbot: ["flyingmechbot_attack_1", "flyingmechbot_attack_2", "flyingmechbot_hit", "flyingmechbot_ready"],
  boss: ["boss_hit", "boss_hit_pink", "boss_punch_1", "boss_punch_2", "boss_run_1", "boss_run_2", "boss_run_3", "boss_run_4", "boss_run_5", "boss_run_6", "boss_shoot_1", "boss_shoot_2", "boss_shoot_3", "boss_shoot_4", "boss_spin_1", "boss_spin_2", "boss_spin_3", "boss_spin_4", "boss_spin_5"],
};
