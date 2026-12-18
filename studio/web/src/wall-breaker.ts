import type { Vec } from "./api";
import { wcell, wkey, type Doc, type DocBuilding } from "./edit";

const SIZE = 92;
const CELLS = SIZE * SIZE;
const tile = (x: number, y: number) => (x + 2) * SIZE + y + 2;
const cell = (index: number): Vec => [Math.floor(index / SIZE) - 2, index % SIZE - 2];
const position = (index: number): Vec => {
  const [x, y] = cell(index);
  return [(x + .5) / 2, (y + .5) / 2];
};
const wallKey = (index: number) => {
  const [x, y] = position(index);
  return wkey(Math.floor(x), Math.floor(y));
};

const steps = Array.from({ length: CELLS }, (_, from) => {
  const [x, y] = cell(from);
  const moves = [];
  for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) {
    if ((!dx && !dy) || x + dx < -2 || x + dx > 89 || y + dy < -2 || y + dy > 89) continue;
    moves.push({ to: tile(x + dx, y + dy), sideX: tile(x + dx, y), sideY: tile(x, y + dy), cost: dx && dy ? 14 : 10 });
  }
  return moves;
});

function walkableRoutes(board: Int16Array, origin: number, breach: boolean) {
  const distance = new Int32Array(CELLS).fill(-1);
  const previous = new Int16Array(CELLS).fill(-1);
  // Compare the direct route through connected walls with the ordinary walk.
  const blocked = (at: number) => breach ? board[at] > 0 : board[at] !== 0;
  const buckets: number[][] = Array.from({ length: 15 }, () => []);
  buckets[0].push(origin);
  distance[origin] = 0;
  let remaining = 1;
  for (let cost = 0; remaining; cost++) {
    const bucket = buckets[cost % buckets.length];
    while (bucket.length) {
      const from = bucket.pop()!;
      remaining--;
      if (distance[from] !== cost) continue;
      for (const { to, sideX, sideY, cost: stepCost } of steps[from]) {
        if (blocked(to) || blocked(sideX) || blocked(sideY)) continue;
        const nextCost = cost + stepCost;
        if (distance[to] >= 0 && distance[to] <= nextCost) continue;
        distance[to] = nextCost;
        previous[to] = from;
        buckets[nextCost % buckets.length].push(to);
        remaining++;
      }
    }
  }
  return { distance, previous };
}

function clearLine(board: Int16Array, from: Vec, to: Vec): boolean {
  let x = Math.floor(from[0] * 2), y = Math.floor(from[1] * 2);
  const endX = Math.floor(to[0] * 2), endY = Math.floor(to[1] * 2);
  const dx = 2 * (to[0] - from[0]), dy = 2 * (to[1] - from[1]);
  const sx = Math.sign(dx), sy = Math.sign(dy);
  const incX = dx ? 1 / Math.abs(dx) : Infinity;
  const incY = dy ? 1 / Math.abs(dy) : Infinity;
  let crossX = dx ? (x + (sx > 0 ? 1 : 0) - 2 * from[0]) / dx : Infinity;
  let crossY = dy ? (y + (sy > 0 ? 1 : 0) - 2 * from[1]) / dy : Infinity;
  while (x !== endX || y !== endY) {
    if (Math.abs(crossX - crossY) < 1e-9) {
      if (board[tile(x + sx, y)] || board[tile(x, y + sy)]) return false;
      x += sx; y += sy; crossX += incX; crossY += incY;
    } else if (crossX < crossY) {
      x += sx; crossX += incX;
    } else {
      y += sy; crossY += incY;
    }
    if (board[tile(x, y)]) return false;
  }
  return true;
}

const nonStructures = new Set(["giga_bomb", "hero_flag", "hero_banner", "guardian"]);
const outline = (b: DocBuilding) => {
  // The one-half-tile rim leaves space to walk between neighboring foundations.
  const rim = b.fp > 1 ? 1 : 0;
  return { left: 2 * b.x + rim, top: 2 * b.y + rim, size: 2 * (b.fp - rim) };
};

export function wallBreakerRoute(doc: Doc, start: Vec, buildings: DocBuilding[], targets: DocBuilding[], removedWalls: Set<string>) {
  const board = new Int16Array(CELLS);
  for (const key of Object.keys(doc.walls)) {
    if (removedWalls.has(key)) continue;
    const [x, y] = wcell(key);
    const neighbors = [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]].filter(([nx, ny]) => {
      const adjacent = wkey(nx, ny);
      return doc.walls[adjacent] !== undefined && !removedWalls.has(adjacent);
    });
    // A post or a wall end can block movement, but treating it as a breach
    // lets the route cut through the tip of a wall it could simply go around.
    const solid = neighbors.length >= 2 ? -1 : 1;
    for (let dx = 0; dx < 2; dx++) for (let dy = 0; dy < 2; dy++) board[tile(2 * x + dx, 2 * y + dy)] = solid;
  }
  for (const building of buildings) {
    if (nonStructures.has(building.family)) continue;
    const { left, top, size } = outline(building);
    for (let x = left; x < left + size; x++) for (let y = top; y < top + size; y++) board[tile(x, y)] = 1;
  }

  const clamp = (value: number) => Math.max(-2, Math.min(89, Math.floor(value * 2)));
  const origin = tile(clamp(start[0]), clamp(start[1]));
  if (board[origin] !== 0 || !board.includes(-1)) return null;
  const open = walkableRoutes(board, origin, false);
  const through = walkableRoutes(board, origin, true);
  // Rank buildings by distance to the hitbox, then check if a wall blocks
  // their approach. A nearby wall beside a farther building cannot steal the target.
  const ranked = targets.filter((b) => !nonStructures.has(b.family)).map((b) => {
    const { left, top, size } = outline(b);
    const dx = Math.max(left / 2 - start[0], 0, start[0] - (left + size) / 2);
    const dy = Math.max(top / 2 - start[1], 0, start[1] - (top + size) / 2);
    return { left, top, size, distance: Math.hypot(dx, dy) };
  }).sort((a, b) => a.distance - b.distance);

  for (const { left, top, size } of ranked) {
    const edges: number[] = [];
    for (let i = 0; i < size; i++) {
      edges.push(tile(left - 1, top + i), tile(left + size, top + i), tile(left + i, top - 1), tile(left + i, top + size));
    }
    let goal = -1, cost = Infinity, openCost = Infinity;
    for (const edge of edges) {
      if (open.distance[edge] >= 0) openCost = Math.min(openCost, open.distance[edge]);
      if (through.distance[edge] >= 0 && through.distance[edge] < cost) {
        cost = through.distance[edge];
        goal = edge;
      }
    }
    // Prefer an opening when breaching saves at most one tile of walking.
    if (goal < 0 || openCost <= cost + 20) continue;
    const route = [];
    for (let at = goal; at >= 0; at = through.previous[at]) route.push(at);
    route.reverse();
    const hit = route.findIndex((at) => board[at] < 0);
    if (hit < 1) continue;
    // A distant wall can shorten the walk to an otherwise open building.
    // For a reachable target, the first breach must be on its local approach.
    const remaining = cost - through.distance[route[hit]];
    if (Number.isFinite(openCost) && remaining > 6 * 20) continue;

    const key = wallKey(route[hit]);
    const points: Vec[] = [start];
    const path = route.slice(0, hit).map(position);
    if (start.some((coord) => coord < -1 || coord >= 45)) points.push(path[0]);
    let anchor = 0;
    while (anchor < path.length - 1) {
      let next = path.length - 1;
      while (next > anchor && !clearLine(board, points.at(-1)!, path[next])) next--;
      points.push(path[next]);
      anchor = next;
    }
    const center = wcell(key).map((coord) => coord + .5) as Vec;
    // End at contact range and highlight the wall tile separately.
    const end = points.at(-1)!;
    const previous = points.at(-2);
    if (previous) {
      const dx = previous[0] - center[0], dy = previous[1] - center[1];
      const range = Math.hypot(dx, dy);
      if (range > 1 && Math.hypot(end[0] - center[0], end[1] - center[1]) < 1) {
        const ux = end[0] - previous[0], uy = end[1] - previous[1];
        const along = ux * dx + uy * dy;
        const squared = ux * ux + uy * uy;
        const t = (-along - Math.sqrt(Math.max(0, along * along - squared * (range * range - 1)))) / squared;
        points[points.length - 1] = [previous[0] + t * ux, previous[1] + t * uy];
      }
    }
    return { key, points };
  }
  return null;
}
