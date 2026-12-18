// Real Clash of Clans spell & per-building rubble overlays extracted from buildings.sc / vfx_spells.sc
// and served from R2 (`plan-assets.clashk.ing/sprites/fx/...`, or `/.proxy/studio-assets/...` in Discord).
// Anchors are in native 1x SC pixels relative to the building's isometric footprint center.
import type { Vec } from "../api";
import { assetUrl } from "./kit";

export interface FxSprite {
  img: HTMLImageElement;
  anchor: Vec;
  scale?: number;
}

export interface FxSheet {
  img: HTMLImageElement;
  frame: [number, number];
  cols: number;
  count: number;
  anchor: Vec;
}

export interface OvergrowthFx {
  back: Record<2 | 3 | 4, FxSheet>;
  front: Record<2 | 3 | 4, FxSheet>;
}

export interface FreezeFx {
  glow: HTMLImageElement;
  flake: HTMLImageElement;
  stars: [HTMLImageElement, HTMLImageElement, HTMLImageElement];
  crystals: [HTMLImageElement, HTMLImageElement];
}

export interface InvisFx {
  glow: HTMLImageElement;
  ring: FxSheet;
}

const FX_PATHS = {
  ogBack2: "sprites/fx/entangle_root_back_2x2_sheet.webp",
  ogBack3: "sprites/fx/entangle_root_back_3x3_sheet.webp",
  ogBack4: "sprites/fx/entangle_root_back_4x4_sheet.webp",
  ogFront2: "sprites/fx/entangle_root_2x2_sheet.webp",
  ogFront3: "sprites/fx/entangle_root_3x3_sheet.webp",
  ogFront4: "sprites/fx/entangle_root_4x4_sheet.webp",
  freezeGlow: "sprites/fx/freeze_glow.webp",
  frostFlake: "sprites/fx/frost1.webp",
  frostStar1: "sprites/fx/frost_star_1.webp",
  frostStar2: "sprites/fx/frost_star_2.webp",
  frostStar3: "sprites/fx/frost_star_3.webp",
  frostCrystal1: "sprites/fx/frost_crystal1.webp",
  frostCrystal2: "sprites/fx/frost_crystal2.webp",
  invisGlow: "sprites/fx/invis_glow.webp",
  invisRing: "sprites/fx/invis_ring_sheet.webp",
} as const;

// Exact family -> ExportNameDamaged mapping from Clash of Clans logic/buildings.csv.
const FAMILY_RUBBLE: Record<string, string> = {
  town_hall: "DestroyedBuilding_4l_base_rockwoodpanel_darkblue",
  clan_castle: "alliance_castle_lvl1_broken",
  hero_hall: "DestroyedBuilding_tavern2",
  elixir_storage: "elixir_destructed_state3",
  gold_storage: "destroyedBuilding_3l_base_rockwood",
  monolith: "destroyedBuilding_3l_base_rockwood",
  elixir_collector: "destroyedBuilding_3l_round_rockwoodglass",
  gold_mine: "destroyedBuilding_3m_base_rockwood",
  archer_tower: "destroyedBuilding_3m_base_rockwood",
  dark_elixir_storage: "destroyedBuilding_3m_pit_glass",
  dark_elixir_drill: "destroyedBuilding_3s_pit_rock",
  mortar: "destroyedBuilding_3s_pit_rock",
  multi_gear_tower: "destroyedBuilding_3s_pit_rock",
  x_bow: "destroyedBuilding_3s_pit_rock",
  air_defense: "destroyedBuilding_3s_pit_wood",
  air_sweeper: "destroyedBuilding_2s_pit_rockwood",
  army_camp: "destroyedBuilding_4m_pit_rock",
  barracks: "destroyedBuilding_3m_pit_wood_red",
  dark_barracks: "destroyedBuilding_3m_pit_wood_red",
  blacksmith: "destroyedBuilding_3l_pit_rockwood",
  pet_house: "destroyedBuilding_3l_pit_rockwood",
  scattershot: "destroyedBuilding_3l_pit_rockwood",
  bomb_tower: "destroyedBuilding_3m_base_rock",
  builder_s_hut: "rockWood_destructed_tiles2_battlebuilder",
  b_o_b_s_hut: "destroyedBuilding_2s_pit_wood_darkbrown",
  cannon: "destroyedBuilding_3m_pit_rock",
  dark_spell_factory: "destroyedBuilding_3m_pit_rock",
  hero_banner: "destroyedBuilding_3m_pit_rock",
  crafting_station: "destroyedBuilding_3m_round_pit_rock",
  spell_factory: "destroyedBuilding_3m_round_pit_rock",
  eagle_artillery: "destroyedBuilding_4m_base_rock",
  firespitter: "destroyedBuilding_3l_pit_wood",
  helper_hut: "destroyedBuilding_3m_pit_wood",
  hidden_tesla: "destroyedBuilding_2s_pit_wood",
  inferno_tower: "destroyedBuilding_2l_round_pit_rockwood",
  laboratory: "destroyedBuilding_3m_round_rock",
  multi_archer_tower: "destroyedBuilding_3m_grass_wood",
  revenge_tower: "destroyedBuilding_3s_base_rock",
  ricochet_cannon: "destroyedBuilding_3s_base_rock",
  super_wizard_tower: "destroyedBuilding_3s_base_rock",
  guardian_shrine: "destroyedBuilding_3s_base_rock",
  siege_workshop: "destroyedBuilding_4siege_pit_rockwood_red",
  spell_tower: "destroyedBuilding_2l_pit_rockwood",
  wizard_tower: "destroyedBuilding_3l_round_pit_crystaldark",
};

const FALLBACK_RUBBLE: Record<2 | 3 | 4, string> = {
  2: "destroyedBuilding_2l_base_rockwood",
  3: "destroyedBuilding_3l_base_rockwood",
  4: "destroyedBuilding_4m_base_rockwood",
};

// Solid-core centroid [cx, cy] and extents [w, h] (alpha >= 90) for every extracted rubble sprite,
// so each pile centers dead-on its isometric footprint diamond without spilling onto adjacent walls.
const RUBBLE_BOUNDS: Record<string, [number, number, number, number]> = {
  DestroyedBuilding_4l_base_rockwoodpanel_darkblue: [106.5, 108.0, 205, 182],
  DestroyedBuilding_tavern2: [105.5, 91.5, 205, 149],
  alliance_castle_lvl1_broken: [76.5, 51.0, 117, 90],
  destroyedBuilding_2l_base_rockwood: [63.5, 45.5, 115, 85],
  destroyedBuilding_2l_pit_rockwood: [80.5, 49.0, 117, 92],
  destroyedBuilding_2l_round_pit_rockwood: [81.0, 52.0, 106, 86],
  destroyedBuilding_2s_pit_rockwood: [59.0, 40.0, 64, 50],
  destroyedBuilding_2s_pit_wood: [57.0, 40.0, 68, 50],
  destroyedBuilding_2s_pit_wood_darkbrown: [57.0, 42.0, 68, 50],
  destroyedBuilding_3l_base_rockwood: [101.0, 71.5, 162, 113],
  destroyedBuilding_3l_pit_rockwood: [86.5, 70.0, 147, 110],
  destroyedBuilding_3l_pit_wood: [86.5, 70.0, 147, 110],
  destroyedBuilding_3l_round_pit_crystaldark: [86.5, 67.5, 147, 107],
  destroyedBuilding_3l_round_rockwoodglass: [84.5, 63.5, 151, 111],
  destroyedBuilding_3m_base_rock: [68.5, 45.5, 117, 87],
  destroyedBuilding_3m_base_rockwood: [71.5, 52.5, 119, 87],
  destroyedBuilding_3m_grass_wood: [63.5, 38.5, 73, 55],
  destroyedBuilding_3m_pit_glass: [80.5, 53.0, 117, 84],
  destroyedBuilding_3m_pit_rock: [82.5, 57.5, 111, 77],
  destroyedBuilding_3m_pit_wood: [83.5, 55.0, 111, 80],
  destroyedBuilding_3m_pit_wood_red: [84.0, 57.5, 110, 85],
  destroyedBuilding_3m_round_pit_rock: [82.5, 51.5, 95, 73],
  destroyedBuilding_3m_round_rock: [59.5, 40.5, 113, 77],
  destroyedBuilding_3s_base_rock: [54.0, 37.5, 86, 69],
  destroyedBuilding_3s_pit_rock: [69.5, 42.5, 83, 65],
  destroyedBuilding_3s_pit_wood: [70.0, 40.0, 78, 70],
  destroyedBuilding_4m_base_rock: [75.5, 53.5, 145, 101],
  destroyedBuilding_4m_base_rockwood: [89.5, 54.0, 173, 102],
  destroyedBuilding_4m_pit_rock: [45.0, 35.5, 84, 63],
  destroyedBuilding_4siege_pit_rockwood_red: [79.0, 54.0, 152, 102],
  elixir_destructed_state3: [44.5, 40.5, 67, 69],
  rockWood_destructed_tiles2_battlebuilder: [46.0, 33.0, 82, 60],
  wall_destructed_lvl1: [32.5, 16.0, 51, 26],
  wall_destructed_lvl2: [30.5, 16.0, 43, 24],
  wall_destructed_lvl4: [35.0, 16.0, 50, 24],
  wall_destructed_lvl5: [29.0, 16.0, 40, 24],
  wall_destructed_lvl6: [30.0, 21.5, 44, 35],
  wall_destructed_lvl7: [28.5, 22.0, 41, 34],
  wall_destructed_lvl8: [34.5, 19.0, 49, 32],
  wall_destructed_lvl9: [36.5, 15.5, 53, 25],
  wall_destructed_lvl12: [36.5, 15.5, 53, 25],
  wall_destructed_lvl13: [36.5, 15.5, 53, 25],
  wall_destructed_lvl14: [36.5, 15.5, 53, 25],
  wall_destructed_lvl15: [36.5, 15.5, 53, 25],
};

function wallRubbleName(level: number): string {
  if (level <= 1) return "wall_destructed_lvl1";
  if (level <= 3) return "wall_destructed_lvl2";
  if (level === 4) return "wall_destructed_lvl4";
  if (level === 5) return "wall_destructed_lvl5";
  if (level === 6) return "wall_destructed_lvl6";
  if (level === 7) return "wall_destructed_lvl7";
  if (level === 8) return "wall_destructed_lvl8";
  if (level <= 11) return "wall_destructed_lvl9";
  if (level === 12) return "wall_destructed_lvl12";
  if (level === 13) return "wall_destructed_lvl13";
  if (level === 14 || level === 16) return "wall_destructed_lvl14";
  if (level === 15) return "wall_destructed_lvl15";
  // TH17-19 dark stone/obsidian/meteor walls match the dark charcoal/steel rubble palettes.
  return level >= 19 ? "wall_destructed_lvl13" : "wall_destructed_lvl9";
}

const rubbleCache = new Map<string, HTMLImageElement | "loading" | "error">();

function loadImg(relativePath: string): Promise<HTMLImageElement> {
  const url = assetUrl(relativePath);
  if (!url) return Promise.reject(new Error(`Missing studioAssetsBase for ${relativePath}`));
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

// Load each spell's FX group independently on demand so plain boards make zero FX requests
// and a single failed asset never blocks unrelated spells.
function createLazyGroup<T>(loader: () => Promise<T>) {
  let value: T | null = null;
  let pending: Promise<T | null> | null = null;
  let retryAfter = 0;
  return (onReady?: () => void): T | null => {
    if (value) return value;
    if (typeof Image === "undefined") return null;
    if (!pending && Date.now() >= retryAfter) {
      pending = loader().then((loaded) => {
        value = loaded;
        pending = null;
        onReady?.();
        return loaded;
      }).catch(() => {
        pending = null;
        retryAfter = Date.now() + 5000;
        return null;
      });
    }
    return null;
  };
}

export const getOvergrowthFx = createLazyGroup<OvergrowthFx>(async () => {
  const [ob2, ob3, ob4, of2, of3, of4] = await Promise.all([
    loadImg(FX_PATHS.ogBack2),
    loadImg(FX_PATHS.ogBack3),
    loadImg(FX_PATHS.ogBack4),
    loadImg(FX_PATHS.ogFront2),
    loadImg(FX_PATHS.ogFront3),
    loadImg(FX_PATHS.ogFront4),
  ]);
  return {
    back: {
      2: { img: ob2, frame: [116, 114], cols: 7, count: 14, anchor: [56, 86] },
      3: { img: ob3, frame: [126, 119], cols: 7, count: 14, anchor: [52, 107] },
      4: { img: ob4, frame: [189, 143], cols: 7, count: 14, anchor: [72, 128] },
    },
    front: {
      2: { img: of2, frame: [117, 108], cols: 7, count: 14, anchor: [63, 66] },
      3: { img: of3, frame: [150, 163], cols: 7, count: 14, anchor: [76, 98] },
      4: { img: of4, frame: [194, 188], cols: 7, count: 14, anchor: [98, 108] },
    },
  };
});

export const getFreezeFx = createLazyGroup<FreezeFx>(async () => {
  const [glow, flake, s1, s2, s3, c1, c2] = await Promise.all([
    loadImg(FX_PATHS.freezeGlow),
    loadImg(FX_PATHS.frostFlake),
    loadImg(FX_PATHS.frostStar1),
    loadImg(FX_PATHS.frostStar2),
    loadImg(FX_PATHS.frostStar3),
    loadImg(FX_PATHS.frostCrystal1),
    loadImg(FX_PATHS.frostCrystal2),
  ]);
  return { glow, flake, stars: [s1, s2, s3], crystals: [c1, c2] };
});

export const getInvisFx = createLazyGroup<InvisFx>(async () => {
  const [glow, ring] = await Promise.all([
    loadImg(FX_PATHS.invisGlow),
    loadImg(FX_PATHS.invisRing),
  ]);
  return {
    glow,
    ring: { img: ring, frame: [216, 160], cols: 6, count: 12, anchor: [108, 80] },
  };
});

function loadRubbleSprite(name: string, fp: number, fill: number, onReady?: () => void): FxSprite | null {
  if (typeof Image === "undefined") return null;
  const rel = `sprites/fx/rubble/${name}.webp`;
  const hit = rubbleCache.get(rel);
  if (hit instanceof HTMLImageElement) {
    const b = RUBBLE_BOUNDS[name];
    const [cx, cy, sw, sh] = b ?? [hit.naturalWidth * 0.5, hit.naturalHeight * 0.5, hit.naturalWidth, hit.naturalHeight];
    // Fit the solid rubble core cleanly inside the isometric fp×fp tile diamond (fp*56 × fp*42 SC px).
    const scale = Math.min((fp * 56 * fill) / Math.max(1, sw), (fp * 42 * fill) / Math.max(1, sh), 1.15);
    return { img: hit, anchor: [cx, cy], scale };
  }
  if (!hit) {
    rubbleCache.set(rel, "loading");
    loadImg(rel).then((img) => {
      rubbleCache.set(rel, img);
      onReady?.();
    }).catch(() => {
      rubbleCache.set(rel, "error");
    });
  }
  return null;
}

export function getBuildingRubble(family: string, fp: number, onReady?: () => void): FxSprite | null {
  const key = FAMILY_RUBBLE[family] && RUBBLE_BOUNDS[FAMILY_RUBBLE[family]]
    ? FAMILY_RUBBLE[family]
    : FALLBACK_RUBBLE[clampFxFootprint(fp)];
  return loadRubbleSprite(key, Math.max(1, fp), 0.78, onReady);
}

export function getWallRubble(level: number, onReady?: () => void): FxSprite | null {
  return loadRubbleSprite(wallRubbleName(level), 1, 0.84, onReady);
}

export function clampFxFootprint(fp: number): 2 | 3 | 4 {
  return fp <= 2 ? 2 : fp >= 4 ? 4 : 3;
}
