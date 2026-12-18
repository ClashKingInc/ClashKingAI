import type { Approach, Vec } from "./api";
import { iconFor, slugify } from "./assets";
import type { PlanItem } from "./plan";

const HERO_ALIASES: [RegExp, string][] = [[/queen/i, "Archer Queen"], [/duke/i, "Dragon Duke"], [/king/i, "Barbarian King"], [/warden/i, "Grand Warden"], [/champion|\bRC\b/i, "Royal Champion"], [/prince/i, "Minion Prince"]];
const SPELL_ALIASES: [RegExp, string, string][] = [[/quake/i, "earthquake_spell", "Earthquake Spell"], [/fireball/i, "fireball", "Fireball"], [/invis/i, "invisibility_spell", "Invisibility Spell"], [/lightning/i, "lightning_spell", "Lightning Spell"], [/rage/i, "rage_spell", "Rage Spell"], [/freeze/i, "freeze_spell", "Freeze Spell"]];

/** Use the same placements for a read-only preview and for adding a section. */
export function ideaItems(idea: Approach, stepId: string, id: (index: number) => string): PlanItem[] {
  const colors = idea.line_colors || ["#e8a524", "#38bdf8", "#c084fc"];
  const items: PlanItem[] = [];
  const add = (item: PlanItem) => items.push(item);
  const uid = () => id(items.length);
  const fireballLaunch = idea.kind === "fireball" ? idea.lines?.[0]?.[0] : undefined;
  if (!fireballLaunch) (idea.lines || []).forEach((line, i) => {
    if (line.length < 2) return;
    if (idea.kind === "arrow_combo" && i < 2) {
      const [x, y] = line[0];
      add({ id: uid(), step: stepId, kind: "spell", x, y, aim: line[line.length - 1],
        slug: i === 0 ? "giant_arrow" : "rocket_backpack", name: i === 0 ? "Giant Arrow" : "Rocket Backpack" });
    } else add({
      id: uid(), step: stepId, kind: "arrow", pts: line.map(([x, y]) => [x, y] as Vec),
      color: colors[i % colors.length], straight: idea.kind === "rc_charge",
    });
  });
  const markers = idea.markers || (idea.points || []).map((xy) => ({ xy, label: idea.requires?.[0] || "Deploy" }));
  // Fireball approaches encode the landing point separately from the Warden's
  // launch. Hiding the nearer defenses must happen before the cast is resolved.
  const castOrder = fireballLaunch
    ? [...markers.filter((marker) => !/fireball/i.test(marker.label)), ...markers.filter((marker) => /fireball/i.test(marker.label))]
    : markers;
  for (const m of castOrder) {
    const [x, y] = m.xy;
    if (/fireball/i.test(m.label)) {
      const [launchX, launchY] = fireballLaunch || m.xy;
      add({ id: uid(), step: stepId, kind: "spell", slug: "fireball", name: "Fireball", x: launchX, y: launchY });
      const qMatch = m.label.match(/(\d+)\s*q/i);
      const qCount = qMatch ? Math.min(4, parseInt(qMatch[1], 10)) : 0;
      for (let k = 0; k < qCount; k++) add({ id: uid(), step: stepId, kind: "spell", slug: "earthquake_spell", name: "Earthquake Spell", x: x + (k ? 0.12 : -0.12), y });
      continue;
    }
    const equipment = /^(Seeking Shield|Flame Blower|Spiky Ball|Revenge Deck)$/i.test(m.label);
    if (equipment) {
      add({ id: uid(), step: stepId, kind: "spell", slug: slugify(m.label), name: m.label, x, y });
      continue;
    }
    const spell = SPELL_ALIASES.find(([re]) => re.test(m.label));
    if (spell) {
      // "Invis 2" is the 2nd single invis drop, whereas "3 Quakes" stacks 3 spells on one tile.
      const stackMatch = m.label.match(/^(\d+)\s+/);
      const n = stackMatch ? Math.max(1, Math.min(8, parseInt(stackMatch[1], 10))) : 1;
      for (let k = 0; k < n; k++) add({ id: uid(), step: stepId, kind: "spell", slug: spell[1], name: spell[2], x: x + (k ? (k % 2 ? 0.08 : -0.08) : 0), y });
      continue;
    }
    const hero = HERO_ALIASES.find(([re]) => re.test(m.label));
    const name = hero ? hero[1] : m.label;
    const art = iconFor(name);
    if (hero || (art && !/release|tile|target/i.test(m.label))) add({ id: uid(), step: stepId, kind: "unit", name, art: art || "", x, y, count: 1 });
    else add({ id: uid(), step: stepId, kind: "text", x, y, text: m.label, color: "#ffcf94" });
  }
  return items;
}
