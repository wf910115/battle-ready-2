import { TILE, type LevelData } from '../data/levels';

/**
 * 原版尋路（class_Scene navigationGrid 1_92.ls + class_Pathfinder 1_86.ls
 * + class_PathfinderPath 1_87.ls）照搬：
 * - navigationGrid 為半格（25px）解析度，尺寸 = layout 寬高 x2，column-major。
 *   每個 tile 拆 2x2 半格，值取「自身與相鄰 8 格對應方向」中最大的
 *   PASSABLE_*（ALWAYS=0 / FLY=256 / PHASE=1024 / NEVER=2048）；
 *   SOLID tile 四半格皆 NEVER。可破壞物 footprint 以 markFootprint 在
 *   半格上 +1 計數（mod 256 != 0 即不可走，見 isNavTilePassable）。
 * - findPath：A*，直走 cost 10、斜走 14、H = 10 * Manhattan，
 *   depth 上限（AIController 傳 100）為展開次數上限；斜走 corner 判定
 *   照原版腳本（含其 NW/SE 與 NE/SW 檢查格不一致的寫法，不自行修正）。
 * - readPath/getNextPos：沿 coords 逐點前進，接近目標點 15px 內切下一點。
 * 座標一律原版 1-based nav grid 座標；coords 亦同。
 */
export const PASSABLE_ALWAYS = 0;
export const PASSABLE_FLY = 256;
export const PASSABLE_PHASE = 1024;
export const PASSABLE_NEVER = 2048;
export const HALF_TILE = 25; // HALF_TILE_WIDTH/HEIGHT（TILE 50 / 2）

export interface NavPath {
  coords: [number, number][]; // 1-based nav grid 座標
  length: number;
  location: number; // 0-based index into coords（原版 1-based location-1）
  status: 'PATH_FOUND' | 'PATH_NOT_FOUND' | 'FINISHED' | 0;
  xLoc: number;
  yLoc: number;
}

export function newNavPath(): NavPath {
  return { coords: [], length: 0, location: 0, status: 0, xLoc: 0, yLoc: 0 };
}

function passValue(code: number): number {
  switch (code) {
    case TILE.PASSABLE_SOLID: return PASSABLE_NEVER;
    case TILE.PASSABLE_PHASE: return PASSABLE_PHASE;
    case TILE.PASSABLE_AIR: return PASSABLE_FLY;
    default: return PASSABLE_ALWAYS;
  }
}

/**
 * 建立 navigationGrid（1_92.ls new）：回傳 column-major 陣列，
 * 索引 0-based，nav 座標 (x,y) 1-based 對應 grid[x-1][y-1]。
 * footprints：可破壞物 footprint（rect 半格單位 + 世界座標），
 * 之後破壞時以 markFootprint(grid, pos, rect, -1) 解除。
 */
export function buildNavigationGrid(level: LevelData): number[][] {
  const { width, height, passable } = level;
  const grid: number[][] = [];
  for (let x = 1; x <= width; x++) {
    const col1: number[] = [];
    const col2: number[] = [];
    for (let y = 1; y <= height; y++) {
      let g11: number, g12: number, g21: number, g22: number;
      if (passable[x - 1][y - 1] !== TILE.PASSABLE_SOLID) {
        const own = passValue(passable[x - 1][y - 1]);
        g11 = own; g12 = own; g21 = own; g22 = own;
        // 上（y-1）影響 g11/g12；下（y+1）影響 g21/g22
        if (y > 1) {
          const t = passValue(passable[x - 1][y - 2]);
          if (t > g11) g11 = t;
          if (t > g12) g12 = t;
        }
        if (y < height) {
          const t = passValue(passable[x - 1][y]);
          if (t > g21) g21 = t;
          if (t > g22) g22 = t;
        }
        // 左（x-1）影響 g11/g21；右（x+1）影響 g12/g22
        if (x > 1) {
          const t = passValue(passable[x - 2][y - 1]);
          if (t > g11) g11 = t;
          if (t > g21) g21 = t;
        }
        if (x < width) {
          const t = passValue(passable[x][y - 1]);
          if (t > g12) g12 = t;
          if (t > g22) g22 = t;
        }
        // 四角
        if (y > 1 && x > 1) {
          const t = passValue(passable[x - 2][y - 2]);
          if (t > g11) g11 = t;
        }
        if (y > 1 && x < width) {
          const t = passValue(passable[x][y - 2]);
          if (t > g12) g12 = t;
        }
        if (y < height && x > 1) {
          const t = passValue(passable[x - 2][y]);
          if (t > g21) g21 = t;
        }
        if (y < height && x < width) {
          const t = passValue(passable[x][y]);
          if (t > g22) g22 = t;
        }
      } else {
        g11 = PASSABLE_NEVER; g12 = PASSABLE_NEVER;
        g21 = PASSABLE_NEVER; g22 = PASSABLE_NEVER;
      }
      col1.push(g11, g21);
      col2.push(g12, g22);
    }
    grid.push(col1, col2);
  }
  return grid;
}

/** markFootprint（1_92.ls）：footprint rect（半格單位）範圍半格 += delta */
export function markFootprint(
  grid: number[][],
  posX: number,
  posY: number,
  rect: [number, number, number, number],
  delta: 1 | -1,
): void {
  const [l, t, r, b] = rect;
  // 原版 integer(p)/25（1_92.ls）：先四捨五入再向零截斷，非 floor
  const qx = Math.trunc(Math.round(posX) / HALF_TILE);
  const qy = Math.trunc(Math.round(posY) / HALF_TILE);
  const x1 = qx + 1 + l;
  const x2 = qx + r;
  const y1 = qy + 1 + t;
  const y2 = qy + b;
  for (let x = x1; x <= x2; x++) {
    for (let y = y1; y <= y2; y++) {
      if (grid[x - 1] && grid[x - 1][y - 1] !== undefined) {
        grid[x - 1][y - 1] += delta;
      }
    }
  }
}

export type GroundType = 'WALL' | 'PHASE' | 'AIR' | 'normal';

/**
 * getGroundType（class_Scene 1_92.ls）：posToNavGrid = floor(pos/25)+1（1-based），
 * 依序判 PASSABLE_NEVER->#WALL、PHASE->#PHASE、FLY->#AIR，否則 #normal。
 * footprint 計數在低位元組（<256），不影響 PASSABLE_* 位元判定。
 * 座標夾進 grid 範圍（原版 collideWithGrid 已把角色夾在場景內縮一格）。
 */
export function getGroundType(grid: number[][], x: number, y: number): GroundType {
  // posToNavGrid 為 Lingo 整數除法向零截斷（1_92.ls）；clamp 為安全 fallback
  const gx = Math.min(grid.length - 1, Math.max(0, Math.trunc(Math.floor(x) / HALF_TILE)));
  const gy = Math.min(grid[0].length - 1, Math.max(0, Math.trunc(Math.floor(y) / HALF_TILE)));
  const v = grid[gx][gy];
  if (v & PASSABLE_NEVER) return 'WALL';
  if (v & PASSABLE_PHASE) return 'PHASE';
  if (v & PASSABLE_FLY) return 'AIR';
  return 'normal';
}

/** isNavTilePassable（1_92.ls）：x/y 為 1-based nav 座標，mask 為 PASSABLE_* 位元 */
export function isNavTilePassable(
  grid: number[][],
  x: number,
  y: number,
  mask: number,
): boolean {
  if (x < 1 || x > grid.length) return false;
  if (y < 1 || y > grid[0].length) return false;
  const v = grid[x - 1][y - 1];
  if (v % 256 !== 0) return false; // footprint 計數
  if (v & PASSABLE_NEVER) return false;
  if (v & PASSABLE_PHASE) return (mask & PASSABLE_PHASE) !== 0;
  if (v & PASSABLE_FLY) return (mask & PASSABLE_FLY) !== 0;
  return true;
}

/**
 * collideWithGrid（class_Scene 1_92.ls）：角色 moveBy（1_70.ls）每幀
 * 以 startPos=目前位置、endPos=目的地呼叫，函式直接改寫兩者：
 * 先把 start/end 夾進 SCENE_RECT 內縮一格 tile（50px），再以半格
 * nav 座標判定跨格：單軸跨入不可走半格時夾回邊界 -/+ EPSILON(1)；
 * 斜向跨格且兩單軸皆可走、但斜格不可走時，依
 * (endX-pX) > (endY-pY)（原版 signed 比較，非絕對值）決定夾哪一軸。
 * mask 為 PASSABLE_* 位元。回傳是否發生碰撞。
 */
export function collideWithGrid(
  grid: number[][],
  sceneWidth: number,
  sceneHeight: number,
  startPos: [number, number],
  endPos: [number, number],
  mask: number,
): boolean {
  const EPSILON = 1;
  const clampScene = (pos: [number, number]): void => {
    if (pos[0] < 50) pos[0] = 50;
    else if (pos[0] > sceneWidth - 50) pos[0] = sceneWidth - 50;
    if (pos[1] < 50) pos[1] = 50;
    else if (pos[1] > sceneHeight - 50) pos[1] = sceneHeight - 50;
  };
  clampScene(startPos);
  clampScene(endPos);
  const startGridX = Math.floor(startPos[0] / HALF_TILE) + 1;
  const startGridY = Math.floor(startPos[1] / HALF_TILE) + 1;
  const endGridX = Math.floor(endPos[0] / HALF_TILE) + 1;
  const endGridY = Math.floor(endPos[1] / HALF_TILE) + 1;
  let collision = false;
  if (startGridX !== endGridX || startGridY !== endGridY) {
    const deltaGridX = endGridX - startGridX;
    const deltaGridY = endGridY - startGridY;
    if (deltaGridX !== 0 && !isNavTilePassable(grid, startGridX + deltaGridX, startGridY, mask)) {
      endPos[0] = deltaGridX > 0
        ? startGridX * HALF_TILE - EPSILON
        : (startGridX - 1) * HALF_TILE + EPSILON;
      collision = true;
    }
    if (deltaGridY !== 0 && !isNavTilePassable(grid, startGridX, startGridY + deltaGridY, mask)) {
      endPos[1] = deltaGridY > 0
        ? startGridY * HALF_TILE - EPSILON
        : (startGridY - 1) * HALF_TILE + EPSILON;
      collision = true;
    }
    if (!collision && !isNavTilePassable(grid, endGridX, endGridY, mask)) {
      const pX = (endGridX - 1) * HALF_TILE + HALF_TILE / 2;
      const pY = (endGridY - 1) * HALF_TILE + HALF_TILE / 2;
      if (endPos[0] - pX > endPos[1] - pY) {
        if (deltaGridX > 0) {
          endPos[0] = startGridX * HALF_TILE - EPSILON;
          collision = true;
        } else if (deltaGridX < 0) {
          endPos[0] = (startGridX - 1) * HALF_TILE + EPSILON;
          collision = true;
        }
      } else if (deltaGridY > 0) {
        endPos[1] = startGridY * HALF_TILE - EPSILON;
        collision = true;
      } else if (deltaGridY < 0) {
        endPos[1] = (startGridY - 1) * HALF_TILE + EPSILON;
        collision = true;
      }
    }
  }
  return collision;
}

/**
 * findPath（1_86.ls）：起訖為世界座標，mask 為角色 collisionMask，
 * depth 為展開上限（AIController 傳 100）。成功回傳 true 並填 path。
 */
export function findPath(
  grid: number[][],
  path: NavPath,
  startX: number,
  startY: number,
  targetX: number,
  targetY: number,
  mask: number,
  depth: number,
): boolean {
  const gridW = grid.length;
  const gridH = grid[0].length;
  // Lingo 整數除法向零截斷（1_86.ls:53-56），負座標與 floor 差 1 格
  const sx = Math.trunc((Math.floor(startX) - 1) / HALF_TILE) + 1;
  const sy = Math.trunc((Math.floor(startY) - 1) / HALF_TILE) + 1;
  const dx = Math.trunc(Math.floor(targetX) / HALF_TILE) + 1;
  const dy = Math.trunc(Math.floor(targetY) / HALF_TILE) + 1;
  if (sx === dx && sy === dy) {
    // 原版：同格且 path.location>0 回 1，location=0 回 0
    return path.location > 0;
  }
  if (!isNavTilePassable(grid, dx, dy, mask)) {
    // 原版只設 xLoc/yLoc 後 return 0，status/length/location 保留舊值（1_86.ls:63-67）
    path.xLoc = Math.floor(startX);
    path.yLoc = Math.floor(startY);
    return false;
  }
  path.length = 0;
  path.location = 0;

  // 1-based binary heap 逐字照搬 1_86.ls：openList[1..n] 存 itemID，
  // openX/openY/HCost/FCost 以 itemID 索引；插入上浮 <=、decrease-key
  // 原地更新 FCost 後上浮 <（嚴格）、pop 下沉 >=。同 F 值展開順序與原版一致。
  const key = (x: number, y: number) => x * 10000 + y;
  const gCost = new Map<number, number>();
  const parent = new Map<number, [number, number]>();
  const whichList = new Map<number, 'open' | 'closed'>();
  const openList: number[] = [0]; // index 0 不用（1-based）
  const openX: number[] = [0];
  const openY: number[] = [0];
  const hCost: number[] = [0];
  const fCost: number[] = [0];
  let numberOfOpenListItems = 0;
  let newOpenListItemID = 0;
  const swapOpen = (i: number, j: number) => {
    const t = openList[i]; openList[i] = openList[j]; openList[j] = t;
  };
  const bubbleUp = (m0: number, strict: boolean) => {
    let m = m0;
    while (m !== 1) {
      const p = Math.trunc(m / 2);
      const cond = strict
        ? fCost[openList[m]] < fCost[openList[p]]
        : fCost[openList[m]] <= fCost[openList[p]];
      if (!cond) break;
      swapOpen(m, p);
      m = p;
    }
  };

  gCost.set(key(sx, sy), 0);
  numberOfOpenListItems = 1;
  openList[1] = 1;
  openX[1] = sx;
  openY[1] = sy;
  let result = false;
  let depthCount = 0;
  while (depthCount <= depth) {
    depthCount++;
    if (numberOfOpenListItems === 0) { result = false; break; }
    const px = openX[openList[1]];
    const py = openY[openList[1]];
    whichList.set(key(px, py), 'closed');
    numberOfOpenListItems--;
    openList[1] = openList[numberOfOpenListItems + 1];
    // pop 下沉（1_86.ls:95-118，>=）
    let v = 1;
    for (;;) {
      const u = v;
      if (2 * u + 1 <= numberOfOpenListItems) {
        if (fCost[openList[u]] >= fCost[openList[2 * u]]) v = 2 * u;
        if (fCost[openList[v]] >= fCost[openList[2 * u + 1]]) v = 2 * u + 1;
      } else if (2 * u <= numberOfOpenListItems) {
        if (fCost[openList[u]] >= fCost[openList[2 * u]]) v = 2 * u;
      }
      if (u !== v) { swapOpen(u, v); continue; }
      break;
    }
    for (let b = py - 1; b <= py + 1; b++) {
      for (let a = px - 1; a <= px + 1; a++) {
        if (a < 1 || b < 1 || a > gridW || b > gridH) continue;
        if (whichList.get(key(a, b)) === 'closed') continue;
        if (!isNavTilePassable(grid, a, b, mask)) continue;
        // corner 判定照原版腳本逐字（含 NE/SW 檢查格寫法）
        let cornerPassable = true;
        if (a === px - 1) {
          if (b === py - 1) {
            if (isNavTilePassable(grid, px, py - 1, mask)
              && isNavTilePassable(grid, px - 1, py, mask)) cornerPassable = false;
          } else if (b === py + 1) {
            if (isNavTilePassable(grid, px + 1, py, mask)
              && isNavTilePassable(grid, px, py - 1, mask)) cornerPassable = false;
          }
        } else if (a === px + 1) {
          if (b === py - 1) {
            if (isNavTilePassable(grid, px - 1, py, mask)
              && isNavTilePassable(grid, px, py + 1, mask)) cornerPassable = false;
          } else if (b === py + 1) {
            if (isNavTilePassable(grid, px, py + 1, mask)
              && isNavTilePassable(grid, px + 1, py, mask)) cornerPassable = false;
          }
        }
        if (!cornerPassable) continue;
        const added = Math.abs(a - px) === 1 && Math.abs(b - py) === 1 ? 14 : 10;
        if (whichList.get(key(a, b)) !== 'open') {
          newOpenListItemID++;
          const m = numberOfOpenListItems + 1;
          openList[m] = newOpenListItemID;
          openX[newOpenListItemID] = a;
          openY[newOpenListItemID] = b;
          gCost.set(key(a, b), (gCost.get(key(px, py)) ?? 0) + added);
          hCost[openList[m]] = 10 * (Math.abs(a - dx) + Math.abs(b - dy));
          fCost[openList[m]] = (gCost.get(key(a, b)) ?? 0) + hCost[openList[m]];
          parent.set(key(a, b), [px, py]);
          bubbleUp(m, false); // 插入 <=
          numberOfOpenListItems++;
          whichList.set(key(a, b), 'open');
          continue;
        }
        const tempGCost = (gCost.get(key(px, py)) ?? 0) + added;
        if (tempGCost < (gCost.get(key(a, b)) ?? Infinity)) {
          parent.set(key(a, b), [px, py]);
          gCost.set(key(a, b), tempGCost);
          for (let i = 1; i <= numberOfOpenListItems; i++) {
            if (openX[openList[i]] === a && openY[openList[i]] === b) {
              fCost[openList[i]] = tempGCost + hCost[openList[i]];
              bubbleUp(i, true); // decrease-key <（嚴格）
              break;
            }
          }
        }
      }
    }
    if (whichList.get(key(dx, dy)) === 'open') { result = true; break; }
  }
  if (!result) {
    path.status = 'PATH_NOT_FOUND';
    return false;
  }
  // 回溯 coords（不含起點，含終點）
  const coords: [number, number][] = [];
  let cx = dx;
  let cy = dy;
  while (!(cx === sx && cy === sy)) {
    coords.unshift([cx, cy]);
    const p = parent.get(key(cx, cy));
    if (!p) break;
    [cx, cy] = p;
  }
  path.coords = coords;
  path.length = coords.length;
  path.status = 'PATH_FOUND';
  readPath(path, startX, startY, 1);
  return true;
}

/** readPath（1_86.ls）：pixelsPerFrame 內接近目前目標點就切下一點 */
export function readPath(
  path: NavPath,
  currentX: number,
  currentY: number,
  pixelsPerFrame: number,
): void {
  const cx = Math.floor(currentX);
  const cy = Math.floor(currentY);
  if (path.status === 'PATH_FOUND') {
    if (path.location < path.length) {
      if (path.location === 0
        || (Math.abs(cx - path.xLoc) < pixelsPerFrame
          && Math.abs(cy - path.yLoc) < pixelsPerFrame)) {
        path.location++;
      }
    }
    if (path.location <= path.length && path.location >= 1) {
      const [gx, gy] = path.coords[path.location - 1];
      path.xLoc = HALF_TILE * (gx - 1) + HALF_TILE / 2;
      path.yLoc = HALF_TILE * (gy - 1) + HALF_TILE / 2;
    }
    if (path.location === path.length
      && Math.abs(cx - path.xLoc) < pixelsPerFrame
      && Math.abs(cy - path.yLoc) < pixelsPerFrame) {
      path.status = 'FINISHED';
    }
  } else {
    path.xLoc = cx;
    path.yLoc = cy;
  }
}

/** getNextPos（1_86.ls）：readPath(15.0) 後回傳目前目標點 */
export function getNextPos(path: NavPath, x: number, y: number): [number, number] {
  readPath(path, x, y, 15.0);
  return [path.xLoc, path.yLoc];
}

/** isTileVisible（1_92.ls）：visibilityGrid SOLID/PHASE 不可見（1-based tile 座標） */
export function isTileVisible(level: LevelData, x: number, y: number): boolean {
  if (x < 1 || x > level.width || y < 1 || y > level.height) return false;
  const code = level.visible[x - 1][y - 1];
  return code !== TILE.PASSABLE_SOLID && code !== TILE.PASSABLE_PHASE;
}

/** isPosVisible（1_92.ls）：世界座標所在 tile 是否可見 */
export function isPosVisible(level: LevelData, x: number, y: number): boolean {
  // posToGrid（1_92.ls）：util.floor 後 Lingo 整數除法向零截斷，
  // x in [-49,-1] 仍 tile=1（非 Math.floor 除法的 0）
  return isTileVisible(level, Math.trunc(Math.floor(x) / 50) + 1,
    Math.trunc(Math.floor(y) / 50) + 1);
}

/**
 * lineOfSight（1_92.ls）：tile 網格 Bresenham，沿途 isTileVisible 全通才算看得到。
 * 原版 else 分支 y = y + ix（非 iy）照搬。
 */
export function lineOfSight(
  level: LevelData,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): boolean {
  const gx = (v: number) => Math.trunc(Math.floor(v) / 50) + 1; // posToGrid 截斷語意
  let x = gx(x1);
  let y = gx(y1);
  let dx = gx(x2) - x;
  let dy = gx(y2) - y;
  let ix: number;
  let iy: number;
  if (dx >= 0) ix = 1; else { ix = -1; dx = Math.abs(dx); }
  if (dy >= 0) iy = 1; else { iy = -1; dy = Math.abs(dy); }
  const dx2 = dx + dx;
  const dy2 = dy + dy;
  if (dx > dy) {
    let err = dy2 - dx;
    for (let i = 0; i <= dx - 1; i++) {
      if (err >= 0) {
        err -= dx2;
        y += iy;
      }
      err += dy2;
      x += ix;
      if (!isTileVisible(level, x, y)) return false;
    }
  } else {
    let err = dx2 - dy;
    for (let i = 0; i <= dy - 1; i++) {
      if (err >= 0) {
        err -= dy2;
        y += ix; // 原版腳本即 y = y + ix，照搬
      }
      err += dx2;
      x += ix;
      if (!isTileVisible(level, x, y)) return false;
    }
  }
  return true;
}
