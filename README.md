# Battle Ready（Vite + Phaser 3 + TypeScript）

《Ben 10: Battle Ready》原版照搬還原專案。一切數值、狀態機、座標、流程以原版
Director/Lingo 腳本（`.ls`）為準：tempo 30fps、畫布 600x400 原生解析度（視窗等比例
放大）、所有素材原尺寸不拉伸、遊戲畫面不出現中文。

現況：原版十位外星人（超能獸、四手霸王、火焰人、快閃之星、鬼影、大鋼牙、臭酸怪、
小奇兵、鑽石戰神、變形怪）與全部敵人/Boss 影格已到齊並接線；原版 12 關地圖
（大廳 + 十位任務關 + Boss 關）以原版 layout 資料 + 四主題 tilesets 還原。
日後續作方向（《外星英雄》/《終極英雄》新外星人逐隻替換）尚未實裝，第二階段名單
加入前 stage=2 會 fallback 第一階段名單重打。

## 啟動
- Windows：雙擊專案根目錄的 `START-GAME.bat`（自動 `npm.cmd install` 並開瀏覽器，
  關閉黑色視窗即停止）。
- 或手動：
```bash
npm install   # PowerShell 被執行原則擋住時改用 npm.cmd
npm run dev
```
開啟 http://localhost:5173

## 操作（照原版）
- 方向鍵（WASD 為續作保留）：八方向移動，面向只在水平移動時改變並保持。
- 按住 X：蹲姿 + Omnitrix 輪盤輪換（每 15 幀切換一位，左右鍵可手動切換），
  放開即變身並開始能量倒數；變身中短按 X 提前變回小班。
- Space：攻擊（只有水平方向；按住於 busy 結束自動連發，照原版輪詢）。
- 音樂開關：遊戲中點擊畫面右上角（原版 button_sound_on/off 按鈕位置，圖未匯出
  先以隱形點擊區代替；M 鍵是原版密技組合鍵，不是音樂開關）。任務流程：大廳碰任務標記開彈窗（左右鍵選 ACCEPT/CANCEL、
  Space 確認、Esc 取消）→ 進入該英雄專屬關卡（鎖定該英雄）→ 到達終點過關；
  十關全破後碰 Boss 門進 Boss 關。收集物為原版相撲卡與能量球。

## 結構
```
src/
  main.ts                  Phaser 設定（600x400、渲染鎖 30fps、Arcade Physics）
  data/aliens.ts           原版十位名單與 CHAR_* 參數（速度/威力/尺寸照腳本）
  data/actionSequences.ts  各角色 action 影格序列（照 class_Action_*.ls 幀數）
  data/effectSequences.ts  特效序列（swipe/burst/投射物等）
  data/transformSequences.ts 變身綠剪影序列
  data/characterProfiles.ts 行為註冊器（movementMode/attackPattern/序列/hooks）
  data/frameReg.ts         影格 registration point（來自各 char_* Members.csv）
  data/levels.ts           原版 12 關對應與 LAYER_ITEMS 代碼
  data/maps.ts / maps.json 舊迷宮 fallback 地圖定義（第二階段/JSON 缺檔時用）
  entities/Player.ts       移動/攻擊/受擊/死亡、Y-Sort、影格解析與 reg origin
  systems/TransformSystem.ts Omnitrix 狀態機（ACTIVATE/ROTATE/SELECT/TIME_LOW/TIME_UP）
  systems/AudioManager.ts  音效/BGM（loop 保險，播完自動重播）
  systems/SaveManager.ts   存檔（原版格式，見 LingoFish.ts Blowfish 相容）
  systems/Pathfinder.ts    敵人/Boss 尋路（照原版 heap 實作）
  scenes/BootScene.ts      素材載入（缺圖只警告走 fallback，絕不因 404 崩潰）
  scenes/MenuScene.ts      標題/介紹/操作/說明/載入畫面（gui 原圖原尺寸）
  scenes/GameScene.ts      大廳、12 關、敵人 AI、Boss、HUD、任務彈窗
public/assets/
  characters/<角色名>/     小班、原版十位、全部敵人/Boss 的原版影格（member 名小寫）
                           與未來角色資產槽（五張狀態圖占位，覆蓋同名檔即可換圖）
  levels/level_01~12.json  原版 12 關 layout（六層：background/edges/items/
                           passable/visible/heightMap）
  tilesets/{factory,micro,rafters,sewer}/  四主題原版圖塊（member 名）
  hud/ gui/ game/          原版 cast 圖（HUD、選單、共用物件/特效）
  flash/                   Flash 動畫圖集（intro、彈窗英雄、loading、win）
  audio/                   原版 wav（BGM + 音效）
  core/                    共用物件（terminal/barrel/crate/orb_heal/exit_manhole 等）
  maps/                    舊迷宮 fallback（整張背景 + map.json；obstacle_*.png 已停載，覆蓋無效，障礙物用 core-crate 或共用占位圖）
  collectibles/ ui/ stages/ 續作保留資產（勳章、血量條參考、舞台背景）
```

## 換圖 / 新增角色
- 覆蓋 `public/assets/characters/<角色名>/` 下同名 PNG 即可換圖，不用改程式；
  影格原尺寸顯示，registration point 在 `src/data/frameReg.ts`（自繪新角色的
  reg 量測與 Members.csv 產生由助理處理，不需自行寫 csv）。
- 近白特效圖（swipe/burst 的 247 灰白星形、淡黃火焰）不可去背挖空；
  L 影格若原圖朝右須預鏡像且 regX 同步鏡像（鑽石戰神 L 為另繪朝左，勿鏡像）。
- 缺圖安全 fallback：任何素材未放入只會在 Console 警告並改用占位圖，遊戲照常進行。

## 地圖模式說明
- 現行：原版 12 關走 `public/assets/levels/level_XX.json` + tilesets 圖塊；
  JSON 損壞或缺檔時自動 fallback 舊迷宮（`maps/` 整張背景 + core-crate/共用占位障礙物），不崩潰。
- 模式 B（Tiled tilemap）是早期預留死碼：`maps.json` 無任何 `tiledMapKey`，
  不會被啟用；不要照舊文件加 `tiledMapKey`，新關卡請走 levels JSON 格式。
