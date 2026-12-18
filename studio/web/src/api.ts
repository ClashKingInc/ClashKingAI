// Wire types for the Studio API. Grid
// coordinates everywhere are tiles on the 44 × 44 village grid: a building with
// grid_top_left [x, y] and footprint f covers x..x+f, y..y+f.

export type Vec = [number, number];


export interface BuildingStats {
  hp: number; dps: number; range: number; minimum?: number; heading?: number;
  cone?: boolean; cone_degrees?: number; coverage_dps?: number; air?: boolean; ground?: boolean;
  targets?: number; source?: string;
}
export interface Defender { name: string; hp?: number; dps: number; air: boolean; ground: boolean; attack_range: number; engage_range: number; inferred?: boolean; damage_kind?: string }
export interface ScanBuilding {
  family: string; name?: string; grid_top_left: Vec; footprint_tiles?: number;
  attributes?: Record<string, { value: unknown; candidate?: unknown; score?: number } | undefined>;
  supercharged?: boolean | { value: boolean };
  supercharge_level?: number;
  stats?: BuildingStats; defender?: Defender; score?: number; confidence?: number;
}
export interface ScanWall { grid_cell: Vec; level?: number | null; level_score?: number | null; status?: string }
export interface BattleMode { id: string; label: string; building_damage: number; hero_damage: number; hero_hp?: number; guardian_damage: number; guardian_hp?: number }
export interface ReviewNote { id: string; severity: "info" | "warn"; title: string; detail: string; cells?: Vec[]; buildings?: number[] }
export interface SourceInfo { url: string; image_size: Vec; alignment: { ox: number; oy: number; sx: number; sy: number } | null; kind?: "image" | "screenshots" | "video" }
export interface SceneryInfo {
  name: string; display_name?: string; confidence?: number;
  foundation?: string; foundation_confidence?: number; home_type?: string;
  top_k?: { name: string; display_name?: string; score?: number; confidence?: number }[];
}
export interface SceneryOption { name: string; display_name: string; home_type: string; foundation_key: string }
export interface Scan {
  id: string; town_hall: number | null; buildings: ScanBuilding[]; walls: ScanWall[]; demo: boolean;
  simulation_available: boolean; battle_modes: BattleMode[];
  scene: { size: Vec; origin: Vec; step: Vec }; timing_ms?: number;
  scenery?: string; scenery_info?: SceneryInfo | null;
  review?: ReviewNote[]; source?: SourceInfo | null; name?: string;
  media?: { kind: "image" | "screenshots" | "video"; frames_used: number; duration_s: number | null };
}

export interface SpriteRef { sprite: [number, number, number, number]; anchor: Vec }
export interface KitBuilding extends SpriteRef { index: number; family: string; footprint: number; pad?: SpriteRef | null; headings?: Record<string, SpriteRef>; glow?: SpriteRef | null }
export interface Kit { turn: number; scene: { size: Vec; origin: Vec; step: Vec }; buildings: KitBuilding[]; walls: Record<string, Record<string, SpriteRef>> }

export interface InventoryItem {
  family: string; name: string; kind?: "building" | "trap"; footprint: number; max_count: number; max_level: number; levels?: number[];
  /** Merge sources consumed per building placed, e.g. [["archer_tower", 1], ["scattershot", 1]]. */
  merges?: [string, number][];
  /** Hidden on war scouts (e.g. Hidden Tesla & traps), so omitted from missing-building warnings. */
  hidden?: boolean;
  options?: Record<string, string[]>;
}

export interface Approach {
  name: string; kind?: string; value: string; detail: string; status?: string; score?: number; side?: string; why?: string;
  requires?: string[]; lines?: Vec[][]; line_colors?: string[]; rings?: unknown[]; points?: Vec[]; targets?: number[];
  markers?: { xy: Vec; label: string; color?: string }[]; hit_groups?: { targets: number[]; color: string }[];
}

export interface SpellLevelOption {
  level: number;
  value: number;
  radius_tiles?: number;
  throws?: number;
}

export interface SpellInfo {
  reach_tiles?: number;
  cone_degrees?: number;
  name: string; slug: string; kind: "spell" | "equipment"; radius_tiles: number;
  damage: { type: "flat" | "percent_max_hp" | "none"; value: number; stacking?: string; stack_factors?: number[]; unit?: string; throws?: number; air_defense_multiplier?: number };
  levels?: SpellLevelOption[];
  affects_walls?: boolean; notes?: string;
}

export interface ArmyRecipe {
  troops: Record<string, number>; spells: Record<string, number>; cargo?: Record<string, number>;
  heroes: [string, string, string[]][] | { name: string; pet?: string; equipment?: string[] }[];
  sieges: string[]; warden_air?: boolean;
}
export interface SavedArmy { id: string; name: string; link?: string; preset?: string; recipe: ArmyRecipe; savedAt: number }

export class ApiError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  const res = await fetch(url, { credentials: "include", ...init, headers });
  let data: unknown = null;
  try { data = await res.json(); } catch {
    init?.signal?.throwIfAborted();
  }
  if (!res.ok) throw new ApiError((data as { error?: string })?.error || `Request failed (${res.status})`, res.status);
  return data as T;
}

export const post = <T,>(url: string, body: unknown, extraHeaders?: Record<string, string>) =>
  api<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });

const imageCache = new Map<string, Promise<HTMLImageElement>>();

function fetchSingleImage(resolvedUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.crossOrigin = "anonymous";
    img.onload = () => (img.decode ? img.decode().then(() => resolve(img), () => resolve(img)) : resolve(img));
    img.onerror = () => reject(new Error("Image failed to load: " + resolvedUrl));
    img.src = resolvedUrl;
  });
}

async function fetchImageWithRetry(resolvedUrl: string, retries = 2): Promise<HTMLImageElement> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fetchSingleImage(resolvedUrl);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

/**
 * Load and decode an image with URL deduplication and automatic retry.
 */
export function loadImage(url: string, opts?: { priority?: "high" | "normal" }): Promise<HTMLImageElement> {
  const resolved = url;
  const cached = imageCache.get(resolved);
  if (cached) return cached;

  const promise = fetchImageWithRetry(resolved).catch((err) => {
    imageCache.delete(resolved);
    throw err;
  });

  imageCache.set(resolved, promise);
  return promise;
}
