import armyCatalog from "virtual:studio-army-catalog";
import defenseCatalog, { hitboxWidths } from "virtual:studio-defense-catalog";
// Attack plan model. Every item lives in grid tile coordinates so plans rotate
// with the camera and survive layout edits. Items are keyed by id so the live
// collaboration room can merge edits per item (last writer wins per id).
import type { SpellInfo, Vec } from "./api";
import { center, wcell, type Doc, type DocBuilding } from "./edit";
import { isTrapFamily, slugify } from "./assets";
import { wallBreakerRoute } from "./wall-breaker";

export type PlanItem =
  | { id: string; step: string; kind: "arrow"; pts: Vec[]; color: string; straight?: boolean; by?: string }
  | { id: string; step: string; kind: "path"; pts: Vec[]; color: string; by?: string }
  | { id: string; step: string; kind: "spell"; name: string; slug: string; x: number; y: number; aim?: Vec; count?: number; level?: number; showImpact?: boolean; by?: string }
  | { id: string; step: string; kind: "unit"; name: string; art: string; x: number; y: number; count: number; showImpact?: boolean; by?: string }
  | { id: string; step: string; kind: "destroy"; uid: string; target?: "building" | "defender"; byUnitId?: string; by?: string }
  | { id: string; step: string; kind: "text"; x: number; y: number; text: string; color: string; by?: string };

export interface PlanStep { id: string; title: string; order: number }
export interface Plan { steps: Record<string, PlanStep>; items: Record<string, PlanItem> }

export const PLAN_COLORS = ["#e8a524", "#ff5a4e", "#38bdf8", "#4ade80", "#c084fc", "#f5f5f7"];

export const EQUIPMENT_SLUGS = new Set([
  "fireball", "giant_arrow", "rocket_spear", "earthquake_boots", "meteor_staff",
  "invisibility_vial", "spiky_ball", "rocket_backpack", "seeking_shield", "flame_blower", "revenge_deck",
]);
export const isEquipmentSlug = (slug: string) => EQUIPMENT_SLUGS.has(slug);

export function emptyPlan(): Plan {
  return { steps: { s1: { id: "s1", title: "Opening", order: 1 } }, items: {} };
}
const isSweep = (slug: string) => slug === "giant_arrow" || slug === "rocket_backpack";
export const isDirectionalEquipment = (slug: string) => isSweep(slug) || slug === "flame_blower";
/** Hero openers normally launched from a deployment tile center (Queen / Dragon Duke). */
export const isDeployEdgeEquipment = (slug: string) => isDirectionalEquipment(slug) || slug === "revenge_deck";
export const usesDeployTileSnap = (item: { kind: string; slug?: string }) =>
  item.kind === "unit" || (item.kind === "spell" && isDeployEdgeEquipment(item.slug || ""));
export const usesTargetGuide = (slug: string) => isDirectionalEquipment(slug) || slug === "spiky_ball" || slug === "seeking_shield" || slug === "revenge_deck";
export const hasStandaloneEquipmentPreview = (slug: string) => isDirectionalEquipment(slug) || slug === "seeking_shield" || slug === "revenge_deck";
export const orderedSteps = (plan: Plan) => Object.values(plan.steps).sort((a, b) => a.order - b.order);

/** Fallback TH19 values when the server catalog is unavailable. Server values (simulator registry) win. */
export const FALLBACK_SPELLS: SpellInfo[] = [
  { name: "Lightning Spell", slug: "lightning_spell", kind: "spell", radius_tiles: 2, damage: { type: "flat", value: 760 }, affects_walls: false },
  { name: "Earthquake Spell", slug: "earthquake_spell", kind: "spell", radius_tiles: 4.7, damage: { type: "percent_max_hp", value: 0.29, stack_factors: [1, 1 / 3, 1 / 5, 1 / 7, 1 / 9] }, affects_walls: true },
  { name: "Giant Arrow", slug: "giant_arrow", kind: "equipment", radius_tiles: 1, damage: { type: "flat", value: 1500, air_defense_multiplier: 2 } },
  { name: "Rocket Backpack", slug: "rocket_backpack", kind: "equipment", radius_tiles: 1.5, damage: { type: "flat", value: 2150 }, reach_tiles: 71 },
  { name: "Fireball", slug: "fireball", kind: "equipment", radius_tiles: 3.5, damage: { type: "flat", value: 1500 }, affects_walls: false, notes: "Grand Warden equipment" },
  { name: "Invisibility Spell", slug: "invisibility_spell", kind: "spell", radius_tiles: 4, damage: { type: "none", value: 0 } },
  { name: "Rage Spell", slug: "rage_spell", kind: "spell", radius_tiles: 5, damage: { type: "none", value: 0 } },
  { name: "Freeze Spell", slug: "freeze_spell", kind: "spell", radius_tiles: 3.5, damage: { type: "none", value: 0 } },
  { name: "Poison Spell", slug: "poison_spell", kind: "spell", radius_tiles: 4, damage: { type: "none", value: 0 } },
  { name: "Overgrowth Spell", slug: "overgrowth_spell", kind: "spell", radius_tiles: 6, damage: { type: "none", value: 0 } },
  { name: "Totem Spell", slug: "totem_spell", kind: "spell", radius_tiles: 5, damage: { type: "none", value: 0 } },
];
const fallbackBySlug = new Map(FALLBACK_SPELLS.map((spell) => [spell.slug, spell]));
for (const { group, name, slug, radiusTiles } of armyCatalog) {
  if (group !== "spells" || radiusTiles === undefined || fallbackBySlug.has(slug)) continue;
  const spell: SpellInfo = { name, slug, kind: "spell", radius_tiles: radiusTiles, damage: { type: "none", value: 0 } };
  FALLBACK_SPELLS.push(spell);
  fallbackBySlug.set(slug, spell);
}

export const isPointSpell = (slug: string) => slug === "totem_spell";

/** Resolve a spell or equipment to the effective level breakpoint (clamped to the active battle mode's cap). */
export function resolveSpellLevel(info: SpellInfo | undefined, level?: number) {
  const list = info?.levels;
  if (!list?.length) return null;
  if (level === undefined || level === null) return list[list.length - 1];
  let chosen = list[0];
  for (const opt of list) {
    if (opt.level <= level) chosen = opt;
    else break;
  }
  return chosen;
}

export function resolveSpellInfo(info: SpellInfo, level?: number): SpellInfo {
  const opt = resolveSpellLevel(info, level);
  if (!opt) return info;
  return {
    ...info,
    radius_tiles: opt.radius_tiles ?? info.radius_tiles,
    damage: {
      ...info.damage,
      value: opt.value,
      ...(opt.throws !== undefined ? { throws: opt.throws } : {}),
    },
  };
}

export function spellRadiusFor(slug: string, catalog: SpellInfo[], level?: number): number {
  // The planner marks the Totem's spawn point. The simulator keeps the impact radius.
  if (isPointSpell(slug)) return 0;
  const info = catalog.find((spell) => spell.slug === slug) ?? fallbackBySlug.get(slug);
  if (!info) return 0;
  return resolveSpellInfo(info, level).radius_tiles ?? 0;
}

export function spellMaxLevelFor(slug: string, catalog: SpellInfo[]): number | null {
  const list = catalog.find((spell) => spell.slug === slug)?.levels;
  return list?.length ? list[list.length - 1].level : null;
}

// TH19 fallback for the local preview when the analysis process is serving
// an older spell catalog. Values come from the APK ability and projectile rows.
function equipmentFallback(slug: string, mode: string): SpellInfo | undefined {
  const hard = mode === "hard";
  if (slug === "seeking_shield") return { name: "Seeking Shield", slug, kind: "equipment", radius_tiles: 70, damage: { type: "flat", value: hard ? 2250 : 2500, throws: 4 } };
  if (slug === "flame_blower") return { name: "Flame Blower", slug, kind: "equipment", radius_tiles: 12, cone_degrees: 60, damage: { type: "flat", value: hard ? 2250 : 2500 } };
  if (slug === "revenge_deck") return { name: "Revenge Deck", slug, kind: "equipment", radius_tiles: 25, damage: { type: "none", value: 0 } };
}

export const SPELL_TINT: Record<string, string> = {
  lightning_spell: "#7cc7ff", earthquake_spell: "#c9a06b", fireball: "#ff7a2e", invisibility_spell: "#d4ffba", rage_spell: "#d946ef",
  seeking_shield: "#8be7ff", flame_blower: "#ff995d", revenge_deck: "#ffd17a",
  healing_spell: "#ffe77c", freeze_spell: "#7dd3fc", poison_spell: "#fb923c", overgrowth_spell: "#86efac", recall_spell: "#f9a8d4", totem_spell: "#fde68a",
};

export interface Impact {
  /** building uid → fraction of max HP removed (0..1+) */
  damage: Map<string, number>;
  destroyed: Set<string>;
  /** buildings manually marked destroyed via `kind: "destroy"` markers */
  manualDestroyed: Set<string>;
  /** defender (Guardian or Hero) host uid → fraction of max HP removed (0..1+) */
  defenderDamage: Map<string, number>;
  /** defender (Guardian or Hero) host uids defeated by spells or manual mark */
  defenderDead: Set<string>;
  /** defenders manually marked dead via `kind: "destroy", target: "defender"` */
  manualDefenderDead: Set<string>;
  /** defender-specific temporary statuses (frozen / hidden; Overgrowth only affects buildings) */
  defenderStatuses: Map<string, "frozen" | "hidden">;
  hits: Map<string, string[]>; // plan item id → building uids
  destroyedWalls: Set<string>;
  statuses: Map<string, "frozen" | "overgrown" | "hidden">;
  lines: { points: Vec[]; color: string; numbered?: boolean; straight?: boolean }[];
  cones: { from: Vec; direction: number; radius: number; halfAngle: number }[];
  highlighted: Map<string, string>;
  wallTargets: Set<string>;
  casts: Map<string, Vec>;
}

const hitboxWidthFor = (b: DocBuilding) => {
  const key = b.family === "siege_workshop" ? "workshop" : b.family;
  return hitboxWidths[key] ?? (b.fp > 1 ? b.fp - 1 : b.fp);
};

const distToBox = (x: number, y: number, b: DocBuilding, foundation = false) => {
  // Spells reach a building when their radius touches its combat hitbox (`hitboxWidths` from APK
  // buildings.json), which can differ from `fp - 1` (e.g. Army Camp 2×2 on 4×4; Lab / Guardian
  // Shrine / Siege Workshop / Helper Hut have zero margin).
  const half = (foundation ? b.fp : hitboxWidthFor(b)) / 2;
  const [cx, cy] = center(b);
  const dx = Math.max(0, Math.abs(x - cx) - half);
  const dy = Math.max(0, Math.abs(y - cy) - half);
  return Math.hypot(dx, dy);
};

const STORAGE_FAMILIES = new Set(["gold_storage", "elixir_storage", "dark_elixir_storage"]);
const ZAP_IMMUNE = new Set(["town_hall", "clan_castle", ...STORAGE_FAMILIES]);
// Spells & equipment that deal flat damage to defending units (Guardians & Heroes) as well as buildings.
// Earthquake (Lv 6-8 deals % HP to ground defenders in-game) is intentionally kept building/wall-only here.
const DEFENDER_DAMAGING_SLUGS = new Set(["lightning_spell", "fireball", "giant_arrow", "rocket_backpack", "flame_blower"]);
const DEFENDER_HP_MULT: Record<string, { hero: number; guardian: number }> = {
  normal: { hero: 1, guardian: 1 },
  minus_three: { hero: 1.15, guardian: 1.1 },
  minus_two: { hero: 1.2, guardian: 1.15 },
  minus_one: { hero: 1.25, guardian: 1.25 },
  hard: { hero: 1.3, guardian: 1.25 },
};

const DEFENSE_FAMILIES = new Set([...defenseCatalog, "spiky_ball_tower", "crafted_defense"]);

function canTargetDefense(b: DocBuilding, damage?: Map<string, number>) {
  // Spiky Tower and Spell Tower have zero ordinary DPS. Use the building
  // category so they keep their defense priority on scanned and edited bases.
  if (b.family === "builder_hut" || b.family === "builder_s_hut" || b.family === "builders_hut") return b.level >= 2;
  // TH18 and TH19 Town Halls have no weapon and are never defenses.
  // TH17's Inferno Artillery is always active; TH12-16 activate once damaged.
  if (b.family === "town_hall") {
    return b.level === 17 || (b.level >= 12 && b.level <= 16 && (damage?.get(b.uid) || 0) > 0);
  }
  return DEFENSE_FAMILIES.has(b.family);
}

const closest = (buildings: DocBuilding[], x: number, y: number, range = Infinity) => {
  let target: DocBuilding | undefined;
  for (const b of buildings) {
    const d = distToBox(x, y, b);
    if (d < range) { range = d; target = b; }
  }
  return target;
};

const invalidQueenTargets = new Set(["hero_flag", "hero_banner", "guardian"]);
const QUEEN_RANGE = 5; // Archer Queen's attack_range is 500 hundredths of a tile.

export function isDestroyableBuilding(b: DocBuilding): boolean {
  return !isTrapFamily(b.family) && !invalidQueenTargets.has(b.family);
}

function giantArrowTarget(buildings: DocBuilding[], start: Vec, aim?: Vec) {
  const aimDx = (aim?.[0] ?? start[0]) - start[0], aimDy = (aim?.[1] ?? start[1]) - start[1];
  const aimLength = Math.hypot(aimDx, aimDy);
  let target: DocBuilding | undefined, bestAlignment = -Infinity, nearest = Infinity;
  for (const b of buildings) {
    if (invalidQueenTargets.has(b.family)) continue;
    const [x, y] = center(b);
    const dx = x - start[0], dy = y - start[1], length = Math.hypot(dx, dy);
    const half = (hitboxWidths[b.family] ?? Math.max(1, b.fp - 1)) / 2;
    const distance = Math.hypot(Math.max(0, Math.abs(dx) - half), Math.max(0, Math.abs(dy) - half));
    if (distance > QUEEN_RANGE || length < 1e-6) continue;
    // Tap follows the nearest reachable target. A drag picks the reachable
    // target whose actual shot best aligns with the requested direction.
    const alignment = aimLength <= 1e-6 ? 0 : (dx * aimDx + dy * aimDy) / (length * aimLength);
    if ((aimLength > 1e-6 && alignment <= 0) || alignment < bestAlignment) continue;
    if (alignment === bestAlignment && distance >= nearest) continue;
    target = b; bestAlignment = alignment; nearest = distance;
  }
  return target;
}

export function computeImpact(doc: Doc, items: PlanItem[], catalog: SpellInfo[], mode = "normal", guidesFrom = 0): Impact {
  const bySlug = new Map(catalog.map((s) => [s.slug, s]));
  // Exclude traps and non-structure markers (hero flags, guardian actors) so
  // spells, equipment bounces, and targeting lines never lock onto them.
  // Hidden Teslas remain destroyable manually (via the Destroy tool) if popped,
  // but stay excluded from automatic spell/equipment/unit targeting and AoE
  // damage because unrevealed Teslas are underground and immune in Clash of Clans.
  const structures = doc.buildings.filter(isDestroyableBuilding);
  const activeStructures = structures.filter((b) => b.family !== "hidden_tesla");
  const structureIds = new Set(structures.map((b) => b.uid));
  // Defending Heroes (hero_flag) and Guardians (guardian_shrine / TH18 town_hall) track
  // HP, death, and statuses independently of any host structure so damaging or destroying
  // the Guardian Shrine never kills the Guardian, and killing the Guardian leaves the Shrine intact.
  const defenderHosts = doc.buildings.filter((b) => Boolean(b.defender));
  const defenderHostIds = new Set(defenderHosts.map((b) => b.uid));
  const hpMult = DEFENDER_HP_MULT[mode] ?? DEFENDER_HP_MULT.normal;
  const targetZones = new Map<string, Map<string, { status: "hidden" | "overgrown"; covered: string[]; coveredDefenders: string[] }>>();
  const destroyedByStep = new Map<string, Set<string>>();
  const defenderDeadByStep = new Map<string, Set<string>>();
  for (const item of items) {
    if (item.kind === "destroy") {
      if (item.target === "defender") {
        if (!defenderHostIds.has(item.uid)) continue;
        let set = defenderDeadByStep.get(item.step);
        if (!set) { set = new Set(); defenderDeadByStep.set(item.step, set); }
        set.add(item.uid);
        continue;
      }
      if (!structureIds.has(item.uid)) continue;
      let set = destroyedByStep.get(item.step);
      if (!set) { set = new Set(); destroyedByStep.set(item.step, set); }
      set.add(item.uid);
      continue;
    }
    if (item.kind !== "spell" || item.showImpact === false || (item.slug !== "invisibility_spell" && item.slug !== "overgrowth_spell")) continue;
    const radius = bySlug.get(item.slug)?.radius_tiles ?? fallbackBySlug.get(item.slug)!.radius_tiles;
    const overgrowth = item.slug === "overgrowth_spell";
    let zones = targetZones.get(item.step);
    if (!zones) { zones = new Map(); targetZones.set(item.step, zones); }
    const covered = (overgrowth ? structures : activeStructures).filter((b) => {
      // Overgrowth touches a combat hitbox (and can entangle Hidden Teslas). Invisibility checks the building center.
      if (overgrowth) {
        if (b.family === "hero_flag" || b.family === "hero_banner") return false;
        return distToBox(item.x, item.y, b) <= radius;
      }
      const [x, y] = center(b);
      return Math.hypot(x - item.x, y - item.y) <= radius;
    });
    // Overgrowth only entangles buildings; Invisibility hides defending Heroes & Guardians too.
    const coveredDefenders = overgrowth
      ? []
      : defenderHosts.filter((b) => {
          const [x, y] = center(b);
          return Math.hypot(x - item.x, y - item.y) <= radius;
        }).map((b) => b.uid);
    zones.set(item.id, { status: overgrowth ? "overgrown" : "hidden", covered: covered.map((b) => b.uid), coveredDefenders });
  }
  const damage = new Map<string, number>(), hits = new Map<string, string[]>();
  const destroyed = new Set<string>(), manualDestroyed = new Set<string>(), destroyedWalls = new Set<string>();
  const defenderDamage = new Map<string, number>(), defenderDead = new Set<string>(), manualDefenderDead = new Set<string>();
  const defenderStatuses: Impact["defenderStatuses"] = new Map();
  const statuses: Impact["statuses"] = new Map(), lines: Impact["lines"] = [], casts: Impact["casts"] = new Map();
  const cones: Impact["cones"] = [], highlighted: Impact["highlighted"] = new Map(), wallTargets = new Set<string>();
  const quakes = new Map<string, number>(), wallQuakes = new Map<string, number>(), wallDamage = new Map<string, number>();
  const walls = Object.keys(doc.walls).map((key) => ({ key, pt: wcell(key).map((v) => v + .5) as Vec }));
  let step = "";
  for (let index = 0; index < items.length; index++) {
    const it = items[index];
    if (index === guidesFrom && guidesFrom > 0) {
      // Retain prior damage and destruction, while drawing only the active step / draft's guides.
      hits.clear(); lines.length = 0; casts.clear(); cones.length = 0; highlighted.clear(); wallTargets.clear();
    }
    if (step !== it.step) {
      // A section is the time boundary for temporary effects. Damage persists.
      statuses.clear();
      defenderStatuses.clear();
      step = it.step;
      // Apply manually marked destroyed buildings at the start of their step so
      // equipment (Spiky Ball, Fireball, Giant Arrow, Seeking Shield) and routes
      // in the same step immediately route around them regardless of drop order.
      for (const uid of destroyedByStep.get(step) || []) {
        destroyed.add(uid);
        manualDestroyed.add(uid);
        damage.set(uid, 1);
      }
      for (const uid of defenderDeadByStep.get(step) || []) {
        defenderDead.add(uid);
        manualDefenderDead.add(uid);
        defenderDamage.set(uid, 1);
      }
      // Both zones set up targeting for the step, regardless of marker order.
      for (const { status, covered, coveredDefenders } of targetZones.get(step)?.values() || []) {
        for (const uid of covered) {
          if (!destroyed.has(uid) && statuses.get(uid) !== "overgrown") statuses.set(uid, status);
        }
        if (status === "hidden") {
          for (const uid of coveredDefenders) {
            if (!defenderDead.has(uid)) defenderStatuses.set(uid, "hidden");
          }
        }
      }
    }
    if ((it.kind !== "spell" && it.kind !== "unit") || it.showImpact === false) continue;
    const zone = targetZones.get(step)?.get(it.id);
    if (zone) {
      const hitUids = [...new Set([
        ...zone.covered.filter((uid) => !destroyed.has(uid)),
        ...zone.coveredDefenders.filter((uid) => !defenderDead.has(uid)),
      ])];
      hits.set(it.id, hitUids);
      continue;
    }
    const all = activeStructures.filter((b) => !destroyed.has(b.uid));
    const visible = all.filter((b) => statuses.get(b.uid) !== "hidden" && statuses.get(b.uid) !== "overgrown");
    const aliveDefenders = defenderHosts.filter((b) => !defenderDead.has(b.uid));
    if (it.kind === "unit") {
      const slug = slugify(it.name);
      const start: Vec = [it.x, it.y];
      const hound = slug === "lava_hound" || slug === "ice_hound";
      if (hound || slug === "rocket_balloon" || slug === "royal_champion") {
        const defenses = hound ? visible.filter((b) => b.family === "air_defense") : visible.filter((b) => canTargetDefense(b, damage));
        const target = closest(defenses, ...start);
        if (target) {
          lines.push({ points: [start, center(target)], color: "#7cc7ff" });
          hits.set(it.id, [target.uid]);
          highlighted.set(target.uid, "#7cc7ff");
        }
      }
      if (slug === "wall_breaker" || slug === "super_wall_breaker" || slug === "wall_breaker_squad") {
        // Keep ruined footprints as routing obstacles for a conservative guide.
        // Destroyed buildings stay out of target selection, and breached walls
        // still open paths for later placements.
        const breach = wallBreakerRoute(doc, start, activeStructures, visible, destroyedWalls);
        if (breach) {
          lines.push({ points: breach.points, color: "#ffb15a", straight: true });
          wallTargets.add(breach.key);
        }
      }
      continue;
    }
    const baseInfo = bySlug.get(it.slug) || equipmentFallback(it.slug, mode) || fallbackBySlug.get(it.slug);
    if (!baseInfo || baseInfo.damage.unit === "dps_to_defending_units") continue;
    const info = resolveSpellInfo(baseInfo, it.level);
    const radius = info.radius_tiles || 0;
    const start: Vec = [it.x, it.y];
    let at = start;
    let targets: DocBuilding[];
    let defenderTargets: DocBuilding[] = [];
    if (it.slug === "fireball") {
      const target = closest(visible.filter((b) => b.family !== "town_hall" && canTargetDefense(b)), ...start);
      if (!target) continue;
      at = center(target);
      casts.set(it.id, at);
      lines.push({ points: [start, at], color: "#ff7a2e" });
    }
    if (it.slug === "revenge_deck") {
      // The Duke only reflects after taking a hit. Report possible attackers
      // here and leave damage to the combat simulation.
      const airThreats = threatSources(doc, start, "air", { destroyed, statuses, defenderDead, defenderStatuses });
      const counters = airThreats.filter((b) => {
        const [x, y] = center(b);
        return Math.hypot(x - it.x, y - it.y) <= radius;
      });
      for (const b of counters) highlighted.set(b.uid, SPELL_TINT.revenge_deck);
      hits.set(it.id, counters.map((b) => b.uid));
      continue;
    }
    if (it.slug === "flame_blower") {
      const target = closest(visible, ...start);
      const aim = it.aim || (target ? center(target) : [22, 22]);
      const direction = Math.atan2(aim[1] - it.y, aim[0] - it.x);
      const halfAngle = (info.cone_degrees || 60) * Math.PI / 360;
      cones.push({ from: start, direction, radius, halfAngle });
      const inCone = (b: DocBuilding) => {
        const [x, y] = center(b);
        const dx = x - it.x, dy = y - it.y, distance = Math.hypot(dx, dy);
        return distance <= radius && dx * Math.cos(direction) + dy * Math.sin(direction) >= distance * Math.cos(halfAngle);
      };
      targets = visible.filter(inCone);
      defenderTargets = aliveDefenders.filter((b) => defenderStatuses.get(b.uid) !== "hidden" && inCone(b));
      for (const b of targets) highlighted.set(b.uid, SPELL_TINT.flame_blower);
    } else if (isSweep(it.slug)) {
      let aim = it.aim || ([22, 22] as Vec);
      if (it.slug === "giant_arrow") {
        const target = giantArrowTarget(visible, start, it.aim);
        if (!target) continue;
        aim = center(target);
        highlighted.set(target.uid, "#f9cb65");
      }
      const dx = aim[0] - it.x, dy = aim[1] - it.y, distance = Math.hypot(dx, dy);
      const ux = distance ? dx / distance : 1, uy = distance ? dy / distance : 0;
      const limit = (p: number, u: number) => u === 0 ? Infinity : ((u > 0 ? 49 : -5) - p) / u;
      // Giant Arrow's old catalogue reach was its air-defense damage multiplier.
      // The projectile crosses the whole village, while Rocket Backpack has a travel cap.
      const maxTravel = it.slug === "giant_arrow" ? 400 : (info.reach_tiles || 71);
      const exit = Math.min(limit(it.x, ux), limit(it.y, uy));
      const reach = Math.min(maxTravel, exit > 0 ? exit : 54);
      const end: Vec = [it.x + ux * reach, it.y + uy * reach];
      lines.push({ points: [start, end], color: "#f9cb65" });
      targets = visible.filter((b) => {
        const [x, y] = center(b);
        const along = Math.max(0, Math.min(reach, (x - it.x) * ux + (y - it.y) * uy));
        return distToBox(it.x + ux * along, it.y + uy * along, b) <= radius;
      });
      defenderTargets = aliveDefenders.filter((b) => {
        if (defenderStatuses.get(b.uid) === "hidden") return false;
        const [x, y] = center(b);
        const along = Math.max(0, Math.min(reach, (x - it.x) * ux + (y - it.y) * uy));
        return Math.hypot(x - (it.x + ux * along), y - (it.y + uy * along)) <= radius;
      });
    } else if (it.slug === "seeking_shield") {
      const points = [start];
      const remaining = [...visible];
      targets = [];
      for (let i = 0; i < (info.damage.throws || 4); i++) {
        const [x, y] = points[points.length - 1];
        let next: DocBuilding | undefined, nearest = Infinity;
        // The first flight measures the building's hitbox. Later bounces
        // measure from the prior impact to the next building's center.
        for (const b of remaining) {
          const [bx, by] = center(b);
          const distance = i === 0 ? distToBox(x, y, b) : Math.hypot(bx - x, by - y);
          if (distance > radius) continue;
          const defense = canTargetDefense(b, damage);
          const chosenDefense = next ? canTargetDefense(next, damage) : false;
          if (!next || (defense && !chosenDefense) || (defense === chosenDefense && distance < nearest)) {
            next = b; nearest = distance;
          }
        }
        if (!next) break;
        remaining.splice(remaining.indexOf(next), 1);
        targets.push(next);
        points.push(center(next));
        highlighted.set(next.uid, SPELL_TINT.seeking_shield);
      }
      if (points.length > 1) lines.push({ points, color: SPELL_TINT.seeking_shield, numbered: true });
    } else if (it.slug === "spiky_ball") {
      const points = [start];
      const remaining = [...visible];
      targets = [];
      for (let i = 0; i < (info.damage.throws || 1); i++) {
        const previous = points[points.length - 1];
        const target = closest(remaining, ...previous, radius);
        if (!target) break;
        remaining.splice(remaining.indexOf(target), 1);
        targets.push(target);
        points.push(center(target));
      }
      if (points.length > 1) lines.push({ points, color: "#f9cb65" });
    } else if (it.slug === "rocket_spear") {
      const target = closest(visible.filter((b) => canTargetDefense(b, damage)), ...start, radius);
      targets = [];
      if (target) lines.push({ points: [start, center(target)], color: "#f9cb65" });
    } else {
      const pool = it.slug === "freeze_spell" ? structures.filter((b) => !destroyed.has(b.uid)) : all;
      targets = pool.filter((b) => distToBox(...at, b, it.slug === "fireball") <= radius);
      if (it.slug === "freeze_spell" || DEFENDER_DAMAGING_SLUGS.has(it.slug)) {
        defenderTargets = aliveDefenders.filter((b) => {
          const [x, y] = center(b);
          return Math.hypot(x - at[0], y - at[1]) <= radius;
        });
      }
    }
    const freeze = it.slug === "freeze_spell";
    const castsCount = isEquipmentSlug(it.slug) ? 1 : Math.max(1, Math.min(99, Math.round(it.count ?? 1)));
    const hitIds: string[] = [];
    for (const b of targets) {
      if (freeze) {
        if (b.family === "spiky_tower" || b.family === "spiky_ball_tower") continue;
        if (!statuses.has(b.uid)) statuses.set(b.uid, "frozen");
        hitIds.push(b.uid);
        continue;
      }
      if (!b.stats?.hp || info.damage.type === "none" || statuses.get(b.uid) === "overgrown") continue;
      if (it.slug === "lightning_spell" && ZAP_IMMUNE.has(b.family)) continue;
      if (it.slug === "earthquake_spell" && STORAGE_FAMILIES.has(b.family)) continue;
      let total = damage.get(b.uid) || 0;
      for (let castIdx = 0; castIdx < castsCount; castIdx++) {
        let delta = info.damage.value / b.stats.hp;
        if (it.slug === "giant_arrow" && b.family === "air_defense") delta *= info.damage.air_defense_multiplier || 1;
        if (info.damage.type === "percent_max_hp") {
          const n = quakes.get(b.uid) || 0;
          quakes.set(b.uid, n + 1);
          delta = (info.damage.value > 1 ? info.damage.value / 100 : info.damage.value) / (2 * n + 1);
        }
        total += delta;
      }
      damage.set(b.uid, total);
      if (total >= .999) destroyed.add(b.uid);
      hitIds.push(b.uid);
    }
    // Apply spell effects and flat damage to defending Heroes & Guardians separately from host structures.
    for (const b of defenderTargets) {
      if (freeze) {
        if (!defenderStatuses.has(b.uid)) defenderStatuses.set(b.uid, "frozen");
        if (!hitIds.includes(b.uid)) hitIds.push(b.uid);
        continue;
      }
      const d = b.defender;
      if (!d?.hp || info.damage.type !== "flat" || !DEFENDER_DAMAGING_SLUGS.has(it.slug)) continue;
      const mult = d.damage_kind === "guardian" ? hpMult.guardian : hpMult.hero;
      const maxHp = d.hp * mult;
      if (maxHp <= 0) continue;
      const total = (defenderDamage.get(b.uid) || 0) + (info.damage.value * castsCount) / maxHp;
      defenderDamage.set(b.uid, total);
      if (total >= .999) defenderDead.add(b.uid);
      if (!hitIds.includes(b.uid)) hitIds.push(b.uid);
    }
    hits.set(it.id, hitIds);
    if (it.slug === "earthquake_spell" || it.slug === "fireball") {
      for (const { key, pt } of walls) {
        if (Math.hypot(pt[0] - at[0], pt[1] - at[1]) > radius) continue;
        if (destroyedWalls.has(key)) continue;
        let fraction = wallDamage.get(key) || 0;
        for (let castIdx = 0; castIdx < castsCount && fraction < 1; castIdx++) {
          if (it.slug === "fireball" && info.affects_walls) {
            fraction += info.damage.value / (doc.walls[key] >= 20 ? 16000 : 14500);
          } else if (it.slug === "earthquake_spell") {
            const count = (wallQuakes.get(key) || 0) + 1;
            wallQuakes.set(key, count);
            const perCast = info.damage.value > 1 ? info.damage.value / 100 : info.damage.value;
            fraction += perCast / count + .05 * (count - 1) ** 2;
            if (count >= 4) fraction = 1;
          }
        }
        wallDamage.set(key, fraction);
        if (fraction >= 1) destroyedWalls.add(key);
      }
    }
  }
  if (guidesFrom > 0 && guidesFrom >= items.length) {
    // Active step has no items yet while hiding previous steps: keep cumulative
    // destruction/damage, but clear previous-step temporary statuses and guides.
    statuses.clear(); defenderStatuses.clear(); hits.clear(); lines.length = 0; casts.clear(); cones.length = 0; highlighted.clear(); wallTargets.clear();
  }
  return { damage, destroyed, manualDestroyed, defenderDamage, defenderDead, manualDefenderDead, defenderStatuses, hits, destroyedWalls, statuses, lines, casts, cones, highlighted, wallTargets };
}

/** Items visible at a step: everything from earlier steps plus this one (plans read as a sequence). */
export function itemsUpTo(plan: Plan, stepId: string | null): PlanItem[] {
  const steps = orderedSteps(plan);
  const limit = stepId ? (plan.steps[stepId]?.order ?? Infinity) : Infinity;
  const allowed = new Set(steps.filter((s) => s.order <= limit).map((s) => s.id));
  return Object.values(plan.items).filter((i) => allowed.has(i.step))
    .sort((a, b) => plan.steps[a.step].order - plan.steps[b.step].order);
}

export function threatSources(
  doc: Doc,
  point: Vec,
  plane: "ground" | "air",
  impact: Pick<Impact, "destroyed" | "statuses" | "defenderDead" | "defenderStatuses"> | null,
) {
  return doc.buildings.filter((b) => {
    const buildingDestroyed = impact?.destroyed.has(b.uid);
    const status = impact?.statuses.get(b.uid);
    const defender = b.defender && !impact?.defenderDead?.has(b.uid) ? b.defender : undefined;
    const defenderStatus = impact?.defenderStatuses?.get(b.uid);
    // The Guardian (or Hero) is a separate unit: destroying or overgrowing the shrine only affects the building.
    const activeDefender = defender && defenderStatus !== "frozen" ? defender : undefined;
    const activeBuilding = !buildingDestroyed && status !== "overgrown" && status !== "frozen" ? b.stats : undefined;
    if (!activeDefender && !activeBuilding) return false;
    const [x, y] = center(b);
    const dx = point[0] - x, dy = point[1] - y, distance = Math.hypot(dx, dy);
    const defenderHits = Boolean(
      activeDefender &&
      activeDefender.dps > 0 &&
      (plane === "air" ? activeDefender.air : activeDefender.ground) &&
      distance <= activeDefender.engage_range,
    );
    const buildingHits = Boolean(
      activeBuilding &&
      activeBuilding.dps > 0 &&
      (plane === "air" ? activeBuilding.air : activeBuilding.ground) &&
      distance <= (activeBuilding.range || 0) &&
      distance >= (activeBuilding.minimum || 0) &&
      (!activeBuilding.cone_degrees ||
        Math.cos(activeBuilding.heading || 0) * dx + Math.sin(activeBuilding.heading || 0) * dy
          >= distance * Math.cos(activeBuilding.cone_degrees * Math.PI / 360)),
    );
    return defenderHits || buildingHits;
  }).sort((a, b) => (b.defender?.dps || b.stats?.dps || 0) - (a.defender?.dps || a.stats?.dps || 0));
}
