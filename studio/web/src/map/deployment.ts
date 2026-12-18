import type { Vec } from "../api";
import { isTrapFamily } from "../assets";
import { occupancy, type Doc } from "../edit";

export type DeploymentEdge = [number, number, number, number];

const SIZE = 44;
// Clash of Clans allows deploying troops/heroes on the 3-tile grass border outside the 44×44 buildable area.
const BORDER = 3;
const edgeCache = new WeakMap<Doc, DeploymentEdge[]>();
const maskCache = new WeakMap<Doc, Uint8Array>();

export function deploymentBlockedMask(doc: Doc): Uint8Array {
  const cached = maskCache.get(doc);
  if (cached) return cached;

  const hidden = new Set(doc.buildings.filter((b) => b.family === "hidden_tesla" || b.family === "guardian" || isTrapFamily(b.family)).map((b) => b.uid));
  const occupied = occupancy(doc, hidden);
  const blocked = new Uint8Array(SIZE * SIZE);
  // Match the practice engine: walls and revealed footprints reserve their
  // full tile plus a one-tile border, even after planned damage removes them.
  for (let x = 0; x < SIZE; x++) for (let y = 0; y < SIZE; y++) {
    if (!occupied[x * SIZE + y]) continue;
    const startY = Math.max(0, y - 1), endY = Math.min(SIZE, y + 2);
    for (let nx = Math.max(0, x - 1); nx <= Math.min(SIZE - 1, x + 1); nx++) {
      blocked.fill(1, nx * SIZE + startY, nx * SIZE + endY);
    }
  }
  maskCache.set(doc, blocked);
  return blocked;
}

export function isDeployableTile(doc: Doc, tx: number, ty: number): boolean {
  if (tx < -BORDER || tx >= SIZE + BORDER || ty < -BORDER || ty >= SIZE + BORDER) return false;
  if (tx < 0 || tx >= SIZE || ty < 0 || ty >= SIZE) return true;
  return deploymentBlockedMask(doc)[tx * SIZE + ty] === 0;
}

export function snapToTileCenter(pt: Vec): Vec {
  return [Math.floor(pt[0]) + 0.5, Math.floor(pt[1]) + 0.5];
}

export function deploymentEdges(doc: Doc): DeploymentEdge[] {
  const cached = edgeCache.get(doc);
  if (cached) return cached;

  const blocked = deploymentBlockedMask(doc);
  const edges: DeploymentEdge[] = [];
  for (let x = 0; x < SIZE; x++) for (let y = 0; y < SIZE; y++) {
    const tile = x * SIZE + y;
    if (!blocked[tile]) continue;
    if (x === 0 || !blocked[tile - SIZE]) edges.push([x, y, x, y + 1]);
    if (y === 0 || !blocked[tile - 1]) edges.push([x, y, x + 1, y]);
    if (x === SIZE - 1 || !blocked[tile + SIZE]) edges.push([x + 1, y, x + 1, y + 1]);
    if (y === SIZE - 1 || !blocked[tile + 1]) edges.push([x, y + 1, x + 1, y + 1]);
  }
  edgeCache.set(doc, edges);
  return edges;
}
