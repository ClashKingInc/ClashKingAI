/**
 * Pure TypeScript geometric Suggested Approaches engine.
 *
 * Evaluates all 5 major opening families:
 *   1. Fireball (+ up to 2 Quakes + up to 5 Invisibility blocker covers)
 *   2. Giant Arrow (+ Quakes + Rocket Backpack line pierce)
 *   3. Zap / Quake (Lightning + Earthquake cluster destruction)
 *   4. RC Charge (exterior drop -> geometric defense-chain walk + Invisibility pockets + Rocket Spear reach)
 *   5. Flame Flinger (Mortar/Ground X-Bow safe exterior drops -> 11-tile heavy-defense reach + optional Rocket Loon snipes)
 */

import catalogData from "../../generated/studio-catalog.json";

type Vec = [number, number];

export interface Approach {
  kind: string;
  name: string;
  value: string;
  detail: string;
  status: string;
  score: number;
  side: string;
  why: string;
  requires: string[];
  lines: Vec[][];
  line_colors?: string[];
  rings: number[][];
  points: Vec[];
  targets: number[];
  markers: Array<{ xy: Vec; label: string; color?: string }>;
  hit_groups: Array<{ targets: number[]; color: string }>;
}

interface InternalOption extends Approach {
  _dead: Set<number>;
  _key: Set<number>;
  _tiebreak: number;
}

interface ScanBuildingInput {
  readonly family: string;
  readonly grid_top_left: readonly number[];
  readonly footprint_tiles?: number;
  readonly attributes?: Record<string, { readonly value?: unknown } | undefined>;
  readonly stats?: {
    readonly hp?: number;
    readonly dps?: number;
    readonly range?: number;
    readonly minimum?: number;
    readonly air?: boolean;
    readonly ground?: boolean;
  };
}

interface ScanWallInput {
  readonly grid_cell: readonly number[];
}

export interface SuggestScanInput {
  readonly town_hall?: number | null;
  readonly buildings: ReadonlyArray<ScanBuildingInput>;
  readonly walls?: ReadonlyArray<ScanWallInput>;
}

export interface SuggestArmyProfile {
  readonly troops?: Record<string, number>;
  readonly spells?: Record<string, number>;
  readonly cargo?: Record<string, number>;
  readonly heroes?: ReadonlyArray<
    | { readonly name: string; readonly pet?: string; readonly equipment?: readonly string[] }
    | readonly [string, string, readonly string[]]
  >;
  readonly sieges?: readonly string[];
}

const SECTORS = ["E", "SE", "S", "SW", "W", "NW", "N", "NE"] as const;
const COLORS = ["#ffcf94", "#89e5ff", "#c8a0ff", "#9ff0b4"] as const;

const NON_TARGET = new Set([
  "wall",
  "hidden_tesla",
  "hero_flag",
  "hero_banner",
  "guardian",
  "bomb",
  "spring_trap",
  "air_bomb",
  "giant_bomb",
  "seeking_air_mine",
  "skeleton_trap",
  "tornado_trap",
  "giga_bomb",
]);

const STORAGES = new Set([
  "gold_storage",
  "elixir_storage",
  "dark_elixir_storage",
  "town_hall",
  "clan_castle",
]);

const DEFENSE_FAMILIES = new Set([
  "air_defense",
  "air_sweeper",
  "archer_tower",
  "bomb_tower",
  "builder_s_hut",
  "cannon",
  "crafting_station",
  "eagle_artillery",
  "firecracker_tower",
  "firespitter",
  "inferno_tower",
  "monolith",
  "mortar",
  "multi_archer_tower",
  "multi_gear_tower",
  "revenge_tower",
  "ricochet_cannon",
  "scattershot",
  "spell_tower",
  "spiky_tower",
  "super_wizard_tower",
  "wizard_tower",
  "x_bow",
]);

const KEY_HEAVY_FAMILIES = new Set([
  "town_hall",
  "monolith",
  "revenge_tower",
  "eagle_artillery",
  "firespitter",
  "scattershot",
  "inferno_tower",
  "spell_tower",
  "clan_castle",
  "crafting_station",
  "firecracker_tower",
  "spiky_tower",
  "multi_archer_tower",
  "ricochet_cannon",
  "multi_gear_tower",
  "super_wizard_tower",
  "x_bow",
  "air_defense",
]);

const WEIGHTS: Record<string, number> = {
  town_hall: 12.0,
  monolith: 10.5,
  revenge_tower: 9.5,
  clan_castle: 9.5,
  eagle_artillery: 9.0,
  firespitter: 8.5,
  scattershot: 8.0,
  firecracker_tower: 8.0,
  spiky_tower: 7.5,
  crafting_station: 7.5,
  spell_tower: 7.5,
  inferno_tower: 7.0,
  multi_archer_tower: 6.5,
  ricochet_cannon: 6.5,
  multi_gear_tower: 6.5,
  super_wizard_tower: 6.0,
  guardian_shrine: 6.0,
  x_bow: 5.5,
  air_defense: 5.0,
  air_sweeper: 4.0,
  bomb_tower: 3.5,
  wizard_tower: 3.5,
  builder_s_hut: 3.0,
  mortar: 2.5,
  archer_tower: 2.2,
  cannon: 2.0,
};

const hitboxWidths = (catalogData.defenseCatalog as { hitboxWidths?: Record<string, number> })
  .hitboxWidths ?? {};

interface ParsedPiece {
  readonly index: number;
  readonly family: string;
  readonly label: string;
  readonly x: number;
  readonly y: number;
  readonly fp: number;
  readonly cx: number;
  readonly cy: number;
  readonly width: number;
  readonly hp: number;
  readonly dps: number;
  readonly range: number;
  readonly minRange: number;
  readonly air: boolean;
  readonly ground: boolean;
  readonly visible: boolean;
  readonly isDefense: boolean;
  readonly isStorage: boolean;
  readonly weight: number;
}

interface ScoutBoard {
  readonly pieces: ParsedPiece[];
  readonly drops: Vec[];
  readonly middle: Vec;
  readonly totalWeight: number;
}

function titleOf(family: string, attrs?: Record<string, { readonly value?: unknown } | undefined>): string {
  if (family === "crafting_station") {
    const cd = String(attrs?.crafted_defense?.value ?? "");
    if (cd === "hero_hunter" || cd === "headhunter_tower") return "Hero Hunter";
  }
  return family
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .replace(/\bX Bow\b/, "X-Bow")
    .replace(/\bB O B S\b/, "B.O.B's")
    .replace(/\bS \b/, "'s ");
}

function tileLabel(pt: Vec): string {
  return `(${Math.round(pt[0])}, ${Math.round(pt[1])})`;
}

function sideOf(pt: Vec, middle: Vec): string {
  const dx = pt[0] - middle[0];
  const dy = pt[1] - middle[1];
  const idx = ((Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) % 8) + 8) % 8;
  return SECTORS[idx]!;
}

function dist(a: Vec, b: Vec): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function distToSquare(pt: Vec, cx: number, cy: number, sideLen: number): number {
  const half = sideLen * 0.5;
  const dx = Math.max(Math.abs(pt[0] - cx) - half, 0);
  const dy = Math.max(Math.abs(pt[1] - cy) - half, 0);
  return Math.hypot(dx, dy);
}

/** Build exterior deployment tiles (just outside the 1-tile red exclusion buffer around buildings & walls). */
function computeExteriorDrops(scan: SuggestScanInput): Vec[] {
  const blocked = new Uint8Array(46 * 46); // -1..44 padded by +1
  const mark = (gx: number, gy: number) => {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const ix = gx + dx + 1;
        const iy = gy + dy + 1;
        if (ix >= 0 && ix < 46 && iy >= 0 && iy < 46) blocked[ix * 46 + iy] = 1;
      }
    }
  };
  for (const b of scan.buildings) {
    if (NON_TARGET.has(b.family)) continue;
    const fp = Math.max(1, Number(b.footprint_tiles ?? 3));
    const x0 = Number(b.grid_top_left[0] ?? 0);
    const y0 = Number(b.grid_top_left[1] ?? 0);
    for (let x = x0; x < x0 + fp; x++) {
      for (let y = y0; y < y0 + fp; y++) mark(x, y);
    }
  }
  for (const w of scan.walls ?? []) {
    const x = Number(w.grid_cell[0] ?? -1);
    const y = Number(w.grid_cell[1] ?? -1);
    if (x >= 0 && x < 44 && y >= 0 && y < 44) mark(x, y);
  }

  // BFS from the outer border (0..45) to find exterior deployable tiles adjacent to the blocked boundary.
  const outside = new Uint8Array(46 * 46);
  const queue: number[] = [];
  for (let i = 0; i < 46; i++) {
    for (const [x, y] of [
      [i, 0],
      [i, 45],
      [0, i],
      [45, i],
    ] as const) {
      const idx = x * 46 + y;
      if (!blocked[idx] && !outside[idx]) {
        outside[idx] = 1;
        queue.push(idx);
      }
    }
  }
  let head = 0;
  while (head < queue.length) {
    const idx = queue[head++]!;
    const x = Math.floor(idx / 46);
    const y = idx % 46;
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || nx >= 46 || ny < 0 || ny >= 46) continue;
      const nIdx = nx * 46 + ny;
      if (!blocked[nIdx] && !outside[nIdx]) {
        outside[nIdx] = 1;
        queue.push(nIdx);
      }
    }
  }

  // Keep exterior tiles that touch the blocked border (optimal closest drop ring), subsampled gently if huge.
  const boundary: Vec[] = [];
  for (let x = 0; x < 46; x++) {
    for (let y = 0; y < 46; y++) {
      if (!outside[x * 46 + y]) continue;
      let touches = false;
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx >= 0 && nx < 46 && ny >= 0 && ny < 46 && blocked[nx * 46 + ny]) {
          touches = true;
          break;
        }
      }
      if (touches) boundary.push([x - 0.5, y - 0.5]);
    }
  }
  if (boundary.length >= 8) return boundary;
  // Fallback perimeter ring if a tiny demo base has few buildings
  const fallback: Vec[] = [];
  for (let i = 0; i <= 44; i += 2) {
    fallback.push([i, -0.5], [i, 44.5], [-0.5, i], [44.5, i]);
  }
  return fallback;
}

function buildScout(scan: SuggestScanInput): ScoutBoard {
  const pieces: ParsedPiece[] = scan.buildings.map((b, index) => {
    const fp = Math.max(1, Number(b.footprint_tiles ?? 3));
    const x = Number(b.grid_top_left[0] ?? 0);
    const y = Number(b.grid_top_left[1] ?? 0);
    const visible = !NON_TARGET.has(b.family);
    const weight = visible ? (WEIGHTS[b.family] ?? 0.35) : 0;
    const hp = Math.max(1, Number(b.stats?.hp ?? (b.family === "town_hall" ? 10400 : 3500)));
    const width = Number(hitboxWidths[b.family] ?? Math.max(1, fp - 0.5));
    const level = Number(
      b.attributes?.level?.value ?? (b.family === "town_hall" ? scan.town_hall : 0) ?? 0,
    );
    // TH18 and TH19 Town Halls have no weapon and are not defenses; only TH17 is always
    // active from the start of battle (TH12-16 activate only after taking damage).
    // Guardian Shrine is a defender post, and Builder's Huts become defenses at level 2+.
    const isDefense =
      b.family === "town_hall"
        ? level === 17
        : b.family === "builder_s_hut" || b.family === "builder_hut" || b.family === "builders_hut"
          ? level >= 2
          : DEFENSE_FAMILIES.has(b.family);
    return {
      index,
      family: b.family,
      label: titleOf(b.family, b.attributes),
      x,
      y,
      fp,
      cx: x + fp * 0.5,
      cy: y + fp * 0.5,
      width,
      hp,
      dps: Number(b.stats?.dps ?? 0),
      range: Number(b.stats?.range ?? 0),
      minRange: Number(b.stats?.minimum ?? 0),
      air: Boolean(b.stats?.air),
      ground: Boolean(b.stats?.ground),
      visible,
      isDefense,
      isStorage: STORAGES.has(b.family),
      weight,
    };
  });

  const visiblePieces = pieces.filter((p) => p.visible);
  const middle: Vec = visiblePieces.length
    ? [
        visiblePieces.reduce((s, p) => s + p.cx, 0) / visiblePieces.length,
        visiblePieces.reduce((s, p) => s + p.cy, 0) / visiblePieces.length,
      ]
    : [22, 22];

  const totalWeight = Math.max(
    1e-6,
    pieces.reduce((s, p) => s + p.weight, 0),
  );

  return {
    pieces,
    drops: computeExteriorDrops(scan),
    middle,
    totalWeight,
  };
}

function summarizeTargets(scout: ScoutBoard, targetIndices: number[], lead: string, side: string): string {
  const counts = new Map<string, number>();
  const worth = new Map<string, number>();
  for (const idx of targetIndices) {
    const p = scout.pieces[idx];
    if (!p || !p.visible) continue;
    counts.set(p.label, (counts.get(p.label) ?? 0) + 1);
    worth.set(p.label, Math.max(worth.get(p.label) ?? 0, p.weight));
  }
  const ordered = [...counts.keys()].sort(
    (a, b) => (worth.get(b)! * counts.get(b)!) - (worth.get(a)! * counts.get(a)!) || a.localeCompare(b),
  );
  const parts = ordered.slice(0, 3).map((k) => (counts.get(k)! > 1 ? `${counts.get(k)} ${k}s` : k));
  const extra = ordered.slice(3).reduce((s, k) => s + counts.get(k)!, 0);
  if (extra > 0) parts.push(`${extra} more`);
  const list =
    parts.length === 0
      ? ""
      : parts.length === 1
        ? parts[0]!
        : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  const text = list ? `${lead} from the ${side}: ${list}.` : `${lead} from the ${side}.`;
  return text.slice(0, 96);
}

function makeOption(
  scout: ScoutBoard,
  kind: string,
  name: string,
  deadIndices: number[],
  entry: Vec,
  lead: string,
  requires: string[],
  fields: {
    value: string;
    detail: string;
    status: string;
    lines: Vec[][];
    rings: number[][];
    points: Vec[];
    markers: Array<{ xy: Vec; label: string; color?: string }>;
    hit_groups?: Array<{ targets: number[]; color: string }>;
    tiebreak?: number;
  },
): InternalOption {
  const dead = [...new Set(deadIndices)].filter((i) => (scout.pieces[i]?.weight ?? 0) > 0).sort((a, b) => a - b);
  const deadSet = new Set(dead);
  const keySet = new Set(dead.filter((i) => KEY_HEAVY_FAMILIES.has(scout.pieces[i]!.family)));
  const score = Math.round((dead.reduce((s, i) => s + scout.pieces[i]!.weight, 0) / scout.totalWeight) * 10000) / 10000;
  const side = sideOf(entry, scout.middle);
  return {
    kind,
    name,
    value: fields.value,
    detail: fields.detail,
    status: fields.status,
    score,
    side,
    why: summarizeTargets(scout, dead, lead, side),
    requires: [...new Set(requires.filter(Boolean))],
    lines: fields.lines,
    rings: fields.rings,
    points: fields.points,
    targets: dead,
    markers: fields.markers,
    hit_groups: fields.hit_groups ?? [],
    _dead: deadSet,
    _key: keySet,
    _tiebreak: fields.tiebreak ?? 0,
  };
}

function jaccard(a: Set<number>, b: Set<number>): number {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / Math.max(1, a.size + b.size - inter);
}

function isSubset(a: Set<number>, b: Set<number>): boolean {
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function isDuplicate(opt: InternalOption, accepted: InternalOption, crossKind = false): boolean {
  if (jaccard(opt._dead, accepted._dead) >= 0.5) return true;
  if (crossKind) return false;
  if (opt.side === accepted.side) {
    if (opt._key.size > 0 && isSubset(opt._key, accepted._key)) return true;
    if (opt._key.size > 0 && accepted._key.size > 0 && jaccard(opt._key, accepted._key) >= 0.5) return true;
    if (jaccard(opt._dead, accepted._dead) >= 0.4) return true;
  }
  return false;
}

function selectDistinct(options: InternalOption[], cap = 3): InternalOption[] {
  const ranked = options
    .filter((o) => o._dead.size > 0)
    .sort((a, b) => b.score - a.score || b._key.size - a._key.size || a._tiebreak - b._tiebreak);
  const best = ranked[0]?.score ?? 0;
  const chosen: InternalOption[] = [];
  for (const opt of ranked) {
    if (chosen.length >= cap || opt.score < 0.4 * best) break;
    if (chosen.some((other) => isDuplicate(opt, other))) continue;
    chosen.push(opt);
  }
  return chosen;
}

/** Find up to `maxInvis` Invisibility Spell centers that hide every blocker without hiding `target`. */
function coverBlockers(blockers: Vec[], target: Vec, invisR: number, maxInvis: number): Vec[] | null {
  if (blockers.length === 0) return [];
  if (maxInvis <= 0) return null;
  const safeR = invisR + 0.35;
  const candidates: Vec[] = [];

  for (const p of blockers) {
    const vx = p[0] - target[0];
    const vy = p[1] - target[1];
    const d = Math.hypot(vx, vy);
    if (d > safeR) {
      candidates.push(p);
    } else if (d > 1e-4) {
      const pushed: Vec = [target[0] + (vx / d) * safeR, target[1] + (vy / d) * safeR];
      if (dist(pushed, p) <= invisR - 0.15) candidates.push(pushed);
    }
  }
  for (let i = 0; i < blockers.length; i++) {
    for (let j = i + 1; j < blockers.length; j++) {
      if (dist(blockers[i]!, blockers[j]!) <= 2 * invisR - 0.3) {
        const mid: Vec = [(blockers[i]![0] + blockers[j]![0]) * 0.5, (blockers[i]![1] + blockers[j]![1]) * 0.5];
        const d = dist(mid, target);
        if (d > safeR) candidates.push(mid);
      }
    }
  }

  const remaining = new Set(blockers.map((_, i) => i));
  const casts: Vec[] = [];
  while (remaining.size > 0) {
    if (casts.length >= maxInvis) return null;
    let bestCand: Vec | null = null;
    let bestHit: number[] = [];
    for (const c of candidates) {
      if (dist(c, target) <= invisR + 0.1) continue;
      const hits: number[] = [];
      for (const idx of remaining) {
        if (dist(c, blockers[idx]!) <= invisR) hits.push(idx);
      }
      if (hits.length > bestHit.length) {
        bestHit = hits;
        bestCand = c;
      }
    }
    if (!bestCand || bestHit.length === 0) return null;
    casts.push(bestCand);
    for (const idx of bestHit) remaining.delete(idx);
  }
  return casts;
}

function quakePct(casts: number): number {
  let pct = 0;
  for (let q = 1; q <= casts; q++) pct += 0.29 / (2 * q - 1);
  return pct;
}

// ---------- 1. Fireball (+ Quakes + Invisibility) ----------
function fireballOptions(scout: ScoutBoard, maxInvis = 5, maxQuakes = 2): InternalOption[] {
  const fbRadius = 6.0;
  const fbDamage = 4100;
  const invisR = 4.0;
  const quakeR = 4.7;
  const defenses = scout.pieces.filter((p) => p.visible && p.isDefense && p.family !== "town_hall");
  if (!defenses.length) return [];

  const options: InternalOption[] = [];
  for (const target of defenses) {
    const impact: Vec = [target.cx, target.cy];
    const fbHits = scout.pieces.filter(
      (p) => p.visible && distToSquare(impact, p.cx, p.cy, p.fp) <= fbRadius,
    );
    const eqHits = new Set(
      scout.pieces
        .filter((p) => p.visible && !p.isStorage && distToSquare(impact, p.cx, p.cy, p.width) <= quakeR)
        .map((p) => p.index),
    );

    let bestQ = 0;
    let bestDead: number[] = [];
    let bestAdjVal = -1;
    for (let q = 0; q <= maxQuakes; q++) {
      const qPct = quakePct(q);
      const deadQ: number[] = [];
      for (const p of fbHits) {
        const frac = fbDamage / p.hp + (eqHits.has(p.index) ? qPct : 0);
        if (frac >= 0.999) deadQ.push(p.index);
      }
      const valQ = deadQ.reduce((s, i) => s + scout.pieces[i]!.weight, 0) / scout.totalWeight;
      if (valQ - 0.015 * q > bestAdjVal) {
        bestAdjVal = valQ - 0.015 * q;
        bestQ = q;
        bestDead = deadQ;
      }
    }
    if (!bestDead.length) continue;

    // Pick exterior Warden drop needing minimum Invisibility casts
    const dropScores = scout.drops.map((d) => {
      const td = distToSquare(d, target.cx, target.cy, target.width);
      let blockers = 0;
      for (const other of defenses) {
        if (other.index !== target.index && distToSquare(d, other.cx, other.cy, other.width) < td - 1e-4) {
          blockers++;
        }
      }
      return { drop: d, td, blockers };
    });
    dropScores.sort((a, b) => a.blockers * 1000 + a.td - (b.blockers * 1000 + b.td));

    let bestDrop: Vec | null = null;
    let bestCasts: Vec[] | null = null;
    let bestBlockerCount = 0;
    for (const cand of dropScores.slice(0, 8)) {
      if (bestCasts && bestCasts.length === 0) break;
      if (cand.blockers > maxInvis * 3 + 1) continue;
      const blockerPts = defenses
        .filter((other) => other.index !== target.index && distToSquare(cand.drop, other.cx, other.cy, other.width) < cand.td - 1e-4)
        .map((o) => [o.cx, o.cy] as Vec);
      const casts = coverBlockers(blockerPts, impact, invisR, maxInvis);
      if (!casts) continue;
      if (!bestCasts || casts.length < bestCasts.length) {
        bestCasts = casts;
        bestDrop = cand.drop;
        bestBlockerCount = cand.blockers;
        if (casts.length === 0) break;
      }
    }
    if (!bestDrop || !bestCasts) continue;

    const deadSet = new Set(bestDead);
    const survivors = fbHits.filter((p) => !deadSet.has(p.index)).map((p) => p.index);
    const deadShare = bestDead.reduce((s, i) => s + scout.pieces[i]!.weight, 0) / scout.totalWeight;
    const nInvis = bestCasts.length;
    const parts = ["Fireball"];
    if (bestQ) parts.push(`+ ${bestQ} Quake${bestQ > 1 ? "s" : ""}`);
    if (nInvis) parts.push(`· ${nInvis} Invis`);
    const rings: number[][] = [[impact[0], impact[1], fbRadius]];
    if (bestQ) rings.push([impact[0], impact[1], quakeR]);
    for (const c of bestCasts) rings.push([c[0], c[1], invisR]);
    const markers = [
      { xy: bestDrop, label: "Warden", color: COLORS[0] },
      { xy: impact, label: bestQ ? `Fireball + ${bestQ}Q` : "Fireball", color: COLORS[1] },
      ...bestCasts.map((c, idx) => ({ xy: c, label: `Invis ${idx + 1}`, color: COLORS[2] })),
    ];

    options.push(
      makeOption(
        scout,
        "fireball",
        parts.join(" "),
        bestDead,
        bestDrop,
        parts.join(" "),
        ["Grand Warden", "Fireball", ...(nInvis ? ["Invisibility Spell"] : []), ...(bestQ ? ["Earthquake Spell"] : [])],
        {
          value: `${bestDead.length} destroyed · ${(deadShare * 100).toFixed(1)}% of base value`,
          detail:
            `6-tile Fireball on ${target.label} from ${tileLabel(bestDrop)}. ` +
            (nInvis ? `Hide ${bestBlockerCount} nearer defense${bestBlockerCount !== 1 ? "s" : ""} with ${nInvis} Invisibility. ` : "Direct cast (0 Invis). ") +
            (bestQ ? `Follow with ${bestQ} Earthquake${bestQ > 1 ? "s" : ""} to finish heavy defenses.` : ""),
          status: deadShare >= 0.22 ? "High value" : "Geometric estimate",
          lines: [[bestDrop, impact]],
          rings,
          points: [bestDrop, impact],
          markers,
          hit_groups: survivors.length ? [{ targets: survivors, color: "#fca29c" }] : [],
          tiebreak: nInvis * 0.5 + bestQ * 0.5,
        },
      ),
    );
  }
  return options;
}

// ---------- 2. Giant Arrow (+ Quakes + Rocket Backpack) ----------
function arrowOptions(scout: ScoutBoard, quakes = 2, backpack = true): InternalOption[] {
  const arrowDmg = 1500;
  const lineHalfWidth = 1.05;
  const anchors = scout.pieces
    .filter((p) => p.visible && (p.family === "air_defense" || p.family === "air_sweeper" || KEY_HEAVY_FAMILIES.has(p.family)))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 18);
  if (anchors.length < 2) return [];

  const options: InternalOption[] = [];
  const qPct = quakePct(Math.min(4, Math.max(0, quakes)));

  // Evaluate exterior-to-exterior rays aligned through high-value anchor pairs
  for (let i = 0; i < anchors.length; i++) {
    for (let j = i + 1; j < anchors.length; j++) {
      const a = anchors[i]!;
      const b = anchors[j]!;
      const dx = b.cx - a.cx;
      const dy = b.cy - a.cy;
      const len = Math.hypot(dx, dy);
      if (len < 2.5) continue;
      const ux = dx / len;
      const uy = dy / len;

      // Project onto perimeter entry/exit
      const entry: Vec = [
        Math.max(-0.5, Math.min(44.5, a.cx - ux * 28)),
        Math.max(-0.5, Math.min(44.5, a.cy - uy * 28)),
      ];
      const exit: Vec = [
        Math.max(-0.5, Math.min(44.5, a.cx + ux * 45)),
        Math.max(-0.5, Math.min(44.5, a.cy + uy * 45)),
      ];

      // Closest real exterior drop near entry
      let bestDrop = entry;
      let bestD = Infinity;
      for (const d of scout.drops) {
        const dd = dist(d, entry);
        if (dd < bestD) {
          bestD = dd;
          bestDrop = d;
        }
      }

      const dead: number[] = [];
      const chipped: number[] = [];
      const arrowHits: ParsedPiece[] = [];
      for (const p of scout.pieces) {
        if (!p.visible) continue;
        // Perpendicular distance from building center to ray (bestDrop -> exit)
        const px = p.cx - bestDrop[0];
        const py = p.cy - bestDrop[1];
        const proj = px * ux + py * uy;
        if (proj < 0) continue;
        const perp = Math.abs(px * uy - py * ux);
        if (perp <= lineHalfWidth + p.width * 0.42) {
          arrowHits.push(p);
          const mult = p.family === "air_defense" ? 2.0 : 1.0;
          const totalFrac = (arrowDmg * mult) / p.hp + (!p.isStorage && quakes > 0 ? qPct : 0);
          if (totalFrac >= 0.999) dead.push(p.index);
          else chipped.push(p.index);
        }
      }
      if (dead.length < 2) continue;

      const deadShare = dead.reduce((s, idx) => s + scout.pieces[idx]!.weight, 0) / scout.totalWeight;
      const label =
        "Giant Arrow" +
        (quakes > 0 ? ` + ${quakes} Quake${quakes > 1 ? "s" : ""}` : "") +
        (backpack ? " + Backpack" : "");
      options.push(
        makeOption(
          scout,
          "arrow_combo",
          label,
          dead,
          bestDrop,
          "Giant Arrow line",
          ["Archer Queen", "Giant Arrow", ...(quakes > 0 ? ["Earthquake Spell"] : []), ...(backpack ? ["Rocket Backpack"] : [])],
          {
            value: `${dead.length} down · ${arrowHits.length} pierced · ${(deadShare * 100).toFixed(1)}% value`,
            detail: `Align Queen at ${tileLabel(bestDrop)} through ${a.label} and ${b.label}. Air Defenses take 2× Giant Arrow damage.`,
            status: "Geometric line pierce",
            lines: [[bestDrop, exit]],
            rings: quakes > 0 ? [[b.cx, b.cy, 4.7]] : [],
            points: [bestDrop, [b.cx, b.cy]],
            markers: [
              { xy: bestDrop, label: "Queen", color: COLORS[0] },
              { xy: [a.cx, a.cy], label: a.label, color: COLORS[1] },
            ],
            hit_groups: chipped.length ? [{ targets: chipped, color: "#89e5ff" }] : [],
          },
        ),
      );
    }
  }
  return options;
}

// ---------- 3. Zap / Quake ----------
function zapOptions(scout: ScoutBoard, lightning = 6, quakes = 1): InternalOption[] {
  const zapR = 2.0;
  const zapDmg = 660;
  const quakeR = 4.7;
  const targets = scout.pieces.filter((p) => p.visible && p.isDefense && !p.isStorage);
  if (!targets.length) return [];

  const qCasts = Math.min(2, Math.max(0, quakes));
  const qPct = quakePct(qCasts);
  const options: InternalOption[] = [];

  // Candidate centers: individual key defenses + midpoints of nearby defense pairs
  const centers: Array<{ pt: Vec; anchor: string }> = [];
  for (const p of targets) {
    if (p.weight >= 4.0) centers.push({ pt: [p.cx, p.cy], anchor: p.label });
  }
  for (let i = 0; i < targets.length; i++) {
    for (let j = i + 1; j < targets.length; j++) {
      const a = targets[i]!;
      const b = targets[j]!;
      if (dist([a.cx, a.cy], [b.cx, b.cy]) <= zapR * 2 + 1.8) {
        centers.push({
          pt: [(a.cx + b.cx) * 0.5, (a.cy + b.cy) * 0.5],
          anchor: `${a.label} + ${b.label}`,
        });
      }
    }
  }

  for (const { pt, anchor } of centers) {
    const hit = targets.filter((p) => distToSquare(pt, p.cx, p.cy, p.width) <= zapR);
    if (hit.length < 2) continue;

    // Pick minimum lightning count (<= lightning) that destroys >= 2 targets
    let chosenZaps = 0;
    let dead: number[] = [];
    for (let z = 2; z <= Math.min(8, lightning); z++) {
      const killed = hit
        .filter((p) => (z * zapDmg) / p.hp + qPct >= 0.999)
        .map((p) => p.index);
      if (killed.length >= 2 && killed.length > dead.length) {
        dead = killed;
        chosenZaps = z;
      }
    }
    if (dead.length < 2) continue;

    const deadShare = dead.reduce((s, idx) => s + scout.pieces[idx]!.weight, 0) / scout.totalWeight;
    const title = qCasts > 0 ? `${chosenZaps} Zap + ${qCasts} Quake` : `${chosenZaps} Lightning Zap`;
    options.push(
      makeOption(
        scout,
        "zap",
        title,
        dead,
        pt,
        title,
        ["Lightning Spell", ...(qCasts > 0 ? ["Earthquake Spell"] : [])],
        {
          value: `${dead.length} destroyed · ${(deadShare * 100).toFixed(1)}% base value`,
          detail: `Drop ${chosenZaps} Lightning${qCasts ? ` + ${qCasts} Quake` : ""} at ${tileLabel(pt)} between ${anchor}.`,
          status: "Spell math",
          lines: [],
          rings: qCasts > 0 ? [[pt[0], pt[1], zapR], [pt[0], pt[1], quakeR]] : [[pt[0], pt[1], zapR]],
          points: [pt],
          markers: [{ xy: pt, label: title, color: COLORS[1] }],
          tiebreak: chosenZaps + qCasts,
        },
      ),
    );
  }
  return options;
}

// ---------- 4. RC Charge (Geometric Defense-Chain Walk + Spirit Fox Invis Pockets) ----------
function rcChargeOptions(scout: ScoutBoard, invisSpells = 6): InternalOption[] {
  const defenses = scout.pieces.filter((p) => p.visible && p.isDefense);
  if (defenses.length < 3) return [];

  const invisR = 4.0;
  const bootsAuraR = 3.5;
  const spearReach = 8.5;
  const maxHops = Math.max(3, Math.min(6, Math.round(invisSpells * 0.85)));

  // Sample up to 28 evenly spaced perimeter drops around the base
  const step = Math.max(1, Math.floor(scout.drops.length / 28));
  const sampleDrops = scout.drops.filter((_, i) => i % step === 0);
  const options: InternalOption[] = [];

  for (const drop of sampleDrops) {
    const visited = new Set<number>();
    const path: Vec[] = [drop];
    const invisCenters: Vec[] = [];
    const collateral = new Set<number>();
    let cur: Vec = drop;
    let totalStepsDist = 0;

    for (let hop = 0; hop < maxHops; hop++) {
      let next: ParsedPiece | null = null;
      let bestScore = Infinity;
      for (const d of defenses) {
        if (visited.has(d.index)) continue;
        const dd = dist(cur, [d.cx, d.cy]);
        if (dd > 10.5) continue;
        // RC targets nearest defense; mild bias avoids walking straight across empty dead space
        if (dd < bestScore) {
          bestScore = dd;
          next = d;
        }
      }
      if (!next) break;
      totalStepsDist += bestScore;
      if (totalStepsDist > 24) break;
      visited.add(next.index);
      // Stand at attack range (~2.5 tiles short of center, or center if very close)
      const dx = next.cx - cur[0];
      const dy = next.cy - cur[1];
      const dLen = Math.hypot(dx, dy) || 1;
      const stopPt: Vec =
        dLen > 2.5 ? [next.cx - (dx / dLen) * 2.2, next.cy - (dy / dLen) * 2.2] : [next.cx, next.cy];
      path.push(stopPt);
      cur = stopPt;

      // Place an Invis ring if we moved far enough from the last pocket
      if (
        invisCenters.length < invisSpells &&
        (invisCenters.length === 0 || dist(invisCenters.at(-1)!, stopPt) >= 2.8)
      ) {
        invisCenters.push(stopPt);
      }

      // Electro Boots aura chips nearby non-defense trash around each stop
      for (const other of scout.pieces) {
        if (other.visible && !other.isDefense && dist(stopPt, [other.cx, other.cy]) <= bootsAuraR) {
          collateral.add(other.index);
        }
      }
    }

    // Final Rocket Spear volley can reach 1-2 extra defenses from the final stop
    const spearBonus: number[] = [];
    for (const d of defenses) {
      if (visited.has(d.index)) continue;
      if (dist(cur, [d.cx, d.cy]) <= spearReach) {
        spearBonus.push(d.index);
      }
    }
    spearBonus
      .sort((a, b) => scout.pieces[b]!.weight - scout.pieces[a]!.weight)
      .slice(0, 2)
      .forEach((idx) => visited.add(idx));

    if (visited.size < 3) continue;
    const dead = [...visited];
    const deadShare = dead.reduce((s, idx) => s + scout.pieces[idx]!.weight, 0) / scout.totalWeight;
    const title = `RC charge · ${invisCenters.length} Invis`;
    options.push(
      makeOption(
        scout,
        "rc_charge",
        title,
        dead,
        drop,
        "RC charge",
        ["Royal Champion", "Spirit Fox", "Electro Boots", "Rocket Spear", "Invisibility Spell"],
        {
          value: `${dead.length} defenses chained · ${(deadShare * 100).toFixed(1)}% base value`,
          detail: `Drop RC at ${tileLabel(drop)} and chain ${dead.length} defenses with ${invisCenters.length} Invisibility pockets, Electro Boots aura, and Rocket Spear finish.`,
          status: "Geometric chain estimate",
          lines: [path],
          rings: invisCenters.map((c) => [c[0], c[1], invisR]),
          points: [drop],
          markers: [
            { xy: drop, label: "Royal Champion", color: COLORS[0] },
            ...invisCenters.slice(0, 5).map((c, idx) => ({
              xy: c,
              label: `Invis ${idx + 1}`,
              color: COLORS[2],
            })),
          ],
          hit_groups: collateral.size ? [{ targets: [...collateral], color: COLORS[2] }] : [],
          tiebreak: invisCenters.length * 0.4,
        },
      ),
    );
  }
  return options;
}

// ---------- 5. Flame Flinger (Geometric Safe-Zone & 11-Tile Reach) ----------
function flingerOptions(scout: ScoutBoard): InternalOption[] {
  const flingerRange = 11.0;
  const counters = scout.pieces.filter(
    (p) =>
      p.visible &&
      (p.family === "mortar" || (p.family === "x_bow" && p.ground && !p.air)),
  );
  const targets = scout.pieces.filter((p) => p.visible && p.isDefense);
  if (!targets.length) return [];

  const step = Math.max(1, Math.floor(scout.drops.length / 36));
  const sampleDrops = scout.drops.filter((_, i) => i % step === 0);
  const options: InternalOption[] = [];

  for (const drop of sampleDrops) {
    // Check which Mortars / Ground X-Bows cover this exterior drop
    const threats = counters.filter((c) => {
      const dd = dist(drop, [c.cx, c.cy]);
      const r = c.range || (c.family === "mortar" ? 11 : 14);
      const minR = c.minRange || (c.family === "mortar" ? 4 : 0);
      return dd <= r + 0.25 && dd >= minR;
    });
    if (threats.length > 1) continue; // Skip drops covered by 2+ long-range counters

    const reachable = targets
      .filter((t) => distToSquare(drop, t.cx, t.cy, t.width) <= flingerRange)
      .sort((a, b) => b.weight - a.weight);
    const heavyCount = reachable.filter((t) => KEY_HEAVY_FAMILIES.has(t.family)).length;
    if (reachable.length < 2 || heavyCount < 1) continue;

    const dead = reachable.slice(0, 6).map((t) => t.index);
    const deadShare = dead.reduce((s, idx) => s + scout.pieces[idx]!.weight, 0) / scout.totalWeight;
    const needsLoon = threats.length === 1;
    const threat = threats[0];
    const title = needsLoon ? "Flame Flinger + Rocket Loon" : "Safe Flame Flinger";
    const markers = [
      { xy: drop, label: "Flame Flinger", color: COLORS[0] },
      ...(threat ? [{ xy: [threat.cx, threat.cy] as Vec, label: `Snipe ${threat.label}`, color: COLORS[1] }] : []),
    ];
    options.push(
      makeOption(
        scout,
        "flinger",
        title,
        dead,
        drop,
        needsLoon ? "Flinger + snipe" : "Flame Flinger",
        ["Flame Flinger", ...(needsLoon ? ["Rocket Balloon"] : [])],
        {
          value: `${dead.length} defenses in 11t reach · ${(deadShare * 100).toFixed(1)}% base value`,
          detail: needsLoon && threat
            ? `Snipe outer ${threat.label} with Rocket Loons, then drop Flame Flinger at ${tileLabel(drop)} to clear ${dead.length} defenses out of counter range.`
            : `Drop Flame Flinger at ${tileLabel(drop)} outside Mortar and Ground X-Bow cover to clear ${dead.length} defenses safely.`,
          status: needsLoon ? "1 counter snipe" : "Out of counter range",
          lines: reachable.slice(0, 3).map((t) => [drop, [t.cx, t.cy] as Vec]),
          rings: [[drop[0], drop[1], flingerRange]],
          points: [drop],
          markers,
          tiebreak: needsLoon ? 1.0 : 0.0,
        },
      ),
    );
  }
  return options;
}

function planKindsForArmy(army?: SuggestArmyProfile | null) {
  if (!army) {
    return {
      fireball: { maxInvis: 5, maxQuakes: 2 },
      arrow: { quakes: 2, backpack: true },
      rc: { invis: 6 },
      flinger: true,
      zap: { lightning: 6, quakes: 1 },
    };
  }
  const spells = army.spells ?? {};
  const heroEquip = new Map<string, Set<string>>();
  for (const h of army.heroes ?? []) {
    if (Array.isArray(h)) {
      heroEquip.set(h[0], new Set(h[2] ?? []));
    } else if (h && typeof h === "object" && "name" in h) {
      heroEquip.set(h.name, new Set(h.equipment ?? []));
    }
  }
  const invisCount = spells["Invisibility Spell"] ?? 0;
  const quakeCount = spells["Earthquake Spell"] ?? 0;
  const zapCount = spells["Lightning Spell"] ?? 0;
  const hasFireball = heroEquip.get("Grand Warden")?.has("Fireball") ?? false;
  const hasArrow = heroEquip.get("Archer Queen")?.has("Giant Arrow") ?? false;
  const hasBackpack = heroEquip.get("Dragon Duke")?.has("Rocket Backpack") ?? false;
  const hasRc = heroEquip.has("Royal Champion");
  const hasFlinger = (army.sieges ?? []).includes("Flame Flinger");

  const chosen = {
    fireball: hasFireball ? { maxInvis: Math.min(5, invisCount), maxQuakes: Math.min(2, quakeCount) } : null,
    arrow: hasArrow ? { quakes: Math.min(4, quakeCount), backpack: hasBackpack } : null,
    rc: hasRc && invisCount > 0 ? { invis: Math.min(10, invisCount) } : null,
    flinger: hasFlinger,
    zap: zapCount >= 2 ? { lightning: zapCount, quakes: Math.min(2, quakeCount) } : null,
  };
  // If an imported army didn't match any specific opener equipment, show general approaches instead of empty list.
  if (!chosen.fireball && !chosen.arrow && !chosen.rc && !chosen.flinger && !chosen.zap) {
    return planKindsForArmy(null);
  }
  return chosen;
}

export function computeSuggestedApproaches(
  scan: SuggestScanInput,
  army?: SuggestArmyProfile | null,
  limit = 6,
): Approach[] {
  const scout = buildScout(scan);
  if (scout.pieces.filter((p) => p.visible).length < 2) return [];

  const kinds = planKindsForArmy(army);
  const perKind: InternalOption[][] = [];
  if (kinds.fireball) {
    perKind.push(selectDistinct(fireballOptions(scout, kinds.fireball.maxInvis, kinds.fireball.maxQuakes), 3));
  }
  if (kinds.arrow) {
    perKind.push(selectDistinct(arrowOptions(scout, kinds.arrow.quakes, kinds.arrow.backpack), 3));
  }
  if (kinds.rc) {
    perKind.push(selectDistinct(rcChargeOptions(scout, kinds.rc.invis), 3));
  }
  if (kinds.flinger) {
    perKind.push(selectDistinct(flingerOptions(scout), 3));
  }
  if (kinds.zap) {
    perKind.push(selectDistinct(zapOptions(scout, kinds.zap.lightning, kinds.zap.quakes), 3));
  }

  // Round-robin pick best per approach kind first so users see varied openers.
  const chosen: InternalOption[] = [];
  for (let round = 0; round < 3; round++) {
    const candidates = perKind
      .map((list) => list[round])
      .filter((o): o is InternalOption => Boolean(o))
      .sort((a, b) => b.score - a.score);
    for (const opt of candidates) {
      if (chosen.length >= limit) break;
      if (chosen.some((other) => isDuplicate(opt, other, true))) continue;
      chosen.push(opt);
    }
  }
  chosen.sort((a, b) => b.score - a.score);

  return chosen.slice(0, limit).map(({ _dead: _d, _key: _k, _tiebreak: _t, ...pub }) => pub);
}
