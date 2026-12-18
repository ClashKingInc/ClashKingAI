import wallArtwork, { outwardLevels, spellFactory10Art, spellTowerArt, spriteIndexUrl } from "virtual:studio-map-art";
import { buildingIcon, isTrapFamily } from "../assets";
import type { Doc, DocBuilding } from "../edit";
import { loadImage, type Scan, type Vec } from "../api";
import { S } from "../store";

export const spellFactorySprite = (family: string, level: number) =>
  family === "spell_factory" && level === 10 ? spellFactory10Art : null;

export function buildingArtwork(family: string, level: number, mode?: unknown) {
  const factory = spellFactorySprite(family, level);
  if (factory) return factory.url;
  if (family === "spell_tower") {
    const sprite = spellTowerArt[`${level}/${String(mode)}`] ?? spellTowerArt[`${level}/rage`];
    if (sprite) return sprite;
  }
  return buildingIcon(family, level);
}

export type SuperchargeLayer = {
  sheet: HTMLImageElement; anchor: Vec; size: Vec; count: number; columns: number;
};
export type SuperchargeArt = { ground: SuperchargeLayer; sparkles: SuperchargeLayer };

export async function loadSuperchargeArt(): Promise<SuperchargeArt> {
  const groundUrl = assetUrl("sprites/fx/supercharge-ground-sheet.webp");
  const sparklesUrl = assetUrl("sprites/fx/supercharge-sparkles-sheet.webp");
  if (!groundUrl || !sparklesUrl) {
    throw new Error("Missing studioAssetsBase for supercharge sheets");
  }
  const [ground, sparkles] = await Promise.all([
    loadImage(groundUrl),
    loadImage(sparklesUrl),
  ]);
  return {
    ground: { sheet: ground, anchor: [94, 62], size: [187, 134], count: 60, columns: 8 },
    sparkles: { sheet: sparkles, anchor: [120, 116], size: [240, 191], count: 56, columns: 8 },
  };
}

export interface LoadedKit {
  turn: number;
  scene: { size: Vec; origin: Vec; step: Vec };
  background: HTMLImageElement | null;
}

export function rotateCell(x: number, y: number, turn: number): Vec {
  let u = x, v = y;
  for (let i = 0; i < turn; i++) [u, v] = [43 - v, u];
  return [u, v];
}

interface WallComposites<T> { junctions: boolean; variants: Record<string, T[]> }

export function wallSprite<T>(set: Record<string, T>, comp: WallComposites<T> | undefined,
  walls: Record<string, number>, x: number, y: number, turn: number): T | undefined {
  const suffix = wallSuffix(walls, x, y, turn);
  const base = set[suffix];
  if (!comp) return base;
  const [u, v] = rotateCell(x, y, turn);
  const inv = (a: number, b: number): boolean => { let p = a, q = b; for (let i = 0; i < turn; i++) [p, q] = [q, 43 - p]; return walls[p + "," + q] !== undefined; };
  const n = [inv(u - 1, v), inv(u + 1, v), inv(u, v - 1), inv(u, v + 1)];
  const deg = n.filter(Boolean).length;
  const bend = deg === 2 && (n[0] || n[1]) && (n[2] || n[3]);
  if (deg === 1 || bend || (comp.junctions && deg >= 3)) {
    const list = comp.variants[suffix];
    if (list?.length) return list[(((u - v) % list.length) + list.length) % list.length];
  }
  return base;
}

export type WallArt = { img: HTMLImageElement; anchor: Vec };
export type WallLevelArt = { base: Record<string, WallArt>; composites: WallComposites<WallArt> };
export async function loadWallLevel(level: number): Promise<WallLevelArt> {
  const urls = new Map<string, Promise<HTMLImageElement>>();
  const load = async ({ url, anchor }: { url: string; anchor: Vec }): Promise<WallArt> => {
    if (!urls.has(url)) urls.set(url, loadImage(url));
    return { img: await urls.get(url)!, anchor };
  };
  const parts = await Promise.all(wallArtwork.filter((entry) => entry.level === level).map(async (entry) => {
    const [base, variants] = await Promise.all([load(entry.base), Promise.all(entry.variants.map(load))]);
    return { suffix: entry.suffix, base, variants };
  }));
  return {
    base: Object.fromEntries(parts.map(({ suffix, base }) => [suffix, base])),
    composites: { junctions: level === 20, variants: Object.fromEntries(parts.map(({ suffix, variants }) => [suffix, variants])) },
  };
}

export function wallSuffix(walls: Record<string, number>, x: number, y: number, turn: number): string {
  const [u, v] = rotateCell(x, y, turn);
  const inv = (a: number, b: number): string => { let p = a, q = b; for (let i = 0; i < turn; i++) [p, q] = [q, 43 - p]; return p + "," + q; };
  const backU = walls[inv(u - 1, v)] !== undefined, backV = walls[inv(u, v - 1)] !== undefined;
  return backU && backV ? "_3" : backU ? "_1" : backV ? "_2" : "";
}

// ---------- Standalone static isometric sprite index (served via Worker / R2 /studio-assets) ----------
interface BuildingSpriteRecord {
  path: string;
  anchor: Vec;
  scOrigin?: Vec;
  mode?: string;
  heading?: number;
  hero?: string;
  guardian?: string;
  crafted?: string;
  tier?: number;
  variant?: string;
  gearup?: boolean;
}

interface GuardianSpriteRecord {
  path: string;
  origin: Vec;
  scale: number;
}

interface TrapSpriteRecord {
  level: number;
  path: string;
  anchor: Vec;
  fp: number;
}

interface SpriteIndex {
  sceneries: Record<string, { path: string; size: Vec; anchor: Vec; scale: number; foundation: string }>;
  foundations: Record<string, Record<string, { path: string; anchor: Vec }>>;
  buildings: Record<string, BuildingSpriteRecord[]>;
  traps: Record<string, TrapSpriteRecord[]>;
  guardians?: Record<string, GuardianSpriteRecord>;
}

let spriteIndexPromise: Promise<SpriteIndex | null> | null = null;
function loadSpriteIndex(): Promise<SpriteIndex | null> {
  if (!spriteIndexPromise) {
    // Load the hashed static sprite index directly from Workers Assets (automatic ETag + immutable caching,
    // zero Worker invocations) and clear the cached promise on failure so transient blips recover.
    const pending = fetch(spriteIndexUrl)
      .then((res) => (res.ok ? (res.json() as Promise<SpriteIndex>) : null))
      .catch(() => null)
      .then((idx) => {
        if (!idx && spriteIndexPromise === pending) spriteIndexPromise = null;
        return idx;
      });
    spriteIndexPromise = pending;
  }
  return spriteIndexPromise;
}

/** Kick off the static sprite-index fetch early in parallel with base loading. */
export function preloadSpriteIndex() {
  void loadSpriteIndex();
}

export function assetUrl(relativePath: string): string | null {
  const clean = relativePath.replace(/^\/+/, "");
  return `https://plan-assets.clashk.ing/${clean}`;
}

const kitCache = new Map<string, Promise<LoadedKit>>();

export async function loadLayoutKit(
  scan: Scan,
  _doc: Doc,
  turn: number,
  sceneryOverride: string | null,
  onBackgroundReady?: () => void,
): Promise<LoadedKit> {
  const scName = sceneryOverride || scan.scenery || "background_war";
  const key = `${scName}/${turn}`;
  let p = kitCache.get(key);
  if (!p) {
    p = (async (): Promise<LoadedKit> => {
      const idx = await loadSpriteIndex();
      const scSpec = idx?.sceneries[scName] ?? idx?.sceneries["background_war"];
      const scale = scSpec?.scale ?? 0.75;
      const scene = scSpec
        ? { size: scSpec.size, origin: scSpec.anchor, step: [28 * scale, 21 * scale] as Vec }
        : scan.scene;
      const loaded: LoadedKit = {
        turn,
        scene,
        background: null,
      };
      // Return scene geometry immediately so buildings & walls start loading in parallel
      // instead of waiting on the ~0.7–1.2 MB scenery image first.
      const bgUrl = scSpec ? assetUrl(scSpec.path) : null;
      if (bgUrl) {
        void loadImage(bgUrl, { priority: "high" })
          .then((img) => {
            loaded.background = img;
            onBackgroundReady?.();
          })
          .catch(() => {
            // Do not permanently cache a kit whose background failed to load.
            if (kitCache.get(key) === p) kitCache.delete(key);
          });
      }
      return loaded;
    })();
    p.catch(() => kitCache.delete(key));
    kitCache.set(key, p);
  }
  return p;
}

/** Sprites for buildings & traps rendered individually from the static sprite index. */
export interface CatalogOverlay {
  img: HTMLImageElement;
  /** Offset from building ground center in 1x native sprite pixels (multiply by spriteScale). */
  offset: Vec;
  /** Scale multiplier relative to native building spriteScale. */
  scale: number;
}
export interface CatalogSprite {
  img: HTMLImageElement;
  anchor: Vec;
  pad?: { img: HTMLImageElement; anchor: Vec } | null;
  overlay?: CatalogOverlay | null;
}
const catalogCache = new Map<string, Promise<CatalogSprite | null>>();
const autoFacing = new Set(outwardLevels);
type CatalogPiece = Pick<DocBuilding, "family" | "level" | "attributes" | "x" | "y" | "fp">;

function isGuardianHost(b: CatalogPiece): boolean {
  return b.family === "guardian_shrine" || (b.family === "town_hall" && b.level === 18);
}

function guardianNameFor(b: CatalogPiece): string | null {
  if (!isGuardianHost(b)) return null;
  const attr = b.attributes.guardian;
  const raw = attr?.value !== undefined && attr?.value !== null ? attr.value : attr?.candidate;
  const name = typeof raw === "string" ? raw : "";
  return name && name !== "none" ? name : null;
}

function variantParams(b: CatalogPiece, thCenter?: Vec | null) {
  const query = new URLSearchParams();
  for (const key of ["heading_bin", "mode", "guardian", "crafted_defense", "th_variant", "hero"]) {
    if (key === "guardian") {
      const name = guardianNameFor(b);
      if (name) query.set(key, name);
      continue;
    }
    const value = b.attributes[key]?.value;
    if (value !== undefined && value !== null) query.set(key, String(value));
  }
  const gearup = ["cannon", "mortar"].includes(b.family) && ["burst", "double", "fast"].includes(query.get("mode") || "");
  const facingKey = `${b.family}/${b.level}${gearup ? "/gearup" : ""}`;
  if (thCenter && autoFacing.has(facingKey) && !query.has("heading_bin")) {
    const dx = b.x + b.fp / 2 - thCenter[0], dy = b.y + b.fp / 2 - thCenter[1];
    query.set("heading_bin", String((Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) + 8) % 8));
  }
  const tier = b.attributes.visual_tier?.value;
  if (b.family === "crafting_station" && tier !== undefined) query.set("visual_tier", String(tier));
  return query.toString();
}

export const spriteKey = (b: CatalogPiece, turn: number, thCenter?: Vec | null) => `${b.family}/${b.level}/${turn}?${variantParams(b, thCenter)}`;

function pickBuildingSprite(idx: SpriteIndex, b: CatalogPiece, turn: number, thCenter?: Vec | null): BuildingSpriteRecord | null {
  const params = new URLSearchParams(variantParams(b, thCenter));
  const mode = params.get("mode");
  const rawHeading = params.get("heading_bin");
  const rotatedHeading = rawHeading !== null ? (Number(rawHeading) + 2 * turn) % 8 : null;
  const rawCrafted = params.get("crafted_defense");
  const crafted = rawCrafted && rawCrafted !== "none" ? rawCrafted : null;
  const rawTier = params.get("visual_tier");
  const visualTier = rawTier !== null && Number.isFinite(Number(rawTier)) ? Number(rawTier) : null;
  const guardian = params.get("guardian");
  const variant = params.get("th_variant");
  const hero = params.get("hero");
  const gearup = ["cannon", "mortar"].includes(b.family) && ["burst", "double", "fast"].includes(mode || "");

  // Crafted defenses (`crafting_station/null`), guardians (`guardian/null`), and
  // hero flags (`hero_flag/null`) are indexed under `/null` rather than `/1`.
  const exactBucket = idx.buildings[`${b.family}/${b.level}`];
  const nullBucket = idx.buildings[`${b.family}/null`];
  let candidates: BuildingSpriteRecord[] | undefined;
  if (b.family === "crafting_station" && crafted && nullBucket?.length) {
    const matchingCrafted = nullBucket.filter((cand) => cand.crafted === crafted);
    candidates = matchingCrafted.length ? matchingCrafted : exactBucket;
  } else {
    candidates = exactBucket?.length ? exactBucket : nullBucket;
  }
  if (!candidates?.length) return null;

  let best = candidates[0]!;
  let bestScore = -1;
  for (const cand of candidates) {
    let score = 0;
    if (mode && cand.mode === mode) score += 8;
    if (gearup && cand.gearup) score += 4;
    if (rotatedHeading !== null && cand.heading !== undefined) {
      const diff = Math.min(Math.abs(cand.heading - rotatedHeading), 8 - Math.abs(cand.heading - rotatedHeading));
      score += 4 - diff * 0.5;
    }
    if (crafted && cand.crafted === crafted) score += 10;
    if (visualTier !== null && cand.tier !== undefined) {
      score += 6 - Math.abs(cand.tier - visualTier);
    }
    if (guardian && cand.guardian === guardian) score += 10;
    if (variant && cand.variant === variant) score += 6;
    if (hero && cand.hero === hero) score += 10;
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

function pickTrapSprite(idx: SpriteIndex, b: CatalogPiece): TrapSpriteRecord | null {
  const list = idx.traps[b.family];
  if (!list?.length) return null;
  // Pick the closest available level <= b.level (or highest available).
  let best = list[0]!;
  for (const item of list) {
    if (item.level <= b.level) best = item;
  }
  return best;
}

export function catalogSprite(
  b: CatalogPiece,
  turn: number,
  _scanId: string,
  scenery?: string | null,
  thCenter?: Vec | null,
): Promise<CatalogSprite | null> {
  const scName = scenery || S().scan?.scenery || "background_war";
  const key = `${spriteKey(b, turn, thCenter)}/${scName}`;
  let p = catalogCache.get(key);
  if (!p) {
    p = (async (): Promise<CatalogSprite | null> => {
      const idx = await loadSpriteIndex();
      if (!idx) return null;
      const scSpec = idx.sceneries[scName] ?? idx.sceneries["background_war"];
      const scale = scSpec?.scale ?? 0.75;

      const trapRec = isTrapFamily(b.family) && b.family !== "giga_bomb" ? pickTrapSprite(idx, b) : null;
      const rec = trapRec ?? pickBuildingSprite(idx, b, turn, thCenter);
      if (!rec) return null;

      const imgUrl = assetUrl(rec.path);
      if (!imgUrl) return null;

      // Resolve foundation pad and mounted Guardian URLs up front so all layers fetch in parallel.
      const needsPad = !isTrapFamily(b.family) && b.family !== "hero_flag";
      const fKey = scSpec?.foundation || "background_war";
      const padSpec = needsPad
        ? (idx.foundations[fKey]?.[String(b.fp)] ?? idx.foundations["background_war"]?.[String(b.fp)])
        : undefined;
      const padUrl = padSpec ? assetUrl(padSpec.path) : null;

      const guardianName = !trapRec ? guardianNameFor(b) : null;
      const gSpec = guardianName ? idx.guardians?.[guardianName] : undefined;
      const gUrl = gSpec && !trapRec ? assetUrl(gSpec.path) : null;

      const [img, padImg, gImg] = await Promise.all([
        loadImage(imgUrl).catch(() => null),
        padUrl ? loadImage(padUrl, { priority: "high" }).catch(() => null) : Promise.resolve(null),
        gUrl ? loadImage(gUrl).catch(() => null) : Promise.resolve(null),
      ]);
      if (!img) {
        if (catalogCache.get(key) === p) catalogCache.delete(key);
        return null;
      }

      const pad = padSpec && padImg
        ? { img: padImg, anchor: [padSpec.anchor[0] * scale, padSpec.anchor[1] * scale] as Vec }
        : null;

      // Mounted Guardian overlay on TH18 Town Hall & TH19 Guardian Shrine.
      // Base sprites for both structures are unoccupied; composite the Guardian at the
      // roof anchor (`sc_origin - [12, -6]`) matching `src/render_reconstructed.py`.
      let overlay: CatalogOverlay | null = null;
      if (gSpec && gImg && !trapRec) {
        const bRec = rec as BuildingSpriteRecord;
        const scOrigin = bRec.scOrigin ?? [bRec.anchor[0], bRec.anchor[1] - b.fp * 21];
        overlay = {
          img: gImg,
          offset: [
            scOrigin[0] - 12 - bRec.anchor[0] - gSpec.origin[0] * gSpec.scale,
            scOrigin[1] + 6 - bRec.anchor[1] - gSpec.origin[1] * gSpec.scale,
          ],
          scale: gSpec.scale,
        };
      }

      // Scale native sprite anchors by the scenery's render scale so they align identically to kit sprites.
      return {
        img,
        anchor: [rec.anchor[0] * scale, rec.anchor[1] * scale],
        pad,
        overlay,
      };
    })();
    catalogCache.set(key, p);
  }
  return p;
}
