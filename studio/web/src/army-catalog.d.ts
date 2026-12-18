declare module "virtual:studio-army-catalog" {
  export type ArmyGroup = "troops" | "heroes" | "pets" | "spells" | "equipment";
  export type TroopSection = "normal" | "squads" | "sieges" | "super";
  const catalog: { name: string; slug: string; group: ArmyGroup; art: string; troopSection?: TroopSection; radiusTiles?: number }[];
  export default catalog;
}

declare module "virtual:studio-defense-catalog" {
  const families: string[];
  export const hitboxWidths: Record<string, number | undefined>;
  export const spellTowerModes: { level: number; mode: string }[];
  export const superchargeLevels: Record<string, { townHall: number; max: number } | undefined>;
  export default families;
}

declare module "virtual:studio-map-art" {
  export const outwardLevels: string[];
  export const spellTowerArt: Record<string, string | undefined>;
  type WallSource = { url: string; anchor: [number, number] };
  export const spellFactory10Art: WallSource;
  export const spriteIndexUrl: string;
  const art: { level: number; suffix: string; base: WallSource; variants: WallSource[] }[];
  export default art;
}
