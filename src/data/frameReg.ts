/**
 * 角色影格 Registration Point（各 char_*.cct Members.csv，2026-12-21 用戶匯出）。
 * 值為 [regX/圖寬, regY/圖高]，Director sprite loc 即 reg point 位置
 * （class_Actor.paint 1_62.ls：loc = pos - posZ）；flipX 時 originX 取 1-值。
 * 後續 char_* 匯出到齊時比照新增（影格放 characters/<id>/ 同名小寫即生效）。
 */
export const FRAME_REG: Record<string, [number, number]> = {
  // 其餘八位外星人 Members.csv（2026-12-21 用戶匯出；L 鏡像者 regX 已鏡像）
  'ghostfreak_l_attack': [54/87, 91/80], // reg(54,91) 87x80 L鏡像 regX=87-33（cast 原圖朝右，1_69.ls flipH）
  'ghostfreak_l_hit': [28/44, 100/87], // reg(28,100) 44x87
  'ghostfreak_l_ready_1': [18/41, 88/84], // reg(18,88) 41x84 L鏡像 regX=41-23（cast 原圖朝右，1_69.ls flipH）
  'ghostfreak_l_ready_2': [18/39, 88/81], // reg(18,88) 39x81 L鏡像 regX=39-21（cast 原圖朝右，1_69.ls flipH）
  'ghostfreak_l_ready_3': [18/40, 88/73], // reg(18,88) 40x73 L鏡像 regX=40-22（cast 原圖朝右，1_69.ls flipH）
  'ghostfreak_l_ready_4': [18/43, 88/78], // reg(18,88) 43x78 L鏡像 regX=43-25（cast 原圖朝右，1_69.ls flipH）
  'ghostfreak_l_ready_5': [18/49, 88/80], // reg(18,88) 49x80 L鏡像 regX=49-31（cast 原圖朝右，1_69.ls flipH）
  'ghostfreak_l_run_1': [29/52, 87/82], // reg(29,87) 52x82 L鏡像 regX=52-23（cast 原圖朝右，1_69.ls flipH）
  'ghostfreak_l_run_2': [29/51, 87/80], // reg(29,87) 51x80 L鏡像 regX=51-22（cast 原圖朝右，1_69.ls flipH）
  'ghostfreak_l_run_3': [29/51, 87/72], // reg(29,87) 51x72 L鏡像 regX=51-22（cast 原圖朝右，1_69.ls flipH）
  'ghostfreak_l_run_4': [29/54, 87/77], // reg(29,87) 54x77 L鏡像 regX=54-25（cast 原圖朝右，1_69.ls flipH）
  'ghostfreak_l_run_5': [29/59, 87/78], // reg(29,87) 59x78 L鏡像 regX=59-30（cast 原圖朝右，1_69.ls flipH）
  'ghostfreak_r_attack': [33/87, 91/82], // reg(33,91) 87x82
  'ghostfreak_r_hit': [29/44, 100/88], // reg(29,100) 44x88
  'ghostfreak_r_ready_1': [23/42, 87/82], // reg(23,87) 42x82
  'ghostfreak_r_ready_2': [20/39, 87/78], // reg(20,87) 39x78
  'ghostfreak_r_ready_3': [22/41, 87/72], // reg(22,87) 41x72
  'ghostfreak_r_ready_4': [25/44, 87/77], // reg(25,87) 44x77
  'ghostfreak_r_ready_5': [30/49, 87/78], // reg(30,87) 49x78
  'ghostfreak_r_run_1': [23/53, 87/82], // reg(23,87) 53x82
  'ghostfreak_r_run_2': [21/51, 87/81], // reg(21,87) 51x81
  'ghostfreak_r_run_3': [22/52, 87/72], // reg(22,87) 52x72
  'ghostfreak_r_run_4': [25/55, 87/77], // reg(25,87) 55x77
  'ghostfreak_r_run_5': [30/60, 87/78], // reg(30,87) 60x78
  'ghostfreak_spray_1': [-6/36, 24/47], // reg(-6,24) 36x47
  'ghostfreak_spray_2': [-21/61, 36/55], // reg(-21,36) 61x55
  'ghostfreak_spray_3': [-37/63, 36/71], // reg(-37,36) 63x71
  'ghostfreak_spray_4': [-53/68, 37/74], // reg(-53,37) 68x74
  'ghostfreak_spray_5': [-78/69, 37/77], // reg(-78,37) 69x77
  'ghostfreak_spray_6': [-103/68, 33/73], // reg(-103,33) 68x73
  'ghostfreak_transform_green': [25/57, 92/83], // reg(25,92) 57x83
  'ghostfreak_untransform_green': [28/44, 100/87], // reg(28,100) 44x87
  'graymatter_ready': [20/38, 58/64], // reg(20,58) 38x64
  'graymatter_run_1': [36/73, 66/55], // reg(36,66) 73x55
  'graymatter_run_2': [22/39, 58/63], // reg(22,58) 39x63
  'graymatter_run_3': [36/71, 65/56], // reg(36,65) 71x56
  'graymatter_run_4': [18/36, 59/62], // reg(18,59) 36x62
  'graymatter_attack_1': [20/40, 58/64], // reg(20,58) 40x64
  'graymatter_attack_2': [22/70, 59/64], // reg(22,59) 70x64
  'graymatter_hit': [42/77, 66/53], // reg(42,66) 77x53
  'graymatter_small_ready': [6/14, 20/22], // reg(6,20) 14x22
  'graymatter_small_run_1': [12/25, 22/19], // reg(12,22) 25x19
  'graymatter_small_run_2': [7/15, 20/21], // reg(7,20) 15x21
  'graymatter_small_run_3': [12/24, 22/20], // reg(12,22) 24x20
  'graymatter_small_run_4': [6/13, 20/21], // reg(6,20) 13x21
  'graymatter_small_attack_1': [7/14, 20/22], // reg(7,20) 14x22
  'graymatter_small_attack_2': [7/24, 20/22], // reg(7,20) 24x22
  'graymatter_small_hit': [14/27, 22/19], // reg(14,22) 27x19
  'graymatter_small_untransform_green': [14/27, 22/19], // reg(14,22) 27x19
  'graymatter_small_transform_green': [6/14, 20/22], // reg(6,20) 14x22
  'graymatter_transform_green': [22/70, 59/64], // reg(22,59) 70x64
  'graymatter_untransform_green': [42/77, 66/53], // reg(42,66) 77x53
  'heatblast_attack_1': [26/51, 88/90], // reg(26,88) 51x90
  'heatblast_attack_2': [25/76, 82/84], // reg(25,82) 76x84
  'heatblast_effect_fire_1': [2/43, 14/28], // reg(2,14) 43x28
  'heatblast_effect_fire_2': [1/69, 16/25], // reg(1,16) 69x25
  'heatblast_effect_fire_3': [0/90, 22/43], // reg(0,22) 90x43
  'heatblast_effect_fire_4': [-7/88, 26/59], // reg(-7,26) 88x59
  'heatblast_effect_fire_5': [-22/74, 28/64], // reg(-22,28) 74x64
  'heatblast_effect_fire_6': [-23/70, 31/64], // reg(-23,31) 70x64
  'heatblast_hit': [46/75, 87/92], // reg(46,87) 75x92
  'heatblast_ready': [20/40, 96/102], // reg(20,96) 40x102
  'heatblast_run_5': [35/70, 92/85], // reg(35,92) 70x85
  'heatblast_run_6': [22/38, 87/88], // reg(22,87) 38x88
  'heatblast_run_1': [27/52, 89/90], // reg(27,89) 52x90
  'heatblast_run_2': [39/74, 92/84], // reg(39,92) 74x84
  'heatblast_run_3': [23/39, 87/87], // reg(23,87) 39x87
  'heatblast_run_4': [27/49, 90/90], // reg(27,90) 49x90
  'heatblast_projectile': [26/45, 8/18], // reg(26,8) 45x18
  'heatblast_transform_green': [20/59, 104/110], // reg(20,104) 59x110
  'heatblast_victory': [20/59, 104/110], // reg(20,104) 59x110
  'heatblast_untransform_green': [46/75, 87/92], // reg(46,87) 75x92
  'heatblast_projectile_burst_1': [19/39, 19/38], // reg(19,19) 39x38
  'heatblast_projectile_burst_2': [29/59, 30/60], // reg(29,30) 59x60
  'heatblast_projectile_burst_3': [34/68, 34/68], // reg(34,34) 68x68
  'heatblast_projectile_burst_4': [41/83, 39/79], // reg(41,39) 83x79
  'heatblast_projectile_burst_5': [41/82, 39/79], // reg(41,39) 82x79
  'ripjaw_r_ready': [24/53, 105/113], // reg(24,105) 53x113
  'ripjaw_r_run_1': [33/68, 97/100], // reg(33,97) 68x100
  'ripjaw_r_run_2': [18/49, 102/103], // reg(18,102) 49x103
  'ripjaw_r_run_3': [31/65, 97/99], // reg(31,97) 65x99
  'ripjaw_r_run_4': [17/48, 102/104], // reg(17,102) 48x104
  'ripjaw_r_attack_1': [33/74, 94/97], // reg(33,94) 74x97
  'ripjaw_r_attack_2': [33/92, 100/100], // reg(33,100) 92x100
  'ripjaw_r_attack_3': [33/103, 87/88], // reg(33,87) 103x88
  'ripjaw_r_swim_1': [92/158, 67/71], // reg(92,67) 158x71
  'ripjaw_r_swim_2': [76/144, 69/93], // reg(76,69) 144x93
  'ripjaw_r_swim_3': [72/139, 71/100], // reg(72,71) 139x100
  'ripjaw_r_swim_attack_1': [72/124, 69/101], // reg(72,69) 124x101
  'ripjaw_r_swim_attack_2': [71/124, 69/99], // reg(71,69) 124x99
  'ripjaw_r_hit': [52/85, 105/110], // reg(52,105) 85x110
  'ripjaw_r_swim_hit': [57/79, 100/104], // reg(57,100) 79x104
  'ripjaw_effect_attack_1': [33/66, 16/32], // reg(33,16) 66x32
  'ripjaw_effect_attack_2': [34/68, 21/43], // reg(34,21) 68x43
  'ripjaw_l_ready': [29/53, 105/113], // reg(29,105) 53x113 L鏡像 regX=53-24（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_run_1': [35/68, 97/100], // reg(35,97) 68x100 L鏡像 regX=68-33（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_run_2': [31/49, 102/103], // reg(31,102) 49x103 L鏡像 regX=49-18（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_run_3': [34/65, 97/99], // reg(34,97) 65x99 L鏡像 regX=65-31（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_run_4': [31/48, 102/104], // reg(31,102) 48x104 L鏡像 regX=48-17（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_attack_1': [41/74, 94/97], // reg(41,94) 74x97 L鏡像 regX=74-33（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_attack_2': [59/92, 100/100], // reg(59,100) 92x100 L鏡像 regX=92-33（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_attack_3': [70/103, 87/87], // reg(70,87) 103x87 L鏡像 regX=103-33（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_swim_1': [66/158, 67/71], // reg(66,67) 158x71 L鏡像 regX=158-92（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_swim_2': [68/144, 69/93], // reg(68,69) 144x93 L鏡像 regX=144-76（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_swim_3': [67/139, 71/100], // reg(67,71) 139x100 L鏡像 regX=139-72（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_swim_attack_1': [52/124, 69/101], // reg(52,69) 124x101 L鏡像 regX=124-72（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_swim_attack_2': [53/124, 69/99], // reg(53,69) 124x99 L鏡像 regX=124-71（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_hit': [33/85, 105/110], // reg(33,105) 85x110 L鏡像 regX=85-52（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_l_swim_hit': [22/79, 100/104], // reg(22,100) 79x104 L鏡像 regX=79-57（cast 原圖朝右，1_69.ls flipH）
  'ripjaw_transform_green': [33/74, 94/97], // reg(33,94) 74x97
  'ripjaw_swim_transform_green': [72/124, 69/101], // reg(72,69) 124x101
  'ripjaw_untransform_green': [52/85, 105/110], // reg(52,105) 85x110
  'ripjaw_swim_untransform_green': [57/79, 100/104], // reg(57,100) 79x104
  'stinkfly_ready_1': [37/76, 111/107], // reg(37,111) 76x107
  'stinkfly_ready_2': [43/82, 102/98], // reg(43,102) 82x98
  'stinkfly_run_1': [45/94, 102/98], // reg(45,102) 94x98
  'stinkfly_run_2': [37/86, 112/108], // reg(37,112) 86x108
  'stinkfly_attack_1': [42/84, 102/97], // reg(42,102) 84x97
  'stinkfly_attack_2': [34/76, 111/106], // reg(34,111) 76x106
  'stinkfly_hit': [45/73, 86/69], // reg(45,86) 73x69
  'stinkfly_stand': [46/78, 104/112], // reg(46,104) 78x112
  'stinkfly_transform_green': [42/84, 102/97], // reg(42,102) 84x97
  'stinkfly_untransform_green': [45/73, 86/69], // reg(45,86) 73x69
  'stinkfly_poof_1': [5/21, 6/15], // reg(5,6) 21x15
  'stinkfly_poof_2': [4/21, 7/17], // reg(4,7) 21x17
  'stinkfly_poof_3': [2/22, 11/23], // reg(2,11) 22x23
  'stinkfly_poof_4': [-1/21, 10/23], // reg(-1,10) 21x23
  'stinkfly_projectile': [30/36, 5/12], // reg(30,5) 36x12
  'stinkfly_projectile_burst_1': [21/42, 22/45], // reg(21,22) 42x45
  'stinkfly_projectile_burst_2': [29/59, 30/60], // reg(29,30) 59x60
  'stinkfly_projectile_burst_3': [34/68, 36/72], // reg(34,36) 68x72
  'stinkfly_projectile_burst_4': [41/83, 39/79], // reg(41,39) 83x79
  'stinkfly_projectile_burst_5': [41/82, 39/79], // reg(41,39) 82x79
  'upgrade_ready': [33/67, 94/97], // reg(33,94) 67x97
  'upgrade_run_1': [30/62, 89/91], // reg(30,89) 62x91
  'upgrade_run_2': [15/29, 91/93], // reg(15,91) 29x93
  'upgrade_run_3': [26/54, 88/90], // reg(26,88) 54x90
  'upgrade_run_4': [15/30, 90/92], // reg(15,90) 30x92
  'upgrade_attack_1': [24/63, 87/91], // reg(24,87) 63x91
  'upgrade_attack_2': [23/60, 82/86], // reg(23,82) 60x86
  'upgrade_victory': [26/62, 90/96], // reg(26,90) 62x96
  'upgrade_hit': [40/75, 116/112], // reg(40,116) 75x112
  'upgrade_attack_burst_1': [16/33, 22/44], // reg(16,22) 33x44
  'upgrade_attack_burst_2': [19/39, 14/29], // reg(19,14) 39x29
  'upgrade_attack_burst_3': [21/42, 18/36], // reg(21,18) 42x36
  'upgrade_attack_burst_4': [22/45, 23/46], // reg(22,23) 45x46
  'upgrade_projectile': [31/63, 6/13], // reg(31,6) 63x13
  'upgrade_transform_green': [26/62, 90/96], // reg(26,90) 62x96
  'upgrade_untransform_green': [40/75, 116/112], // reg(40,116) 75x112
  'upgrade_projectile_burst_1': [19/39, 19/38], // reg(19,19) 39x38
  'upgrade_projectile_burst_2': [29/59, 30/60], // reg(29,30) 59x60
  'upgrade_projectile_burst_3': [34/68, 34/68], // reg(34,34) 68x68
  'upgrade_projectile_burst_4': [41/83, 39/79], // reg(41,39) 83x79
  'upgrade_projectile_burst_5': [41/82, 39/79], // reg(41,39) 82x79
  'wildmutt_r_ready': [39/81, 54/60], // reg(39,54) 81x60
  'wildmutt_r_run_1': [42/84, 50/54], // reg(42,50) 84x54
  'wildmutt_r_run_2': [56/101, 74/64], // reg(56,74) 101x64
  'wildmutt_r_run_3': [35/82, 75/67], // reg(35,75) 82x67
  'wildmutt_r_run_4': [39/76, 55/63], // reg(39,55) 76x63
  'wildmutt_r_hit': [36/64, 88/90], // reg(36,88) 64x90
  'wildmutt_r_victory': [24/54, 118/121], // reg(24,118) 54x121
  'wildmutt_l_ready': [42/81, 54/60], // reg(42,54) 81x60 L鏡像 regX=81-39（cast 原圖朝右，1_69.ls flipH）
  'wildmutt_l_run_1': [42/84, 50/54], // reg(42,50) 84x54 L鏡像 regX=84-42（cast 原圖朝右，1_69.ls flipH）
  'wildmutt_l_run_2': [45/101, 74/64], // reg(45,74) 101x64 L鏡像 regX=101-56（cast 原圖朝右，1_69.ls flipH）
  'wildmutt_l_run_3': [47/82, 75/67], // reg(47,75) 82x67 L鏡像 regX=82-35（cast 原圖朝右，1_69.ls flipH）
  'wildmutt_l_run_4': [37/76, 55/63], // reg(37,55) 76x63 L鏡像 regX=76-39（cast 原圖朝右，1_69.ls flipH）
  'wildmutt_l_hit': [28/64, 88/90], // reg(28,88) 64x90 L鏡像 regX=64-36（cast 原圖朝右，1_69.ls flipH）
  'wildmutt_l_victory': [30/54, 118/121], // reg(30,118) 54x121 L鏡像 regX=54-24（cast 原圖朝右，1_69.ls flipH）
  'wildmutt_transform_green': [24/54, 118/121], // reg(24,118) 54x121
  'wildmutt_untransform_green': [36/64, 88/90], // reg(36,88) 64x90
  'wildmutt_r_attack_1': [45/98, 52/56], // reg(45,52) 98x56
  'wildmutt_r_attack_2': [42/101, 59/63], // reg(42,59) 101x63
  'wildmutt_l_attack_1': [51/98, 54/58], // reg(51,54) 98x58 L鏡像 regX=98-47（cast 原圖朝右，1_69.ls flipH）
  'wildmutt_l_attack_2': [57/101, 58/63], // reg(57,58) 101x63 L鏡像 regX=101-44（cast 原圖朝右，1_69.ls flipH）
  'xlr8_ready': [41/73, 70/74], // reg(41,70) 73x74
  'xlr8_run_1': [60/95, 53/56], // reg(60,53) 95x56
  'xlr8_run_2': [66/99, 54/59], // reg(66,54) 99x59
  'xlr8_run_3': [62/97, 53/56], // reg(62,53) 97x56
  'xlr8_run_4': [67/100, 54/59], // reg(67,54) 100x59
  'xlr8_attack_1': [57/85, 59/66], // reg(57,59) 85x66
  'xlr8_attack_2': [41/103, 54/59], // reg(41,54) 103x59
  'xlr8_hit': [29/53, 72/71], // reg(29,72) 53x71
  'xlr8_swipe': [66/129, 84/89], // reg(66,84) 129x89
  'xlr8_transform_green': [57/85, 59/66], // reg(57,59) 85x66
  'xlr8_untransform_green': [29/53, 72/71], // reg(29,72) 53x71
  // char_Diamondhead Members.csv（2026-12-21 用戶補給；L 圖為原版另繪朝左圖、非 R 鏡像，reg 照 csv 原值，勿鏡像 regX）
  'diamondhead_projectile': [22/45, 8/16], // reg(22,8) 45x16
  'diamondhead_r_ready': [35/63, 87/93], // reg(35,87) 63x93
  'diamondhead_r_run_1': [29/56, 91/93], // reg(29,91) 56x93
  'diamondhead_r_run_2': [28/41, 93/95], // reg(28,93) 41x95
  'diamondhead_r_run_3': [29/55, 91/93], // reg(29,91) 55x93
  'diamondhead_r_run_4': [28/42, 93/94], // reg(28,93) 42x94
  'diamondhead_r_attack_1': [32/86, 84/89], // reg(32,84) 86x89
  'diamondhead_r_attack_2': [37/103, 86/92], // reg(37,86) 103x92
  'diamondhead_r_hit': [38/76, 86/92], // reg(38,86) 76x92
  'diamondhead_r_victory': [44/91, 85/91], // reg(44,85) 91x91
  'diamondhead_l_ready': [36/63, 87/94], // reg(36,87) 63x94
  'diamondhead_l_run_1': [29/56, 90/92], // reg(29,90) 56x92
  'diamondhead_l_run_2': [29/41, 93/94], // reg(29,93) 41x94
  'diamondhead_l_run_3': [30/56, 90/92], // reg(30,90) 56x92
  'diamondhead_l_run_4': [28/42, 93/94], // reg(28,93) 42x94
  'diamondhead_l_attack_1': [32/85, 84/89], // reg(32,84) 85x89
  'diamondhead_l_attack_2': [37/104, 86/92], // reg(37,86) 104x92
  'diamondhead_l_hit': [38/76, 86/92], // reg(38,86) 76x92
  'diamondhead_l_victory': [44/92, 85/91], // reg(44,85) 92x91
  'diamondhead_untransform_green': [38/76, 86/92], // reg(38,86) 76x92
  'diamondhead_transform_green': [44/92, 85/91], // reg(44,85) 92x91
  'diamondhead_effect_burst_01': [5/10, 7/15], // reg(5,7) 10x15
  'diamondhead_effect_burst_02': [14/27, 15/33], // reg(14,15) 27x33
  'diamondhead_effect_burst_03': [19/33, 14/36], // reg(19,14) 33x36
  'diamondhead_effect_burst_04': [20/27, 17/40], // reg(20,17) 27x40
  'diamondhead_effect_burst_05': [16/23, 18/33], // reg(16,18) 23x33
  'diamondhead_projectile_burst_1': [23/47, 21/42], // reg(23,21) 47x42
  'diamondhead_projectile_burst_2': [31/62, 31/62], // reg(31,31) 62x62
  'diamondhead_projectile_burst_3': [36/73, 34/68], // reg(36,34) 73x68
  'diamondhead_projectile_burst_4': [41/83, 39/78], // reg(41,39) 83x78
  'diamondhead_projectile_burst_5': [41/82, 39/79], // reg(41,39) 82x79
  'boss_run_1': [68/148, 181/206], // reg(68,181) 148x206
  'boss_run_2': [76/157, 181/210], // reg(76,181) 157x210
  'boss_run_3': [77/157, 181/207], // reg(77,181) 157x207
  'boss_run_4': [68/148, 181/208], // reg(68,181) 148x208
  'boss_run_5': [77/158, 181/207], // reg(77,181) 158x207
  'boss_run_6': [77/156, 181/186], // reg(77,181) 156x186
  'boss_punch_1': [79/183, 181/208], // reg(79,181) 183x208
  'boss_punch_2': [79/200, 171/200], // reg(79,171) 200x200
  'boss_shoot_1': [73/165, 179/203], // reg(73,179) 165x203
  'boss_shoot_2': [73/173, 177/201], // reg(73,177) 173x201
  'boss_shoot_3': [72/174, 177/201], // reg(72,177) 174x201
  'boss_shoot_4': [73/177, 178/201], // reg(73,178) 177x201
  'boss_hit': [78/170, 163/197], // reg(78,163) 170x197
  'boss_spin_1': [77/137, 178/204], // reg(77,178) 137x204
  'boss_hit_pink': [78/170, 163/197], // reg(78,163) 170x197
  'boss_spin_2': [77/138, 175/201], // reg(77,175) 138x201
  'boss_spin_3': [77/138, 155/181], // reg(77,155) 138x181
  'boss_spin_effect': [106/213, 131/164], // reg(106,131) 213x164
  'boss_burst_01': [25/51, 19/30], // reg(25,19) 51x30
  'boss_burst_02': [47/93, 34/52], // reg(47,34) 93x52
  'boss_burst_03': [59/117, 45/67], // reg(59,45) 117x67
  'boss_burst_04': [68/138, 37/64], // reg(68,37) 138x64
  'boss_burst_05': [74/148, 50/78], // reg(74,50) 148x78
  'boss_burst_06': [16/22, 59/62], // reg(16,59) 22x62
  'boss_burst_07': [10/14, 79/49], // reg(10,79) 14x49
  'bossbullet_01': [26/53, 27/55], // reg(26,27) 53x55
  'bossbullet_02': [29/59, 23/47], // reg(29,23) 59x47
  'bossbullet_03': [30/60, 22/44], // reg(30,22) 60x44
  'bossbullet_04': [31/63, 20/40], // reg(31,20) 63x40
  'boss_punch_swipe': [44/227, 136/99], // reg(44,136) 227x99
  'boss_spin_4': [74/136, 150/178], // reg(74,150) 136x178
  'boss_spin_5': [76/138, 148/175], // reg(76,148) 138x175
  'bugbot_run_1': [22/50, 34/37], // reg(22,34) 50x37
  'bugbot_run_2': [22/50, 34/39], // reg(22,34) 50x39
  'bugbot_run_3': [25/53, 34/40], // reg(25,34) 53x40
  'bugbot_run_4': [22/50, 35/39], // reg(22,35) 50x39
  'bugbot_effect_attack_1': [9/23, 6/14], // reg(9,6) 23x14
  'bugbot_effect_attack_2': [7/27, 7/14], // reg(7,7) 27x14
  'bugbot_effect_attack_3': [9/34, 7/15], // reg(9,7) 34x15
  'flyingmechbot_ready': [49/98, 73/42], // reg(49,73) 98x42
  'flyingmechbot_attack_1': [49/98, 81/60], // reg(49,81) 98x60
  'flyingmechbot_attack_2': [49/98, 88/80], // reg(49,88) 98x80
  'flyingmechbot_hit': [49/99, 91/77], // reg(49,91) 99x77
  'largebugbot_run_1': [42/99, 68/71], // reg(42,68) 99x71
  'largebugbot_run_2': [42/99, 73/76], // reg(42,73) 99x76
  'largebugbot_run_3': [46/103, 73/77], // reg(46,73) 103x77
  'largebugbot_run_4': [41/99, 72/76], // reg(41,72) 99x76
  'largebugbot_effect_attack_1': [10/54, 11/20], // reg(10,11) 54x20
  'largebugbot_effect_attack_2': [8/50, 9/17], // reg(8,9) 50x17
  'largebugbot_effect_attack_3': [10/47, 10/19], // reg(10,10) 47x19
  'mechbot_run_1': [61/134, 101/113], // reg(61,101) 134x113
  'mechbot_run_2': [78/136, 99/107], // reg(78,99) 136x107
  'mechbot_run_3': [70/132, 98/112], // reg(70,98) 132x112
  'mechbot_run_4': [58/124, 100/109], // reg(58,100) 124x109
  'mechbot_attack': [76/156, 99/111], // reg(76,99) 156x111
  'mechbot_hit': [92/136, 103/113], // reg(92,103) 136x113
  'nosebot_run_1': [30/79, 46/48], // reg(30,46) 79x48
  'nosebot_run_2': [32/81, 44/48], // reg(32,44) 81x48
  'nosebot_run_3': [33/83, 43/49], // reg(33,43) 83x49
  'nosebot_run_4': [31/81, 44/48], // reg(31,44) 81x48
  'nosebot_hit': [31/72, 43/47], // reg(31,43) 72x47
  'nosebot_effect_attack_1': [9/54, 8/16], // reg(9,8) 54x16
  'nosebot_effect_attack_2': [6/49, 7/14], // reg(6,7) 49x14
  'nosebot_effect_attack_3': [8/46, 7/15], // reg(8,7) 46x15
  'fourarms_l_attack_1': [47/87, 119/127], // reg(47,119) 87x127
  'fourarms_l_attack_2': [83/123, 117/124], // reg(83,117) 123x124
  'fourarms_l_hit': [34/106, 124/124], // reg(34,124) 106x124
  'fourarms_l_ready': [39/76, 125/132], // reg(39,125) 76x132
  'fourarms_l_run_1': [60/108, 123/114], // reg(60,123) 108x114
  'fourarms_l_run_2': [48/86, 120/123], // reg(48,120) 86x123
  'fourarms_l_run_3': [44/85, 118/119], // reg(44,118) 85x119
  'fourarms_l_run_4': [49/108, 121/109], // reg(49,121) 108x109
  'fourarms_l_run_5': [49/86, 115/117], // reg(49,115) 86x117
  'fourarms_l_run_6': [55/100, 117/118], // reg(55,117) 100x118
  'fourarms_r_attack_1': [40/87, 119/127], // reg(40,119) 87x127
  'fourarms_r_attack_2': [40/123, 117/124], // reg(40,117) 123x124
  'fourarms_r_hit': [72/106, 124/124], // reg(72,124) 106x124
  'fourarms_r_ready': [37/76, 125/132], // reg(37,125) 76x132
  'fourarms_r_run_1': [48/108, 123/114], // reg(48,123) 108x114
  'fourarms_r_run_2': [38/86, 118/123], // reg(38,118) 86x123
  'fourarms_r_run_3': [40/85, 119/119], // reg(40,119) 85x119
  'fourarms_r_run_4': [59/108, 121/109], // reg(59,121) 108x109
  'fourarms_r_run_5': [37/86, 115/117], // reg(37,115) 86x117
  'fourarms_r_run_6': [46/100, 115/118], // reg(46,115) 100x118
  'fourarms_swipe': [50/157, 108/76], // reg(50,108) 157x76
  'fourarms_transform_green': [41/87, 119/127], // reg(41,119) 87x127
  'fourarms_untransform_green': [72/106, 124/124], // reg(72,124) 106x124
  'minion1_ready': [13/28, 69/74], // reg(13,69) 28x74
  'minion1_run_1': [21/40, 69/73], // reg(21,69) 40x73
  'minion1_run_2': [13/27, 69/75], // reg(13,69) 27x75
  'minion1_run_3': [22/40, 69/74], // reg(22,69) 40x74
  'minion1_run_4': [15/29, 69/71], // reg(15,69) 29x71
  'minion1_attack_1': [27/48, 71/74], // reg(27,71) 48x74
  'minion1_attack_2': [27/78, 71/74], // reg(27,71) 78x74
  'minion1_hit': [26/52, 68/71], // reg(26,68) 52x71
  'minion1_hit_pink_1': [26/52, 68/71], // reg(26,68) 52x71
  'minion1_hit_pink_2': [26/52, 68/71], // reg(26,68) 52x71
  'minion1_hit_pink_3': [26/51, 68/71], // reg(26,68) 51x71
  'minion2_ready': [13/30, 68/73], // reg(13,68) 30x73
  'minion2_run_1': [24/43, 70/73], // reg(24,70) 43x73
  'minion2_run_2': [11/30, 69/74], // reg(11,69) 30x74
  'minion2_run_3': [24/43, 70/73], // reg(24,70) 43x73
  'minion2_run_4': [13/32, 69/70], // reg(13,69) 32x70
  'minion2_attack_1': [26/49, 70/74], // reg(26,70) 49x74
  'minion2_attack_2': [25/84, 71/74], // reg(25,71) 84x74
  'minion2_hit': [26/56, 66/70], // reg(26,66) 56x70
  'minion2_hit_pink_1': [26/56, 66/70], // reg(26,66) 56x70
  'minion2_hit_pink_2': [26/56, 66/70], // reg(26,66) 56x70
  'minion2_hit_pink_3': [26/56, 66/70], // reg(26,66) 56x70
};
