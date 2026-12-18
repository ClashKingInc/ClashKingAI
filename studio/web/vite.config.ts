import { localApi } from "./server/api";
import { defineConfig, searchForWorkspaceRoot, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const defenseCatalogId = "virtual:studio-defense-catalog";
const armyCatalogId = "virtual:studio-army-catalog";
const mapArtId = "virtual:studio-map-art";

const generatedCatalogPath = fileURLToPath(new URL("../generated/studio-catalog.json", import.meta.url));
const spriteIndexPath = fileURLToPath(new URL("../generated/sprite-index.json", import.meta.url));
const spritePack = fileURLToPath(new URL("../../asset_pack/", import.meta.url));
const spellFactoryArtPath = fileURLToPath(new URL("./src/map/spell-factory-level-10.png", import.meta.url));

function studioCatalogPlugin(): Plugin {
  return {
    name: "studio-static-catalog",
    resolveId(id: string) {
      if (id === armyCatalogId || id === defenseCatalogId) return "\0" + id;
    },
    load(id: string) {
      if (id !== "\0" + defenseCatalogId && id !== "\0" + armyCatalogId) return;
      this.addWatchFile(generatedCatalogPath);
      const catalog = JSON.parse(readFileSync(generatedCatalogPath, "utf8")) as {
        defenseCatalog: {
          families: string[];
          spellTowerModes: { level: number; mode: string }[];
          superchargeLevels: Record<string, { townHall: number; max: number }>;
          hitboxWidths: Record<string, number>;
        };
        armyCatalog: unknown[];
      };
      if (id === "\0" + defenseCatalogId) {
        const d = catalog.defenseCatalog;
        return (
          "export default " +
          JSON.stringify(d.families) +
          "; export const spellTowerModes = " +
          JSON.stringify(d.spellTowerModes) +
          "; export const superchargeLevels = " +
          JSON.stringify(d.superchargeLevels) +
          "; export const hitboxWidths = " +
          JSON.stringify(d.hitboxWidths)
        );
      }
      return "export default " + JSON.stringify(catalog.armyCatalog);
    },
  };
}

function mapArtwork(): Plugin {
  return {
    name: "studio-map-art",
    resolveId(id) {
      if (id === mapArtId) return "\0" + id;
    },
    load(id) {
      if (id !== "\0" + mapArtId) return;
      const file = join(spritePack, "manifest.json");
      this.addWatchFile(file);
      type MapSprite = {
        class_name: string;
        export_name: string;
        level: number;
        path: string;
        tile_ground_anchor: [number, number];
        mode?: string;
        turret_angle_deg?: number;
        heading_bin?: number;
        legacy_actor_components?: object;
        gearup_visible?: boolean;
      };
      const pack = JSON.parse(readFileSync(file, "utf8")) as {
        buildings: MapSprite[];
        wall_composites: (MapSprite & { base_export_name: string })[];
      };
      const sources = new Map<string, string>();
      const source = (row: MapSprite) => {
        const path = join(spritePack, row.path);
        if (!sources.has(path)) sources.set(path, "art" + sources.size);
        return sources.get(path);
      };
      const reference = (row: MapSprite) =>
        `{ url: ${source(row)}, anchor: ${JSON.stringify(row.tile_ground_anchor)} }`;
      const entries = pack.buildings.flatMap((row) => {
        if (row.class_name !== "wall" || !/^defense_wall_lvl\d+(?:_[123])?$/.test(row.export_name)) return [];
        const suffix = row.export_name.slice(`defense_wall_lvl${row.level}`.length);
        const variants = pack.wall_composites.filter(
          (part) => part.level === row.level && part.base_export_name === row.export_name,
        );
        return [
          `{ level: ${row.level}, suffix: ${JSON.stringify(suffix)}, base: ${reference(row)}, variants: [${variants.map(reference)}] }`,
        ];
      });
      const spellFactoryName = "spellFactoryLevel10";
      sources.set(spellFactoryArtPath, spellFactoryName);
      sources.set(spriteIndexPath, "spriteIndexAssetUrl");
      const spellFactoryArt = `{ url: ${spellFactoryName}, anchor: [70, 87] }`;
      const spellTowers = pack.buildings
        .filter((row) => row.class_name === "spell_tower" && row.mode)
        .map((row) => `${JSON.stringify(row.level + "/" + row.mode)}: ${source(row)}`);
      const outwardLevels = new Set<string>();
      const angles = new Map<string, Set<number>>();
      for (const row of pack.buildings) {
        const key = `${row.class_name}/${row.level}${row.gearup_visible ? "/gearup" : ""}`;
        if (row.legacy_actor_components) outwardLevels.add(key);
        if (row.heading_bin != null || row.turret_angle_deg == null) continue;
        const variants = angles.get(key) ?? new Set<number>();
        variants.add(row.turret_angle_deg);
        angles.set(key, variants);
        if (variants.size > 1) outwardLevels.add(key);
      }
      const imports = Array.from(
        sources,
        ([path, name]) => `import ${name} from ${JSON.stringify(path + "?url&no-inline")};`,
      );
      return (
        imports.join("\n") +
        `\nexport default [${entries}]; export const spellTowerArt = { ${spellTowers} }; export const spellFactory10Art = ${spellFactoryArt}; export const outwardLevels = ${JSON.stringify([...outwardLevels])}; export const spriteIndexUrl = spriteIndexAssetUrl;`
      );
    },
  };
}

export default defineConfig({
  plugins: [localApi, react(), studioCatalogPlugin(), mapArtwork()],
  build: { outDir: "../dist", emptyOutDir: true, target: "es2020" },
  server: {
    host: "127.0.0.1", strictPort: true, cors: false,
    port: 5180,
    fs: { allow: [searchForWorkspaceRoot(dirname(fileURLToPath(import.meta.url))), spritePack, join(spritePack, "../studio/generated")] },
  },
});
