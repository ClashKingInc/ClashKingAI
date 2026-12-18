// Authentic Clash artwork from the ClashKing asset CDN (clashking_assets repo).
// In Discord Activity mode, CDN requests route through `/.proxy/cdn`.

export const CDN = "https://assets.clashk.ing";

export function slugify(name: string): string {
  return name.toLowerCase().replace(/\./g, "").replace(/[\s-]+/g, "_").replace(/[^a-z0-9_']/g, "");
}

export const TRAP_FAMILIES = new Set([
  "bomb",
  "spring_trap",
  "air_bomb",
  "giant_bomb",
  "seeking_air_mine",
  "skeleton_trap",
  "tornado_trap",
  "giga_bomb",
]);

export function isTrapFamily(family: string): boolean {
  return TRAP_FAMILIES.has(family);
}

const HEROES = new Set(["archer_queen", "barbarian_king", "grand_warden", "royal_champion", "minion_prince", "dragon_duke"]);
const PETS = new Set(["angry_jelly", "diggy", "electro_owl", "frosty", "greedy_raven", "lassi", "mighty_yak", "phoenix", "poison_lizard", "sneezy", "spirit_fox", "unicorn"]);
const EQUIPMENT = new Set(["action_figure", "archer_puppet", "barbarian_puppet", "dark_crown", "dark_orb", "earthquake_boots", "electro_boots", "electro_fangs", "eternal_tome", "fire_heart", "fireball", "flame_blower", "frost_flake", "frozen_arrow", "giant_arrow", "giant_gauntlet", "haste_vial", "healer_puppet", "healing_tome", "henchmen_puppet", "heroic_torch", "hog_rider_puppet", "invisibility_vial", "lavaloon_puppet", "life_gem", "magic_mirror", "metal_pants", "meteor_staff", "monolith_arrow", "noble_iron", "portal_pendant", "rage_gem", "rage_vial", "revenge_deck", "rocket_backpack", "rocket_spear", "royal_gem", "seeking_shield", "snake_bracelet", "spiky_ball", "stick_horse", "stun_blaster", "vampstache"]);
const SPELLS = new Set(["angry_spell", "bag_of_frostmites", "bat_spell", "birthday_boom", "clone_spell", "earthquake_spell", "freeze_spell", "haste_spell", "healing_spell", "heroic_spell", "ice_block_spell", "invisibility_spell", "jump_spell", "lightning_spell", "overgrowth_spell", "poison_spell", "rage_spell", "recall_spell", "revive_spell", "santa's_surprise", "skeleton_spell", "totem_spell", "yellow_card"]);
const TROOP_ALIAS: Record<string, string> = { pekka: "pekka", "super_pekka": "power_pekka", dragon_rider: "dragon_rider", "electro_fire_wizard": "electrofire_wizard" };

export type ArtKind = "troop" | "hero" | "pet" | "spell" | "equipment" | "siege" | "auto";

/** Resolve the best icon for a game name. Returns null when no verified asset exists. */
export function iconFor(name: string, kind: ArtKind = "auto"): string | null {
  const s = slugify(name);
  if ((kind === "hero" || kind === "auto") && HEROES.has(s)) return `${CDN}/heroes/${s}/icon.webp`;
  if ((kind === "pet" || kind === "auto") && PETS.has(s)) return `${CDN}/pets/${s}/icon.webp`;
  if ((kind === "equipment" || kind === "auto") && EQUIPMENT.has(s)) return `${CDN}/equipment/${s}.webp`;
  const spell = s.endsWith("_spell") ? s : `${s}_spell`;
  if ((kind === "spell" || kind === "auto") && (SPELLS.has(s) || SPELLS.has(spell))) return `${CDN}/spells/${SPELLS.has(s) ? s : spell}.webp`;
  if (kind === "spell") return null;
  return `${CDN}/troops/${TROOP_ALIAS[s] || s}/icon.webp`;
}

export function buildingIcon(family: string, level?: number | null): string {
  if (TRAP_FAMILIES.has(family)) {
    return `${CDN}/traps/home-village/${family}/level_${level || 1}.webp`;
  }
  const f = family === "x_bow" ? "x-bow" : family === "multi_archer_tower" ? "multi-archer_tower" : family === "multi_gear_tower" ? "multi-gear_tower"
    : family === "builder_s_hut" || family === "builders_hut" ? "builder's_hut" : family === "b_o_b_s_hut" ? "bob's_hut"
    : family === "hero_flag" || family === "hero_banner" ? "hero_hall" : family;
  return `${CDN}/buildings/home-village/${f}/level_${level || 1}.webp`;
}

export const townHallIcon = (level?: number | null) => `${CDN}/buildings/home-village/town_hall/level_${level || 19}.webp`;

// Mode and UI artwork (Clash concepts → real assets).
export const ART = {
  crown: `${CDN}/logos/crown-arrow-dark-bg/ClashKing-1.png`,
  scan: townHallIcon(19),
  edit: `${CDN}/buildings/home-village/builder's_hut/level_1.webp`,
  plan: `${CDN}/icons/Icon_HV_Clan_War.png`,
  battle: `${CDN}/icons/Icon_HV_Attack.png`,
  star: `${CDN}/icons/Icon_HV_Attack_Star.png`,
  sword: `${CDN}/icons/Icon_HV_Sword.png`,
  shield: `${CDN}/icons/Icon_HV_Shield.png`,
  wall: `${CDN}/buildings/home-village/wall/level_18.webp`,
  trap: `${CDN}/traps/home-village/giant_bomb/level_12.webp`,
  xbow: `${CDN}/buildings/home-village/x-bow/level_12.webp`,
  airDefense: `${CDN}/buildings/home-village/air_defense/level_16.webp`,
  cannon: `${CDN}/buildings/home-village/cannon/level_21.webp`,
  podium: `${CDN}/icons/Icon_HV_Podium.png`,
  flag: `${CDN}/icons/Icon_HV_Start_Flag.png`,
};

export function display(s: string): string {
  return String(s).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\bX Bow\b/, "X-Bow");
}
