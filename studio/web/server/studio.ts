import { Effect } from "effect";

import demoBase from "../../clashking-demo.json";
import sceneriesData from "../../generated/sceneries.json";
import catalogData from "../../generated/studio-catalog.json";
import {
  ContainerUpstreamError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from "./errors";
import { computeSuggestedApproaches, type SuggestArmyProfile, type SuggestScanInput } from "./suggest";

const MAX_MULTI_IMAGES = 16;
const MAX_UPLOAD_BYTES = 95 * 1024 * 1024;
const SOURCE_TTL_MS = 24 * 60 * 60 * 1000;

interface BuildingLevelStat {
  readonly hp: number;
  readonly dps: number;
  readonly range: number;
  readonly damage_radius?: number;
  readonly spring_capacity?: number;
  readonly alt?: { readonly dps: number; readonly range: number };
  readonly supercharge?: {
    readonly required_townhall: number;
    readonly levels: ReadonlyArray<{ readonly level: number; readonly hp: number; readonly dps: number }>;
  };
}

interface CatalogStatEntry {
  readonly kind: "building" | "trap";
  readonly name: string;
  readonly footprint: number;
  readonly air: boolean;
  readonly ground: boolean;
  readonly cone: boolean;
  readonly cone_degrees: number;
  readonly levels: Record<string, BuildingLevelStat>;
}

interface DefenderStatEntry {
  readonly name: string;
  readonly air: boolean;
  readonly ground: boolean;
  readonly attack_range: number;
  readonly engage_range: number;
  readonly by_th: Record<string, { readonly hp: number; readonly dps: number }>;
}

const buildingStatsMap = catalogData.buildingStats as Record<string, CatalogStatEntry>;
const defenderStatsMap = catalogData.defenderStats as {
  readonly heroes: Record<string, DefenderStatEntry>;
  readonly guardians: Record<string, DefenderStatEntry>;
};
const inventoriesMap = catalogData.inventories as Record<string, unknown[]>;
const spellsByModeMap = catalogData.spellsByMode as Record<string, unknown[]>;
const armyLinkIds = catalogData.armyLinkIds as {
  readonly troops: Record<string, { name: string; housing: number; isSuper: boolean; isSquad: boolean }>;
  readonly sieges: Record<string, { name: string; housing: number; isSuper: boolean; isSquad: boolean }>;
  readonly heroes: Record<string, { name: string }>;
  readonly pets: Record<string, { name: string }>;
  readonly spells: Record<string, { name: string; housing: number }>;
  readonly equipment: Record<string, { name: string; hero: string }>;
};

const sceneryByName = new Map(sceneriesData.map((s) => [s.name, s]));

// Local-dev fallback when STUDIO_MEDIA R2 isn't bound; cap total source bytes to protect isolate memory.
const MAX_LOCAL_SOURCE_CACHE_BYTES = 24 * 1024 * 1024;
const memoryScans = new Map<string, { readonly scan: Record<string, unknown>; readonly expiresAt: number }>();
const memorySources = new Map<
  string,
  { readonly bytes: Uint8Array; readonly contentType: string; readonly expiresAt: number }
>();

function pruneMemoryCache() {
  const now = Date.now();
  for (const [k, v] of memoryScans) if (v.expiresAt <= now) memoryScans.delete(k);
  for (const [k, v] of memorySources) if (v.expiresAt <= now) memorySources.delete(k);
  while (memoryScans.size > 32) {
    const first = memoryScans.keys().next().value;
    if (first) memoryScans.delete(first);
  }
  let totalBytes = 0;
  for (const v of memorySources.values()) totalBytes += v.bytes.byteLength;
  while (memorySources.size > 16 || totalBytes > MAX_LOCAL_SOURCE_CACHE_BYTES) {
    const first = memorySources.keys().next().value;
    if (!first) break;
    totalBytes -= memorySources.get(first)?.bytes.byteLength ?? 0;
    memorySources.delete(first);
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function sceneSpecFor(sceneryName: string) {
  const s = sceneryByName.get(sceneryName) ?? sceneryByName.get("background_war") ?? sceneriesData[0]!;
  const scale = Number(s.render_scale || 0.75);
  return {
    scenery: s.name,
    size: [s.size[0], s.size[1]],
    origin: [s.anchor[0], s.anchor[1]],
    step: [28 * scale, 21 * scale],
  };
}

function levelOf(b: Record<string, unknown>): number {
  const attrs = b.attributes as Record<string, { value?: unknown } | undefined> | undefined;
  const raw = attrs?.level?.value;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 1;
}

function computeBuildingStats(b: Record<string, unknown>, townHall: number) {
  const family = String(b.family || "");
  if (family === "hero_flag" || family === "hero_banner") return undefined;
  const spec = buildingStatsMap[family];
  if (!spec) return undefined;

  const lv = levelOf(b);
  const lvSpec =
    spec.levels[String(lv)] ??
    spec.levels[Object.keys(spec.levels).sort((a, b2) => Number(a) - Number(b2)).at(-1) ?? "1"];
  if (!lvSpec) return undefined;

  const attrs = (b.attributes as Record<string, { value?: unknown } | undefined> | undefined) ?? {};
  const mode = String(attrs.mode?.value ?? "");
  const xbowAir = family === "x_bow" && (mode === "ground_air" || mode === "air_ground" || mode === "air");
  const alternate =
    xbowAir ||
    (family === "multi_gear_tower" && mode === "cannon") ||
    (family === "inferno_tower" && mode === "multi") ||
    (family === "cannon" && (mode === "double" || mode === "burst")) ||
    (family === "archer_tower" && mode === "fast");
  let hp = lvSpec.hp;
  let dps = alternate && lvSpec.alt ? lvSpec.alt.dps : lvSpec.dps;
  const range = alternate && lvSpec.alt ? lvSpec.alt.range : lvSpec.range;

  // Apply supercharge buffs when active
  const scSpec = lvSpec.supercharge;
  const rawScLevel = typeof b.supercharge_level === "number" ? b.supercharge_level : undefined;
  const rawScActive =
    typeof b.supercharged === "object" && b.supercharged !== null
      ? Boolean((b.supercharged as { value?: unknown }).value)
      : Boolean(b.supercharged);
  if (scSpec && townHall >= scSpec.required_townhall && (rawScLevel !== undefined || rawScActive)) {
    const count = Math.max(
      0,
      Math.min(rawScLevel ?? scSpec.levels.length, scSpec.levels.length),
    );
    for (let i = 0; i < count; i++) {
      hp += scSpec.levels[i]?.hp ?? 0;
      dps += scSpec.levels[i]?.dps ?? 0;
    }
  }

  const headingBin = Number(attrs.heading_bin?.value ?? 0);
  const air =
    family === "skeleton_trap"
      ? mode === "air"
      : spec.air || xbowAir;
  const ground =
    family === "skeleton_trap"
      ? mode !== "air"
      : spec.ground;

  return {
    hp,
    dps,
    range,
    minimum: family === "mortar" ? 4 : family === "eagle_artillery" ? 7 : 0,
    heading: (Number.isFinite(headingBin) ? headingBin : 0) * (Math.PI / 4),
    cone: spec.cone,
    cone_degrees: spec.cone_degrees,
    coverage_dps: family === "air_sweeper" ? 0 : dps,
    air,
    ground,
    source: spec.kind === "trap" ? "Static trap catalog" : "Static building catalog",
  };
}

const VALID_GUARDIANS = new Set(["logger", "longshot", "smasher"]);
const HERO_FALLBACK_ORDER = [
  "barbarian_king",
  "archer_queen",
  "grand_warden",
  "royal_champion",
  "minion_prince",
  "dragon_duke",
] as const;

function computeDefenderStats(
  b: Record<string, unknown>,
  townHall: number,
  usedHeroes: Set<string>,
): Record<string, unknown> | undefined {
  const family = String(b.family || "");
  const attrs = (b.attributes ?? {}) as Record<string, { value?: unknown; candidate?: unknown } | undefined>;

  if (family === "hero_flag" || family === "hero_banner") {
    const rawVal = typeof attrs.hero?.value === "string" ? attrs.hero.value : null;
    const rawCand = typeof attrs.hero?.candidate === "string" ? attrs.hero.candidate : null;
    let key = rawVal && rawVal in defenderStatsMap.heroes ? rawVal : null;
    let inferred = false;
    if (!key && rawCand && rawCand in defenderStatsMap.heroes) {
      key = rawCand;
      inferred = true;
    }
    if (!key) {
      key = HERO_FALLBACK_ORDER.find((h) => !usedHeroes.has(h)) ?? "barbarian_king";
      inferred = true;
    }
    usedHeroes.add(key);
    const spec = defenderStatsMap.heroes[key];
    if (!spec) return undefined;
    const thKey = String(Math.max(9, Math.min(19, Math.round(townHall))));
    const thRow = spec.by_th[thKey] ?? spec.by_th["19"] ?? Object.values(spec.by_th)[0];
    if (!thRow) return undefined;
    return {
      name: spec.name,
      hp: thRow.hp,
      dps: thRow.dps,
      air: spec.air,
      ground: spec.ground,
      attack_range: spec.attack_range,
      engage_range: spec.engage_range,
      damage_kind: "hero",
      ...(inferred ? { inferred: true } : {}),
    };
  }

  const isGuardianHost =
    family === "guardian_shrine" || (family === "town_hall" && levelOf(b) === 18);
  if (isGuardianHost) {
    const g = extractGuardianAttr(b);
    const key = g.value ?? g.candidate ?? "longshot";
    const inferred = !g.value;
    const spec = defenderStatsMap.guardians[key];
    if (!spec) return undefined;
    const thKey = townHall <= 18 ? "18" : "19";
    const thRow = spec.by_th[thKey] ?? spec.by_th["19"] ?? Object.values(spec.by_th)[0];
    if (!thRow) return undefined;
    return {
      name: spec.name,
      hp: thRow.hp,
      dps: thRow.dps,
      air: spec.air,
      ground: spec.ground,
      attack_range: spec.attack_range,
      engage_range: spec.engage_range,
      damage_kind: "guardian",
      ...(inferred ? { inferred: true } : {}),
    };
  }

  return undefined;
}

function extractGuardianAttr(
  b: Record<string, unknown>,
): { readonly value: string | null; readonly candidate: string | null; readonly score: number } {
  const attrs = (b.attributes ?? {}) as Record<string, { value?: unknown; candidate?: unknown; score?: unknown }>;
  const g = attrs.guardian;
  const rawVal = typeof g?.value === "string" ? g.value : null;
  const rawCand = typeof g?.candidate === "string" ? g.candidate : null;
  const score = typeof g?.score === "number" && Number.isFinite(g.score) ? g.score : 0;
  return {
    value: rawVal && VALID_GUARDIANS.has(rawVal) ? rawVal : null,
    candidate: rawCand && VALID_GUARDIANS.has(rawCand) ? rawCand : null,
    score,
  };
}

function buildScanObject(
  raw: {
    readonly buildings?: ReadonlyArray<Record<string, unknown>>;
    readonly walls?: ReadonlyArray<Record<string, unknown>>;
    readonly inferred_townhall?: number | null;
    readonly scenery?: string | { readonly name?: string; readonly [k: string]: unknown } | null;
    readonly timings_ms?: { readonly total_ms?: number };
  },
  options: {
    readonly id: string;
    readonly demo?: boolean;
    readonly name?: string;
    readonly source?: Record<string, unknown> | null;
    readonly media?: Record<string, unknown>;
  },
): Record<string, unknown> {
  // The parser emits a separate `family: "guardian"` detection (already validated
  // near its TH18 Town Hall or TH19 Guardian Shrine host by layout_solver) in addition
  // to the host building's own `attributes.guardian`. Capture the strongest guardian
  // name before dropping the non-tile actor so the host keeps it when its own head
  // missed or fell below threshold.
  let detectedGuardian: { readonly name: string; readonly score: number } | null = null;
  for (const b of raw.buildings ?? []) {
    if (String(b.family ?? "") !== "guardian") continue;
    const g = extractGuardianAttr(b);
    const name = g.value ?? g.candidate;
    if (!name) continue;
    const score = Math.max(g.score, typeof b.score === "number" ? b.score : 0);
    if (!detectedGuardian || score > detectedGuardian.score) {
      detectedGuardian = { name, score };
    }
  }

  const rawBuildings = (raw.buildings ?? [])
    .filter((b) => {
      const fam = String(b.family ?? "");
      const tl = b.grid_top_left;
      if (!fam || fam === "guardian" || !Array.isArray(tl) || tl.length !== 2) return false;
      const fp = Number(b.footprint_tiles ?? buildingStatsMap[fam]?.footprint ?? 3);
      const x = Number(tl[0]);
      const y = Number(tl[1]);
      return (
        Number.isInteger(fp) &&
        fp >= 1 &&
        fp <= 8 &&
        Number.isInteger(x) &&
        Number.isInteger(y) &&
        x >= 0 &&
        y >= 0 &&
        x + fp <= 44 &&
        y + fp <= 44
      );
    })
    .slice(0, 220);

  const thBuilding = rawBuildings.find((b) => b.family === "town_hall");
  const townHall =
    (typeof raw.inferred_townhall === "number" && raw.inferred_townhall >= 9
      ? raw.inferred_townhall
      : thBuilding
        ? levelOf(thBuilding)
        : 19);

  const usedHeroes = new Set<string>();
  for (const b of rawBuildings) {
    const fam = String(b.family);
    if (fam !== "hero_flag" && fam !== "hero_banner") continue;
    const attrs = (b.attributes ?? {}) as Record<string, { value?: unknown } | undefined>;
    if (typeof attrs.hero?.value === "string" && attrs.hero.value in defenderStatsMap.heroes) {
      usedHeroes.add(attrs.hero.value);
    }
  }

  const buildings = rawBuildings.map((b) => {
    const fam = String(b.family);
    const fp = Number(b.footprint_tiles ?? buildingStatsMap[fam]?.footprint ?? 3);
    let nextBuilding = b;
    const isGuardianHost =
      fam === "guardian_shrine" ||
      (fam === "town_hall" && levelOf(b) === 18);
    if (isGuardianHost) {
      const hostG = extractGuardianAttr(b);
      if (!hostG.value) {
        const chosen = detectedGuardian
          ? detectedGuardian
          : hostG.candidate
            ? { name: hostG.candidate, score: hostG.score }
            : null;
        if (chosen) {
          const prevAttrs = (b.attributes ?? {}) as Record<string, unknown>;
          nextBuilding = {
            ...b,
            attributes: {
              ...prevAttrs,
              guardian: { value: chosen.name, candidate: chosen.name, score: chosen.score },
            },
          };
        }
      }
    }
    const stats =
      (nextBuilding.stats as Record<string, unknown> | undefined) ?? computeBuildingStats(nextBuilding, townHall);
    const defender =
      computeDefenderStats(nextBuilding, townHall, usedHeroes) ??
      (nextBuilding.defender as Record<string, unknown> | undefined);
    return {
      ...nextBuilding,
      family: fam,
      footprint_tiles: fp,
      ...(stats ? { stats } : {}),
      ...(defender ? { defender } : {}),
    };
  });

  const walls = (raw.walls ?? [])
    .filter((w) => {
      const cell = w.grid_cell;
      return (
        Array.isArray(cell) &&
        cell.length === 2 &&
        Number.isInteger(cell[0]) &&
        Number.isInteger(cell[1]) &&
        Number(cell[0]) >= 0 &&
        Number(cell[0]) < 44 &&
        Number(cell[1]) >= 0 &&
        Number(cell[1]) < 44
      );
    })
    .slice(0, 400)
    .map((w) => ({
      grid_cell: w.grid_cell,
      level: Number(w.level || 18),
    }));

  const sceneryName =
    typeof raw.scenery === "string"
      ? raw.scenery
      : typeof raw.scenery === "object" && raw.scenery?.name
        ? String(raw.scenery.name)
        : "background_war";
  const sceneryInfo = typeof raw.scenery === "object" && raw.scenery ? raw.scenery : null;
  const spec = sceneSpecFor(sceneryName);

  return {
    id: options.id,
    town_hall: townHall,
    buildings,
    walls,
    demo: Boolean(options.demo),
    simulation_available: true,
    battle_modes: catalogData.battleModes,
    scene: { size: spec.size, origin: spec.origin, step: spec.step },
    scenery: spec.scenery,
    ...(sceneryInfo ? { scenery_info: sceneryInfo } : {}),
    ...(raw.timings_ms?.total_ms ? { timing_ms: raw.timings_ms.total_ms } : {}),
    ...(options.source ? { source: options.source } : {}),
    ...(options.media ? { media: options.media } : {}),
    ...(options.name ? { name: options.name } : {}),
  };
}

let cachedDemoScan: Record<string, unknown> | null = null;
export function getDemoScan(): Record<string, unknown> {
  if (!cachedDemoScan) {
    cachedDemoScan = buildScanObject(demoBase as unknown as Parameters<typeof buildScanObject>[0], {
      id: "demo-th19",
      demo: true,
      name: "Example TH19 Base",
    });
  }
  return cachedDemoScan;
}

export function getInventory(thParam: string | null): unknown[] {
  const parsed = Number(thParam ?? 19);
  const clamped = Math.max(9, Math.min(19, Number.isFinite(parsed) ? Math.round(parsed) : 19));
  return inventoriesMap[String(clamped)] ?? inventoriesMap["19"] ?? [];
}

export function getSceneries() {
  return {
    sceneries: sceneriesData.map((s) => ({
      name: s.name,
      display_name: s.display_name,
      home_type: s.home_type,
      foundation_key: s.foundation_key,
    })),
  };
}

export function getSpells(modeParam: string | null) {
  const mode = modeParam && modeParam in spellsByModeMap ? modeParam : "normal";
  return { spells: spellsByModeMap[mode] ?? spellsByModeMap["normal"] ?? [] };
}

export function getPresets() {
  return { presets: catalogData.presets };
}

async function storeScan(id: string, scan: Record<string, unknown>) {
  pruneMemoryCache();
  memoryScans.set(id, { scan, expiresAt: Date.now() + SOURCE_TTL_MS });

}

function hydrateStoredScan(scan: Record<string, unknown>): Record<string, unknown> {
  const rawBuildings = scan.buildings;
  if (!Array.isArray(rawBuildings)) return scan;
  const townHall = typeof scan.town_hall === "number" && scan.town_hall >= 9 ? scan.town_hall : 19;
  const usedHeroes = new Set<string>();
  for (const b of rawBuildings) {
    if (!b || typeof b !== "object") continue;
    const rec = b as Record<string, unknown>;
    const fam = String(rec.family || "");
    if (fam !== "hero_flag" && fam !== "hero_banner") continue;
    const attrs = (rec.attributes ?? {}) as Record<string, { value?: unknown } | undefined>;
    if (typeof attrs.hero?.value === "string" && attrs.hero.value in defenderStatsMap.heroes) {
      usedHeroes.add(attrs.hero.value);
    }
  }
  let changed = false;
  const buildings = rawBuildings.map((b) => {
    if (!b || typeof b !== "object") return b;
    const rec = b as Record<string, unknown>;
    const existing = rec.defender as { hp?: unknown } | undefined;
    if (existing && typeof existing.hp === "number" && existing.hp > 0) return b;
    const defender = computeDefenderStats(rec, townHall, usedHeroes);
    if (!defender) return b;
    changed = true;
    return { ...rec, defender };
  });
  return changed ? { ...scan, buildings, battle_modes: catalogData.battleModes } : scan;
}

export async function loadScan(id: string): Promise<Record<string, unknown> | null> {
  if (id === "demo-th19") return getDemoScan();
  pruneMemoryCache();
  const mem = memoryScans.get(id);
  if (mem) return hydrateStoredScan(mem.scan);

  return null;
}

async function storeSourceMedia(
  id: string,
  bytes: Uint8Array,
  contentType: string,
) {

  memorySources.set(id, { bytes, contentType, expiresAt: Date.now() + SOURCE_TTL_MS });
  pruneMemoryCache();
}

export async function loadSourceMedia(
  id: string,
): Promise<{ readonly body: ReadableStream | Uint8Array; readonly contentType: string } | null> {

  pruneMemoryCache();
  const mem = memorySources.get(id);
  if (mem) return { body: mem.bytes, contentType: mem.contentType };
  return null;
}

export function handleLayout(
  request: Request,
): Effect.Effect<Response, ValidationError> {
  return Effect.tryPromise({
    try: async () => {
      const body = (await request.json()) as {
        base?: string;
        scenery?: string;
        buildings?: Record<string, unknown>[];
        walls?: Record<string, unknown>[];
      };
      if (!Array.isArray(body?.buildings)) {
        throw new Error("Layout must include a buildings array.");
      }
      const id = `lay_${crypto.randomUUID().replaceAll("-", "").slice(0, 14)}`;
      const scan = buildScanObject(
        {
          buildings: body.buildings,
          walls: Array.isArray(body.walls) ? body.walls : [],
          scenery: body.scenery || "background_war",
        },
        { id },
      );
      // Carry forward comparison source if the edited layout derives from an imported scan.
      if (typeof body.base === "string" && body.base) {
        const parent = await loadScan(body.base);
        if (parent?.source) {
          scan.source = parent.source;
        }
      }
      await storeScan(id, scan);
      return Response.json(scan, { headers: { "Cache-Control": "no-store" } });
    },
    catch: (cause) =>
      new ValidationError({
        message: cause instanceof Error ? cause.message : "Invalid layout payload.",
      }),
  });
}

function sniffImageContentType(bytes: Uint8Array): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) {
    return "image/webp";
  }
  return "image/jpeg";
}

function parseFrmsBundle(bytes: Uint8Array): {
  readonly durationSeconds: number;
  readonly frames: Uint8Array[];
} {
  if (bytes.byteLength < 12) {
    throw new Error("Invalid frame bundle.");
  }
  if (bytes[0] !== 0x46 || bytes[1] !== 0x52 || bytes[2] !== 0x4d || bytes[3] !== 0x53) {
    throw new Error("Frame bundle header mismatch.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const durationMs = view.getUint32(4, false);
  const count = view.getUint32(8, false);
  if (count < 1 || count > 64) {
    throw new Error("Frame bundle must contain between 1 and 64 frames.");
  }
  const frames: Uint8Array[] = [];
  let offset = 12;
  for (let i = 0; i < count; i++) {
    if (offset + 4 > bytes.byteLength) throw new Error("Truncated frame bundle.");
    const size = view.getUint32(offset, false);
    offset += 4;
    if (size === 0 || offset + size > bytes.byteLength) throw new Error("Truncated frame payload.");
    // Copy the frame slice so keeping one selected frame does not pin the full multi-frame upload buffer.
    frames.push(bytes.slice(offset, offset + size));
    offset += size;
  }
  // Subsample evenly down to MAX_MULTI_IMAGES (16) so the Rust container accepts it cleanly.
  if (frames.length <= MAX_MULTI_IMAGES) {
    return { durationSeconds: durationMs / 1000, frames };
  }
  const sampled: Uint8Array[] = [];
  for (let i = 0; i < MAX_MULTI_IMAGES; i++) {
    const idx = Math.round((i * (frames.length - 1)) / (MAX_MULTI_IMAGES - 1));
    sampled.push(frames[idx]!);
  }
  return { durationSeconds: durationMs / 1000, frames: sampled };
}

function guessVideoExt(contentType: string, filename: string): string {
  const lower = `${contentType} ${filename}`.toLowerCase();
  if (lower.includes("quicktime") || lower.endsWith(".mov")) return ".mov";
  if (lower.includes("webm") || lower.endsWith(".webm")) return ".webm";
  return ".mp4";
}

export function handleImport(
  request: Request,

): Effect.Effect<Response, ValidationError | ContainerUpstreamError | ServiceUnavailableError> {
  return Effect.gen(function* () {
    const contentLength = Number(request.headers.get("Content-Length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_UPLOAD_BYTES) {
      return yield* Effect.fail(
        new ValidationError({ message: "Upload exceeds the 95 MB limit." }),
      );
    }

    const bytes = yield* Effect.tryPromise({
      try: async () => new Uint8Array(await request.arrayBuffer()),
      catch: () => new ValidationError({ message: "Could not read uploaded media." }),
    });
    if (bytes.byteLength === 0) {
      return yield* Effect.fail(new ValidationError({ message: "Uploaded file is empty." }));
    }
    if (bytes.byteLength > MAX_UPLOAD_BYTES) {
      return yield* Effect.fail(
        new ValidationError({ message: "Upload exceeds the 95 MB limit." }),
      );
    }

    const contentType = (request.headers.get("Content-Type") || "application/octet-stream")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    const rawFilename = request.headers.get("X-Filename") || "Scanned base";
    let filename = rawFilename;
    try {
      filename = decodeURIComponent(rawFilename);
    } catch {
      /* keep raw */
    }

    let containerPayload: ContainerParsePayload;
    let rawField: "video_base64" | "image_base64" | undefined;
    let mediaKind: "image" | "screenshots" | "video" = "image";
    let durationSeconds: number | null = null;
    let submittedFrames: Uint8Array[] = [];

    if (contentType === "application/x-studio-frames") {
      const parsed = yield* Effect.try({
        try: () => parseFrmsBundle(bytes),
        catch: (e) =>
          new ValidationError({
            message: e instanceof Error ? e.message : "Invalid frame bundle.",
          }),
      });
      submittedFrames = parsed.frames;
      mediaKind = parsed.durationSeconds > 0 ? "video" : "screenshots";
      durationSeconds = parsed.durationSeconds;
      if (parsed.frames.length === 1) {
        containerPayload = { image_base64: bytesToBase64(parsed.frames[0]!) };
      } else {
        containerPayload = {
          images_base64: parsed.frames.map(bytesToBase64),
          video_frames: mediaKind === "video",
          include_source_image: mediaKind === "video",
        };
      }
    } else if (
      contentType.startsWith("video/") ||
      /\.(mp4|mov|webm|m4v)$/i.test(filename)
    ) {
      mediaKind = "video";
      rawField = "video_base64";
      containerPayload = {
        video_ext: guessVideoExt(contentType, filename),
        num_frames: 12,
        video_frames: true,
        include_source_image: true,
      };
    } else if (contentType.startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(filename)) {
      mediaKind = "image";
      submittedFrames = [bytes];
      rawField = "image_base64";
      containerPayload = {};
    } else {
      return yield* Effect.fail(
        new ValidationError({
          message: "Unsupported file format. Upload PNG, JPG, WebP, MP4, MOV, or WebM.",
        }),
      );
    }

    const { response: containerRes } = yield* Effect.tryPromise({
      try: async () => {
        if (rawField) containerPayload[rawField] = bytesToBase64(bytes);
        const response = await fetch("http://127.0.0.1:8080/parse", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(containerPayload),
        });
        return { response };
      },
      catch: () => new ServiceUnavailableError({ message: "Start the parser on port 8080 before scanning." }),
    });
    const parsedBody = yield* Effect.tryPromise({
      try: () => containerRes.json() as Promise<Record<string, unknown>>,
      catch: () =>
        new ContainerUpstreamError({
          status: 502,
          shard: "parser",
          message: "Base parser returned an invalid response.",
        }),
    });

    if (!containerRes.ok || parsedBody.error) {
      return yield* Effect.fail(
        new ValidationError({
          message:
            typeof parsedBody.error === "string"
              ? parsedBody.error
              : "Could not detect a base layout in that upload. Try a clearer full-base screenshot or short clip.",
        }),
      );
    }

    const result = (parsedBody.result ?? parsedBody) as Record<string, unknown>;
    const buildings = Array.isArray(result.buildings) ? result.buildings : [];
    if (buildings.length === 0) {
      return yield* Effect.fail(
        new ValidationError({
          message: "No usable layout detected. Upload a clear screenshot showing the full base.",
        }),
      );
    }

    const scanId = `scn_${crypto.randomUUID().replaceAll("-", "").slice(0, 14)}`;
    const videoMeta = (result.video_meta ?? {}) as {
      reference_frame_index?: number;
      parsed_frames?: number;
      aligned_frames_used?: number;
      duration_s?: number;
      stitch_mode?: string;
    };
    const refIdx =
      typeof videoMeta.reference_frame_index === "number" &&
      Number.isInteger(videoMeta.reference_frame_index) &&
      videoMeta.reference_frame_index >= 0 &&
      videoMeta.reference_frame_index < submittedFrames.length
        ? videoMeta.reference_frame_index
        : 0;
    // Panorama coordinates are valid only on the image returned by the parser.
    // Never apply them to a submitted frame, even if it has the same dimensions.
    let refFrame = videoMeta.stitch_mode === "panoramic_mosaic" ? undefined : submittedFrames[refIdx];
    if (typeof parsedBody.source_jpeg_base64 === "string") {
      try {
        refFrame = Uint8Array.from(atob(parsedBody.source_jpeg_base64), (char) => char.charCodeAt(0));
      } catch {
        // Keep the original frame only when the result uses frame coordinates.
      }
    }

    let sourceInfo: Record<string, unknown> | null = null;
    const lattice = result.lattice as {
      origin?: number[];
      step?: number[];
      axial_step_pixels?: number[];
      sx?: number;
      sy?: number;
      ox?: number;
      oy?: number;
    } | undefined;
    const imageSize = result.image_size as number[] | undefined;
    const step = lattice?.axial_step_pixels ?? lattice?.step;
    const alignment =
      lattice && typeof lattice.ox === "number" && typeof lattice.oy === "number" && typeof lattice.sx === "number" && typeof lattice.sy === "number"
        ? { ox: lattice.ox, oy: lattice.oy, sx: lattice.sx, sy: lattice.sy }
        : lattice?.origin && step
          ? { ox: lattice.origin[0], oy: lattice.origin[1], sx: step[0], sy: step[1] }
          : null;

    if (refFrame) {
      yield* Effect.tryPromise({
        try: () => storeSourceMedia(scanId, refFrame, sniffImageContentType(refFrame)),
        catch: () => null,
      }).pipe(Effect.catch(() => Effect.void));
      sourceInfo = {
        url: `/api/source/${scanId}`,
        image_size: Array.isArray(imageSize) && imageSize.length === 2 ? imageSize : [1440, 1080],
        alignment,
        kind: mediaKind,
      };
    }

    const scan = buildScanObject(
      result as Parameters<typeof buildScanObject>[0],
      {
        id: scanId,
        name: filename.replace(/\.[^.]+$/, "").slice(0, 48) || "Scanned base",
        source: sourceInfo,
        media: {
          kind: mediaKind,
          frames_used:
            videoMeta.aligned_frames_used ??
            videoMeta.parsed_frames ??
            (submittedFrames.length || 1),
          duration_s: videoMeta.duration_s ?? durationSeconds,
        },
      },
    );

    yield* Effect.tryPromise({
      try: () => storeScan(scanId, scan),
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.void));

    return Response.json(scan, { headers: { "Cache-Control": "no-store" } });
  });
}

export function decodeArmyLink(input: string): Record<string, unknown> {
  let payload = input.trim();
  if (!payload || payload.length > 8192) {
    throw new Error("Paste the army share link copied from Clash of Clans.");
  }
  if (payload.startsWith("http://") || payload.startsWith("https://")) {
    let parsed: URL;
    try {
      parsed = new URL(payload);
    } catch {
      throw new Error("Paste the army share link copied from Clash of Clans.");
    }
    if (
      parsed.hostname !== "link.clashofclans.com" ||
      parsed.searchParams.get("action") !== "CopyArmy" ||
      parsed.searchParams.getAll("army").length !== 1
    ) {
      throw new Error("Paste the army share link copied from Clash of Clans.");
    }
    payload = parsed.searchParams.get("army") ?? "";
  }
  if (!payload || !/^[hidus0-9xpem_-]+$/u.test(payload)) {
    throw new Error("The army link contains invalid characters.");
  }
  const sections = [...payload.matchAll(/([hidus])([^hidus]+)/gu)];
  if (sections.map((m) => m[0]).join("") !== payload) {
    throw new Error("The army link contains an unrecognized section.");
  }

  const troops: Record<string, number> = {};
  const spells: Record<string, number> = {};
  const cargo: Record<string, number> = {};
  const sieges: string[] = [];
  const heroes: Array<{ name: string; pet: string; equipment: string[] }> = [];
  let wardenAir = false;

  for (const [, group, body] of sections) {
    for (const entry of body!.split("-")) {
      if (group === "h") {
        const match = /^(\d+)(?:m([01]))?(?:p(\d+))?(?:e(\d+(?:_\d+)*))?$/u.exec(entry);
        if (!match) throw new Error(`Unrecognized hero loadout "${entry}".`);
        const heroRow = armyLinkIds.heroes[String(28_000_000 + Number(match[1]))];
        if (!heroRow) throw new Error(`Unknown hero ID ${match[1]}.`);
        const petRow = match[3] !== undefined ? armyLinkIds.pets[String(73_000_000 + Number(match[3]))] : undefined;
        const equipNames = (match[4] ? match[4].split("_") : []).map((short) => {
          const eq = armyLinkIds.equipment[String(90_000_000 + Number(short))];
          if (!eq) throw new Error(`Unknown equipment ID ${short}.`);
          return eq.name;
        });
        heroes.push({ name: heroRow.name, pet: petRow?.name ?? "", equipment: equipNames.slice(0, 2) });
        if (heroRow.name === "Grand Warden" && match[2] === "1") wardenAir = true;
      } else {
        const match = /^([1-9]\d{0,2})x(\d+)$/u.exec(entry);
        if (!match) throw new Error(`Unrecognized army entry "${entry}".`);
        const count = Number(match[1]);
        const short = Number(match[2]);
        if (group === "s" || group === "d") {
          const sp = armyLinkIds.spells[String(26_000_000 + short)];
          if (!sp) throw new Error(`Unknown spell ID ${short}.`);
          spells[sp.name] = (spells[sp.name] ?? 0) + count;
        } else {
          const code = String(4_000_000 + short);
          const siege = armyLinkIds.sieges[code];
          if (siege) {
            if (!sieges.includes(siege.name)) sieges.push(siege.name);
          } else {
            const troop = armyLinkIds.troops[code];
            if (!troop) throw new Error(`Unknown troop ID ${short}.`);
            if (group === "i") cargo[troop.name] = (cargo[troop.name] ?? 0) + count;
            else troops[troop.name] = (troops[troop.name] ?? 0) + count;
          }
        }
      }
    }
  }

  if (!Object.keys(troops).length && !heroes.length && !sieges.length && !Object.keys(cargo).length) {
    throw new Error("Choose an army with at least one unit.");
  }

  return { troops, spells, cargo, heroes, sieges, warden_air: wardenAir };
}

export function handlePlayerImport(request: Request): Effect.Effect<Response, ValidationError> {
  return Effect.tryPromise({
    try: async () => {
      const body = (await request.json()) as { link?: unknown };
      const link = typeof body?.link === "string" ? body.link : "";
      const recipe = decodeArmyLink(link);
      return Response.json(recipe, { headers: { "Cache-Control": "no-store" } });
    },
    catch: (cause) =>
      new ValidationError({
        message: cause instanceof Error ? cause.message : "Invalid army share link.",
      }),
  });
}

export function handleSuggest(
  request: Request,
  scanId: string,
  mode: string,
): Effect.Effect<Response, ServiceUnavailableError | NotFoundError | ValidationError> {
  // Default: run the built-in pure-TS geometric Suggested Approaches engine (Fireball, Giant Arrow, Zap, RC Charge, Flame Flinger).
  return Effect.tryPromise({
    try: async () => {
      const scan = await loadScan(scanId);
      if (!scan) return null;
      const url = new URL(request.url);
      const link = url.searchParams.get("link");
      const presetName = url.searchParams.get("preset");
      let army: SuggestArmyProfile | null = null;
      if (link) {
        army = decodeArmyLink(link) as SuggestArmyProfile;
      } else if (presetName) {
        const presets = catalogData.presets as unknown as ReadonlyArray<SuggestArmyProfile & { readonly name: string }>;
        army = presets.find((p) => p.name === presetName) ?? null;
      }
      const approaches = computeSuggestedApproaches(scan as unknown as SuggestScanInput, army);
      return Response.json(
        { approaches, mode, engine: "geometric-ts" },
        { headers: { "Cache-Control": "no-store" } },
      );
    },
    catch: (cause) =>
      new ValidationError({
        message: cause instanceof Error ? cause.message : "Could not compute suggested approaches.",
      }),
  }).pipe(
    Effect.flatMap((res) =>
      res ? Effect.succeed(res) : Effect.fail(new NotFoundError({ path: `/api/suggest/${scanId}/${mode}` })),
    ),
  );
}

interface ContainerParsePayload {
  image_base64?: string;
  images_base64?: readonly string[];
  video_base64?: string;
  video_frames?: boolean;
  include_source_image?: boolean;
  max_seconds?: number;
  num_frames?: number;
  video_ext?: string;
  score_threshold?: number;
  wall_occluded_threshold?: number;
  supercharge_threshold?: number;
  multi_tile?: boolean;
}
