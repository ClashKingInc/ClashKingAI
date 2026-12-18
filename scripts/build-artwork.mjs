import { readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pack = fileURLToPath(new URL("../asset_pack/", import.meta.url));
const generated = fileURLToPath(new URL("../studio/generated/", import.meta.url));
const read = name => JSON.parse(readFileSync(join(generated, name), "utf8"));
const manifest = read("artwork.json");
const files = new Set(read("icons.json").map(path => "art/" + path));

// Check all variants, including wall composites and effects resolved outside the index.
function collect(value) {
  if (typeof value === "string" && value.startsWith("sprites/")) files.add(value);
  if (value && typeof value === "object") Object.values(value).forEach(collect);
}
collect(manifest);
for (const file of files) {
  const stat = statSync(join(pack, file), { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw new Error("Missing artwork: " + file);
}

const sceneries = (manifest.full_sceneries || []).map((s) => ({
  name: s.name,
  display_name: s.display_name || s.name,
  home_type: s.home_type || "home",
  foundation_key: s.foundation_key || "grass",
  path: s.path,
  size: s.size,
  anchor: s.name === "background_war" ? [s.anchor[0], s.anchor[1] + 10] : s.anchor,
  render_scale: s.render_scale,
}));

const foundations = {};
for (const [fk, pads] of Object.entries(manifest.building_foundations || {})) {
  foundations[fk] = {};
  for (const [fp, rec] of Object.entries(pads || {})) {
    foundations[fk][fp] = { path: rec.path, anchor: rec.tile_ground_anchor };
  }
}

const buildingSprites = {};
for (const r of manifest.buildings || []) {
  if (r.class_name === "wall") continue; // walls are already bundled in Vite virtual:studio-map-art
  const key = `${r.class_name}/${r.level}`;
  if (!buildingSprites[key]) buildingSprites[key] = [];
  const entry = {
    path: r.camp_body_component?.path || r.path,
    anchor: r.camp_body_component
      ? [r.camp_body_component.origin[0], r.camp_body_component.origin[1] + (r.footprint || 4) * 21]
      : r.tile_ground_anchor,
  };
  if (r.mode) entry.mode = r.mode;
  if (r.heading_bin != null) entry.heading = r.heading_bin;
  else if (r.turret_angle_deg != null) entry.heading = Math.round(((r.turret_angle_deg % 360) + 360) % 360 / 45) % 8;
  if (r.hero) entry.hero = r.hero;
  if (r.guardian && r.guardian !== "none") entry.guardian = r.guardian;
  if (r.crafted_defense && r.crafted_defense !== "none") entry.crafted = r.crafted_defense;
  if (r.visual_tier != null) entry.tier = r.visual_tier;
  if (r.th_variant && r.th_variant !== "none") entry.variant = r.th_variant;
  if (r.gearup_visible) entry.gearup = true;
  if ((r.class_name === "town_hall" || r.class_name === "guardian_shrine") && Array.isArray(r.sc_origin)) {
    entry.scOrigin = r.sc_origin;
  }
  buildingSprites[key].push(entry);
}

// Scale mounted guardians relative to the median Town Hall 18 width.
const readPngWidth = (relPath) => {
  try {
    const buf = readFileSync(join(pack, relPath));
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) return buf.readUInt32BE(16);
  } catch {
    // Fall back to default TH18 width when PNG isn't unpacked locally.
  }
  return null;
};
const median = (arr) => {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const th18Widths = (manifest.buildings || [])
  .filter((r) => r.class_name === "town_hall" && r.level === 18 && r.path)
  .map((r) => readPngWidth(r.path))
  .filter((w) => typeof w === "number" && w > 0);
const refTh18Width = th18Widths.length ? median(th18Widths) : 213;
const guardianWidths = (manifest.guardians || [])
  .filter((g) => Array.isArray(g.size) && g.size[0] > 0)
  .map((g) => g.size[0] * ((g.native_game_scale_percent ?? 130) / 130));
const guardianModelScale = (0.55 * refTh18Width) / (guardianWidths.length ? median(guardianWidths) : 120);
const guardianSprites = {};
for (const g of manifest.guardians || []) {
  if (!g.guardian || guardianSprites[g.guardian] || !g.path || !g.visual_origin) continue;
  const gScale = guardianModelScale * ((g.native_game_scale_percent ?? 130) / 130);
  guardianSprites[g.guardian] = {
    path: g.path,
    origin: [g.visual_origin.x, g.visual_origin.y],
    scale: Number(gScale.toFixed(4)),
  };
}

const trapSprites = {};
for (const t of manifest.traps || []) {
  const m = /_level_(\d+)$/.exec(t.name || "");
  const level = m ? Number(m[1]) : 1;
  if (!trapSprites[t.trap_type]) trapSprites[t.trap_type] = [];
  trapSprites[t.trap_type].push({ level, path: t.path, anchor: t.tile_ground_anchor, fp: t.footprint || 1 });
}
for (const arr of Object.values(trapSprites)) arr.sort((a, b) => a.level - b.level);

const spriteIndex = {
  sceneries: Object.fromEntries(sceneries.map((s) => [s.name, { path: s.path, size: s.size, anchor: s.anchor, scale: s.render_scale, foundation: s.foundation_key }])),
  foundations,
  buildings: buildingSprites,
  traps: trapSprites,
  guardians: guardianSprites,
};

writeFileSync(join(generated, "sceneries.json"), JSON.stringify(sceneries));
writeFileSync(join(generated, "sprite-index.json"), JSON.stringify(spriteIndex));
console.log("Rebuilt the sprite index and checked", files.size, "local files.");
