// Layout document and pure editing operations. The document is the single
// source of truth for what the map shows; the server scan is only the starting
// point. Every op returns a new document so undo/redo is a snapshot stack.
import { spellTowerModes, superchargeLevels } from "virtual:studio-defense-catalog";
import type { Scan, ScanBuilding, BuildingStats, Defender, InventoryItem, Vec } from "./api";

export interface DocBuilding {
  uid: string;
  /** Index into the original scan's buildings (sprite kit index). null = added in the editor. */
  src: number | null;
  spriteEdited?: boolean;
  family: string;
  level: number;
  x: number;
  y: number;
  fp: number;
  attributes: Record<string, { value: unknown; candidate?: unknown; score?: number } | undefined>;
  stats?: BuildingStats;
  defender?: Defender;
  supercharged?: boolean;
  superchargeLevel?: number;
  score?: number;
}
export interface Doc {
  buildings: DocBuilding[];
  /** "x,y" → wall level */
  walls: Record<string, number>;
}
export interface Selection { b: string[]; w: string[] }
export const EMPTY_SEL: Selection = { b: [], w: [] };

export const wkey = (x: number, y: number) => x + "," + y;
export const wcell = (k: string): Vec => k.split(",").map(Number) as Vec;
let uidCounter = 0;
export const newUid = (p = "b") => p + Date.now().toString(36) + (uidCounter++).toString(36);

export function levelOf(b: ScanBuilding, townHall?: number | null): number {
  const attr = b.attributes?.level;
  const v = attr?.value;
  if (typeof v === "number" && v > 0) return v;
  if (v !== undefined && v !== null && Number(v) > 0) return Number(v);

  // Blacksmith encodes its appearance in `visual_tier` (1..5 -> levels 2..10) instead of `level`.
  if (b.family === "blacksmith") {
    const tier = Number(b.attributes?.visual_tier?.value ?? b.attributes?.visual_tier?.candidate);
    if (Number.isFinite(tier) && tier > 0) return Math.min(10, tier * 2);
  }

  // At TH18+, a low-confidence Spell Factory level can indicate level 10.
  if (b.family === "spell_factory" && (townHall ?? 0) >= 18 && (attr?.score ?? 0) < 0.35) {
    return 10;
  }

  const cand = attr?.candidate;
  if (typeof cand === "number" && cand > 0) return cand;
  if (cand !== undefined && cand !== null && Number(cand) > 0) return Number(cand);
  return 1;
}

export const availableSpellTowerModes = (level: number) =>
  spellTowerModes.filter((row) => row.level <= level).map((row) => row.mode);

function resolveScanWalls(scan: Scan): Record<string, number> {
  const counts = new Map<number, number>();
  const occupied = new Set<string>();
  let totalValid = 0;
  for (const w of scan.walls) {
    occupied.add(wkey(w.grid_cell[0], w.grid_cell[1]));
    if (typeof w.level === "number" && w.level > 0) {
      counts.set(w.level, (counts.get(w.level) ?? 0) + 1);
      totalValid++;
    }
  }
  let dominant = Math.min(19, scan.town_hall || 18);
  let dominantCount = 0;
  for (const [lv, c] of counts) {
    if (c > dominantCount) {
      dominant = lv;
      dominantCount = c;
    }
  }
  const mostlyUniform = totalValid >= 20 && dominantCount / totalValid >= 0.85;

  const out: Record<string, number> = {};
  for (const w of scan.walls) {
    const [x, y] = w.grid_cell;
    let lv = typeof w.level === "number" && w.level > 0 ? w.level : dominant;
    // Isolated single walls (`deg === 0`) have less context in the int8 wall-level head and
    // can occasionally misread a max-level stone pillar as Lv2-3 at low confidence; snap only
    // large low-confidence single-tile outliers on nearly uniform bases so mixed 18/19 walls stay intact.
    if (mostlyUniform && lv !== dominant && Math.abs(lv - dominant) >= 5 && (w.level_score ?? 1) < 0.65) {
      const deg =
        (occupied.has(wkey(x + 1, y)) ? 1 : 0) +
        (occupied.has(wkey(x - 1, y)) ? 1 : 0) +
        (occupied.has(wkey(x, y + 1)) ? 1 : 0) +
        (occupied.has(wkey(x, y - 1)) ? 1 : 0);
      if (deg === 0) lv = dominant;
    }
    out[wkey(x, y)] = lv;
  }
  return out;
}

export function docFromScan(scan: Scan): Doc {
  return {
    buildings: scan.buildings.map((b, i) => ({
      uid: "s" + i, src: i, family: b.family, level: levelOf(b, scan.town_hall),
      x: b.grid_top_left[0], y: b.grid_top_left[1], fp: b.footprint_tiles || 3,
      attributes: b.attributes || {}, stats: b.stats, defender: b.defender,
      superchargeLevel: b.supercharge_level,
      supercharged: b.supercharge_level === undefined
        ? (typeof b.supercharged === "object" ? !!b.supercharged?.value : !!b.supercharged)
        : b.supercharge_level > 0,
      score: b.score ?? b.confidence,
    })),
    walls: resolveScanWalls(scan),
  };
}

/** Convert back to the server's raw layout shape (for re-analysis and saving). */
export function docToRaw(doc: Doc) {
  return {
    buildings: doc.buildings.map((b) => ({
      family: b.family, grid_top_left: [b.x, b.y], footprint_tiles: b.fp,
      attributes: { ...b.attributes, level: { value: b.level } }, supercharged: b.supercharged || false,
      ...(b.superchargeLevel !== undefined ? { supercharge_level: b.superchargeLevel } : {}),
      ...(b.src !== null ? { studio_source: b.src } : {}),
    })),
    walls: Object.entries(doc.walls).map(([k, level]) => ({ grid_cell: wcell(k), level })),
  };
}

export const center = (b: DocBuilding): Vec => [b.x + b.fp / 2, b.y + b.fp / 2];

/** Occupancy grid: 0 = empty, -1 = wall, otherwise building array index + 1. */
export function occupancy(doc: Doc, skip?: Set<string>): Int32Array {
  const grid = new Int32Array(44 * 44);
  doc.buildings.forEach((b, i) => {
    if (skip?.has(b.uid)) return;
    for (let x = b.x; x < b.x + b.fp; x++) for (let y = b.y; y < b.y + b.fp; y++)
      if (x >= 0 && y >= 0 && x < 44 && y < 44) grid[x * 44 + y] = i + 1;
  });
  for (const k of Object.keys(doc.walls)) {
    if (skip?.has("w" + k)) continue;
    const [x, y] = wcell(k);
    if (!grid[x * 44 + y]) grid[x * 44 + y] = -1;
  }
  return grid;
}

export function itemAt(doc: Doc, x: number, y: number): { kind: "b"; b: DocBuilding } | { kind: "w"; key: string } | null {
  const tx = Math.floor(x), ty = Math.floor(y);
  // Later buildings win so a freshly added building is pickable over stale data.
  for (let i = doc.buildings.length - 1; i >= 0; i--) {
    const b = doc.buildings[i];
    if (tx >= b.x && tx < b.x + b.fp && ty >= b.y && ty < b.y + b.fp) return { kind: "b", b };
  }
  const k = wkey(tx, ty);
  if (doc.walls[k] !== undefined) return { kind: "w", key: k };
  return null;
}

export function selectAllOfFamily(doc: Doc, family: string): Selection {
  return { b: doc.buildings.filter((b) => b.family === family).map((b) => b.uid), w: [] };
}

/** Straight wall run through a cell, along whichever axis is longer. */
export function wallRun(doc: Doc, key: string): string[] {
  const [x, y] = wcell(key);
  const walk = (dx: number, dy: number) => {
    const out: string[] = [];
    for (let i = 1; i < 44; i++) { const k = wkey(x + dx * i, y + dy * i); if (doc.walls[k] === undefined) break; out.push(k); }
    return out;
  };
  const h = [...walk(-1, 0).reverse(), key, ...walk(1, 0)];
  const v = [...walk(0, -1).reverse(), key, ...walk(0, 1)];
  return h.length >= v.length ? h : v;
}

/** Every wall 4-connected to the cell (a whole compartment ring or wall group). */
export function wallGroup(doc: Doc, key: string): string[] {
  const seen = new Set([key]), queue = [key];
  while (queue.length) {
    const [x, y] = wcell(queue.pop()!);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const k = wkey(x + dx, y + dy);
      if (doc.walls[k] !== undefined && !seen.has(k)) { seen.add(k); queue.push(k); }
    }
  }
  return [...seen];
}

export interface MoveCheck { ok: boolean; bad: Set<string> }

/** Validate a selection translated by (dx, dy): bounds and overlap with everything not selected. */
export function checkMove(doc: Doc, sel: Selection, dx: number, dy: number): MoveCheck {
  const skip = new Set([...sel.b, ...sel.w.map((k) => "w" + k)]);
  const grid = occupancy(doc, skip);
  const bad = new Set<string>();
  const taken = new Set<number>();
  for (const b of doc.buildings) {
    if (!skip.has(b.uid)) continue;
    const nx = b.x + dx, ny = b.y + dy;
    let ok = nx >= 0 && ny >= 0 && nx + b.fp <= 44 && ny + b.fp <= 44;
    for (let x = nx; ok && x < nx + b.fp; x++) for (let y = ny; y < ny + b.fp; y++) {
      const i = x * 44 + y;
      if (grid[i] || taken.has(i)) { ok = false; break; }
      taken.add(i);
    }
    if (!ok) bad.add(b.uid);
  }
  for (const k of sel.w) {
    const [x, y] = wcell(k), nx = x + dx, ny = y + dy, i = nx * 44 + ny;
    if (nx < 0 || ny < 0 || nx >= 44 || ny >= 44 || grid[i] || taken.has(i)) bad.add("w" + k);
    else taken.add(i);
  }
  return { ok: bad.size === 0, bad };
}

export interface BuildingSwap { target: string; dx: number; dy: number }

export function checkDrop(doc: Doc, sel: Selection, dx: number, dy: number): MoveCheck & { swap?: BuildingSwap } {
  const move = checkMove(doc, sel, dx, dy);
  if (move.ok || sel.b.length !== 1 || sel.w.length) return move;
  const source = doc.buildings.find((b) => b.uid === sel.b[0]);
  if (!source) return move;
  const hit = itemAt(doc, source.x + source.fp / 2 + dx, source.y + source.fp / 2 + dy);
  if (hit?.kind !== "b" || hit.b.uid === source.uid || hit.b.fp !== source.fp) return move;
  const target = hit.b;
  // A swap reuses both footprints. Reject sites that already collide with a third piece or wall.
  const sites = checkMove(doc, { b: [source.uid, target.uid], w: [] }, 0, 0);
  return sites.ok ? { ...sites, swap: { target: target.uid, dx: target.x - source.x, dy: target.y - source.y } } : move;
}

export function moveSelection(doc: Doc, sel: Selection, dx: number, dy: number, swap?: BuildingSwap): { doc: Doc; sel: Selection } {
  if (swap) {
    const buildings = doc.buildings.map((b) => {
      if (b.uid === sel.b[0]) return { ...b, x: b.x + swap.dx, y: b.y + swap.dy };
      if (b.uid === swap.target) return { ...b, x: b.x - swap.dx, y: b.y - swap.dy };
      return b;
    });
    return { doc: { ...doc, buildings }, sel };
  }
  const ids = new Set(sel.b);
  const walls: Record<string, number> = {};
  const moved = new Set(sel.w);
  for (const [k, lv] of Object.entries(doc.walls)) if (!moved.has(k)) walls[k] = lv;
  const newW: string[] = [];
  for (const k of sel.w) { const [x, y] = wcell(k); const nk = wkey(x + dx, y + dy); walls[nk] = doc.walls[k]; newW.push(nk); }
  return {
    doc: { buildings: doc.buildings.map((b) => (ids.has(b.uid) ? { ...b, x: b.x + dx, y: b.y + dy } : b)), walls },
    sel: { b: sel.b, w: newW },
  };
}

/** Rotate the selection 90° clockwise (in grid space) around its bounding-box center, snapped to tiles. */
export function rotateSelection(doc: Doc, sel: Selection): { doc: Doc; sel: Selection } | null {
  const ids = new Set(sel.b);
  const boxes: [number, number, number][] = [
    ...doc.buildings.filter((b) => ids.has(b.uid)).map((b) => [b.x, b.y, b.fp] as [number, number, number]),
    ...sel.w.map((k) => [...wcell(k), 1] as [number, number, number]),
  ];
  if (!boxes.length) return null;
  const minX = Math.min(...boxes.map((b) => b[0])), minY = Math.min(...boxes.map((b) => b[1]));
  const maxX = Math.max(...boxes.map((b) => b[0] + b[2])), maxY = Math.max(...boxes.map((b) => b[1] + b[2]));
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  // (x, y) → (cx - (y - cy), cy + (x - cx)) for points; top-left of a box of size f maps from its far corner.
  const rot = (x: number, y: number, f: number): Vec => [Math.round(cx - (y + f - cy)), Math.round(cy + (x - cx))];
  const walls: Record<string, number> = {};
  const movedW = new Set(sel.w);
  for (const [k, lv] of Object.entries(doc.walls)) if (!movedW.has(k)) walls[k] = lv;
  const newW: string[] = [];
  for (const k of sel.w) { const [x, y] = wcell(k); const [nx, ny] = rot(x, y, 1); const nk = wkey(nx, ny); walls[nk] = doc.walls[k]; newW.push(nk); }
  const buildings = doc.buildings.map((b) => {
    if (!ids.has(b.uid)) return b;
    const [nx, ny] = rot(b.x, b.y, b.fp);
    const heading = b.attributes?.heading_bin?.value;
    const directional = b.family === "air_sweeper" || b.family === "firespitter";
    const attributes = directional || typeof heading === "number" ? { ...b.attributes, heading_bin: { value: (Number(heading || 0) + 2) % 8 } } : b.attributes;
    return { ...b, x: nx, y: ny, attributes, spriteEdited: b.spriteEdited || attributes !== b.attributes,
      stats: b.stats && attributes !== b.attributes ? { ...b.stats, heading: Number(attributes.heading_bin?.value) * Math.PI / 4 } : b.stats };
  });
  const next = { buildings, walls };
  const check = checkMove(next, { b: sel.b, w: newW }, 0, 0);
  return check.ok ? { doc: next, sel: { b: sel.b, w: newW } } : null;
}

export function deleteSelection(doc: Doc, sel: Selection): Doc {
  const ids = new Set(sel.b), ws = new Set(sel.w);
  const walls: Record<string, number> = {};
  for (const [k, lv] of Object.entries(doc.walls)) if (!ws.has(k)) walls[k] = lv;
  return { buildings: doc.buildings.filter((b) => b.family === "town_hall" || !ids.has(b.uid)), walls };
}

export type LevelChange = number | "lower" | "raise" | "max";

/** Each piece in a mixed selection follows the level list for its own family. */
export function selectionLevelEdit(doc: Doc, sel: Selection, inventory: InventoryItem[]) {
  const levelsByFamily = new Map(inventory.map((item) => [item.family, item.levels]));
  const ids = new Set(sel.b);
  const pieces = doc.buildings.filter((b) => ids.has(b.uid)).map((b) => ({
    id: b.uid, kind: "building" as const, family: b.family, level: b.level,
  }));
  const walls = sel.w.filter((key) => doc.walls[key] !== undefined).map((key) => ({
    id: key, kind: "wall" as const, family: "wall", level: doc.walls[key],
  }));
  const selected = [...pieces, ...walls];
  const family = selected[0]?.family;
  const levels = family && selected.every((piece) => piece.family === family) ? levelsByFamily.get(family) : undefined;
  const current = selected[0]?.level;
  const target = (piece: (typeof selected)[number], change: LevelChange) => {
    const allowed = levelsByFamily.get(piece.family);
    if (!allowed?.length || piece.family === "town_hall") return undefined;
    if (change === "lower") return [...allowed].reverse().find((n) => n < piece.level);
    if (change === "raise") return allowed.find((n) => n > piece.level);
    const level = change === "max" ? allowed.at(-1)! : change;
    return level !== piece.level && allowed.includes(level) ? level : undefined;
  };
  return {
    levels: levels || [],
    current: selected.every((piece) => piece.level === current) ? current : undefined,
    canChange: (change: LevelChange) => selected.some((piece) => target(piece, change) !== undefined),
    apply(change: LevelChange): Doc {
      const buildingLevels = new Map<string, number>();
      let nextWalls = doc.walls;
      for (const piece of selected) {
        const level = target(piece, change);
        if (level === undefined) continue;
        if (piece.kind === "building") buildingLevels.set(piece.id, level);
        else {
          if (nextWalls === doc.walls) nextWalls = { ...doc.walls };
          nextWalls[piece.id] = level;
        }
      }
      if (!buildingLevels.size && nextWalls === doc.walls) return doc;
      const buildings = buildingLevels.size ? doc.buildings.map((b) => {
        const level = buildingLevels.get(b.uid);
        if (level === undefined) return b;
        const max = superchargeLevels[b.family + "/" + level]?.max ?? 0;
        const superchargeLevel = b.superchargeLevel === undefined ? undefined : Math.min(b.superchargeLevel, max);
        const attributes: DocBuilding["attributes"] = { ...b.attributes, level: { value: level } };
        if (b.family === "spell_tower" && !availableSpellTowerModes(level).includes(String(attributes.mode?.value))) {
          attributes.mode = { value: "rage" };
        }
        return { ...b, level, attributes, spriteEdited: true,
          superchargeLevel, supercharged: !!b.supercharged && max > 0 };
      }) : doc.buildings;
      return { buildings, walls: nextWalls };
    },
  };
}

export function paintWalls(doc: Doc, cells: Vec[], level: number): Doc {
  const grid = occupancy(doc);
  const walls = { ...doc.walls };
  let changed = false;
  for (const [x, y] of cells) {
    if (x < 0 || y < 0 || x >= 44 || y >= 44) continue;
    if (grid[x * 44 + y] > 0) continue; // never paint over a building
    const k = wkey(x, y);
    if (walls[k] !== level) { walls[k] = level; changed = true; }
  }
  return changed ? { ...doc, walls } : doc;
}

export function eraseAt(doc: Doc, cells: Vec[], buildingsToo: boolean): Doc {
  const walls = { ...doc.walls };
  let changed = false;
  const kill = new Set<string>();
  for (const [x, y] of cells) {
    const k = wkey(x, y);
    if (walls[k] !== undefined) { delete walls[k]; changed = true; continue; }
    if (buildingsToo) { const hit = itemAt(doc, x + 0.5, y + 0.5); if (hit?.kind === "b" && hit.b.family !== "town_hall") kill.add(hit.b.uid); }
  }
  if (!changed && !kill.size) return doc;
  return { buildings: kill.size ? doc.buildings.filter((b) => !kill.has(b.uid)) : doc.buildings, walls };
}

/** Grid cells on the line between two tiles (inclusive), 4-connected so painted walls join up. */
export function lineCells(a: Vec, b: Vec): Vec[] {
  const out: Vec[] = [];
  let [x, y] = a;
  const [x1, y1] = b;
  out.push([x, y]);
  while (x !== x1 || y !== y1) {
    const dx = x1 - x, dy = y1 - y;
    if (Math.abs(dx) >= Math.abs(dy)) x += Math.sign(dx); else y += Math.sign(dy);
    out.push([x, y]);
  }
  return out;
}

const placementGrids = new WeakMap<Doc, Int32Array>();

function freeFootprint(doc: Doc, fp: number, x: number, y: number): boolean {
  if (x < 0 || y < 0 || x + fp > 44 || y + fp > 44) return false;
  let grid = placementGrids.get(doc);
  if (!grid) { grid = occupancy(doc); placementGrids.set(doc, grid); }
  for (let i = x; i < x + fp; i++) for (let j = y; j < y + fp; j++) if (grid[i * 44 + j]) return false;
  return true;
}

export function buildingPlacement(doc: Doc, fp: number, at: Vec) {
  const x = Math.round(at[0] - fp / 2), y = Math.round(at[1] - fp / 2);
  return { x, y, valid: freeFootprint(doc, fp, x, y) };
}

function insertBuilding(doc: Doc, family: string, level: number, fp: number, x: number, y: number, extra?: Partial<DocBuilding>) {
  const uid = newUid();
  return { doc: { ...doc, buildings: [...doc.buildings, { uid, src: null, family, level, x, y, fp, attributes: { level: { value: level } }, ...extra }] }, uid };
}

const DEFAULT_HERO_ORDER = [
  "barbarian_king",
  "archer_queen",
  "grand_warden",
  "royal_champion",
  "minion_prince",
  "dragon_duke",
] as const;

export function isHeroPost(b: Pick<DocBuilding, "family">): boolean {
  return b.family === "hero_flag" || b.family === "hero_banner";
}

export function isGuardianHost(b: Pick<DocBuilding, "family" | "level">): boolean {
  return b.family === "guardian_shrine" || (b.family === "town_hall" && b.level === 18);
}

export function addBuilding(doc: Doc, family: string, level: number, fp: number, at: Vec) {
  const { x, y, valid } = buildingPlacement(doc, fp, at);
  if (!valid) return null;
  const attributes: DocBuilding["attributes"] = { level: { value: level } };
  if (family === "hero_flag" || family === "hero_banner") {
    const used = new Set(doc.buildings.filter(isHeroPost).map((b) => String(b.attributes.hero?.value || "")));
    const nextHero = DEFAULT_HERO_ORDER.find((h) => !used.has(h)) ?? DEFAULT_HERO_ORDER[0];
    attributes.hero = { value: nextHero };
  } else if (family === "guardian_shrine" || (family === "town_hall" && level === 18)) {
    attributes.guardian = { value: "longshot" };
  }
  return insertBuilding(doc, family, level, fp, x, y, { attributes });
}

function duplicateBuilding(doc: Doc, b: DocBuilding) {
  // Duplication has no pointer target. Find the nearest free footprint to the right.
  for (let r = 0; r < 44; r++) {
    for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      const x = b.x + b.fp + dx, y = b.y + dy;
      if (freeFootprint(doc, b.fp, x, y)) {
        return insertBuilding(doc, b.family, b.level, b.fp, x, y, {
          attributes: b.attributes, stats: b.stats, defender: b.defender, src: b.src,
        });
      }
    }
  }
  return null;
}

export function duplicateSelection(doc: Doc, sel: Selection): { doc: Doc; sel: Selection } | null {
  let next = doc;
  const added: string[] = [];
  for (const b of doc.buildings.filter((b) => sel.b.includes(b.uid))) {
    const r = duplicateBuilding(next, b);
    if (r) { next = r.doc; added.push(r.uid); }
  }
  return added.length ? { doc: next, sel: { b: added, w: [] } } : null;
}

function inventoryUse(doc: Doc, inventory: InventoryItem[]) {
  const used = new Map<string, number>([["wall", Object.keys(doc.walls).length]]);
  for (const b of doc.buildings) used.set(b.family, (used.get(b.family) || 0) + 1);
  for (const row of inventory) {
    for (const [family, count] of row.merges || []) {
      used.set(family, (used.get(family) || 0) + count * (used.get(row.family) || 0));
    }
  }
  return used;
}

export function buildingSlots(doc: Doc, inventory: InventoryItem[]) {
  const used = inventoryUse(doc, inventory);
  const limits = new Map(inventory.map((row) => [row.family, row.max_count]));
  const remaining = (family: string) => (limits.get(family) ?? 0) - (used.get(family) ?? 0);
  const slots = new Map<string, number>();
  for (const row of inventory) {
    if (row.family === "wall") continue;
    let count = remaining(row.family);
    for (const [parent, cost] of row.merges || []) {
      if (cost > 0 && limits.has(parent)) count = Math.min(count, Math.floor(remaining(parent) / cost));
    }
    slots.set(row.family, Math.max(0, count));
  }
  return slots;
}

// A scan can contain mistakes. Allow edits that repair a bad count, while
// preventing duplicates and count increases past the TH inventory.
export function layoutProblem(before: Doc, after: Doc, inventory: InventoryItem[], townHall?: number | null): string | null {
  const prev = inventoryUse(before, inventory), next = inventoryUse(after, inventory);
  const halls = next.get("town_hall") || 0;
  if (halls > 1 && halls >= (prev.get("town_hall") || 0)) return "A base can only have one Town Hall.";
  if (!halls && prev.get("town_hall")) return "Keep the Town Hall on the base.";
  const byFamily = new Map(inventory.map((i) => [i.family, i]));
  const wallLevels = byFamily.get("wall")?.levels;
  if (wallLevels?.length && Object.entries(after.walls).some(([key, level]) => before.walls[key] !== level && !wallLevels.includes(level))) {
    return "That wall level is unavailable at this Town Hall.";
  }
  for (const row of inventory) {
    const count = next.get(row.family) || 0;
    if (count > row.max_count && count > (prev.get(row.family) || 0)) return `${row.name} limit reached.`;
  }
  const old = new Map(before.buildings.map((b) => [b.uid, b]));
  for (const b of after.buildings) {
    if (old.get(b.uid)?.level === b.level && old.get(b.uid)?.family === b.family) continue;
    const spec = byFamily.get(b.family);
    if ((b.family === "town_hall" && townHall && b.level !== townHall)
      || (spec?.levels?.length ? !spec.levels.includes(b.level) : spec && b.level > spec.max_level)) return "That level is unavailable at this Town Hall.";
  }
  return null;
}
