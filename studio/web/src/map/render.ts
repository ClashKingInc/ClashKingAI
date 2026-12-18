import catalogue from "virtual:studio-army-catalog";
import { buildingArtwork, spellFactorySprite, spriteKey } from "./kit";
import type { Approach, SourceInfo, Vec } from "../api";
import { CDN, display, iconFor, isTrapFamily, slugify } from "../assets";
import { type BuildingSwap, type Doc, type DocBuilding, type Selection, isGuardianHost, isHeroPost, wcell, center } from "../edit";
import { type Impact, type PlanItem, isEquipmentSlug, isPointSpell, SPELL_TINT, usesTargetGuide } from "../plan";
import type { Peer } from "../store";
import type { Camera } from "./camera";
import type { DeploymentEdge } from "./deployment";
import { type CatalogSprite, type LoadedKit, type SuperchargeArt, type SuperchargeLayer, type WallLevelArt, wallSprite } from "./kit";
import { clampFxFootprint, getBuildingRubble, getFreezeFx, getInvisFx, getOvergrowthFx, getWallRubble, type FreezeFx, type FxSheet, type FxSprite, type InvisFx } from "./fx";

// ---------- image cache for icons drawn on the canvas ----------
const images = new Map<string, HTMLImageElement | "loading" | "error">();
export const repaintHook: { fn: () => void } = { fn: () => {} };
export function icon(url: string | null | undefined): HTMLImageElement | null {
  if (!url) return null;
  const hit = images.get(url);
  if (hit instanceof HTMLImageElement) return hit;
  if (hit) return null;
  images.set(url, "loading");
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => { images.set(url, img); repaintHook.fn(); };
  img.onerror = () => images.set(url, "error");
  img.src = url;
  return null;
}

export interface FreezeSpot {
  gx: number;
  gy: number;
  /** Deterministic hash for picking frost_star / crystal variant & size without flicker. */
  hash: number;
  /** 0..1 expand / un-expand animation progress for this fixed world-space ground spot. */
  progress: number;
}

export interface RenderInput {
  doc: Doc;
  kit: LoadedKit | null;
  catalog: Map<string, CatalogSprite | null>;
  wallCatalog: Map<number, WallLevelArt | null>;
  superchargeArt: SuperchargeArt | null;
  reducedMotion: boolean;
  sel: Selection;
  ghost: { dx: number; dy: number; bad: Set<string>; swap?: BuildingSwap } | null;
  editing: boolean;
  coverage: Float32Array | null;
  coverageTint: "ground" | "air";
  heat: number[] | null;
  deployment: DeploymentEdge[] | null;
  priorImpact?: Impact | null;
  ranges: "all" | "selected" | null;
  compare: { img: HTMLImageElement; source: SourceInfo; opacity: number } | null;
  items: PlanItem[];
  impact: Impact | null;
  playT: number | null; // seconds into playback; null = static
  stepStart: Map<string, number>; // step id → playback start (s)
  selectedItem: string | null;
  linkedUnitId?: string | null;
  idea: Approach | null;
  marquee: [number, number, number, number] | null;
  buildingPreview: DocBuilding | null;
  buildingPreviewBlocked: boolean;
  deployTile?: { cell: Vec; blocked: boolean } | null;
  brush: Vec | null;
  brushColor: string;
  now: number;
  dimBuildings?: Set<string>;
  overgrowthAnim?: Map<string, number>;
  freezeZones?: { id: string; x: number; y: number; r: number; progress: number }[];
  freezeSpots?: FreezeSpot[];
  spellRadius: (slug: string, level?: number) => number;
  spellMaxLevel?: (slug: string) => number | null;
  thCenter: Vec | null;
}

const TAU = Math.PI * 2;
const ease = (t: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3);
const spring = (t: number) => { t = Math.min(1, Math.max(0, t)); return 1 + 2.2 * Math.pow(t - 1, 3) + 1.2 * Math.pow(t - 1, 2); };

function diamond(ctx: CanvasRenderingContext2D, cam: Camera, x: number, y: number, w: number, h = w) {
  const a = cam.toScreen(x, y), b = cam.toScreen(x + w, y), c = cam.toScreen(x + w, y + h), d = cam.toScreen(x, y + h);
  ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.lineTo(c[0], c[1]); ctx.lineTo(d[0], d[1]); ctx.closePath();
}
function gridEllipse(ctx: CanvasRenderingContext2D, cam: Camera, cx: number, cy: number, r: number, a0 = 0, a1 = TAU, inner = 0) {
  ctx.beginPath();
  const n = 56;
  for (let i = 0; i <= n; i++) { const a = a0 + (a1 - a0) * i / n; const [px, py] = cam.toScreen(cx + Math.cos(a) * r, cy + Math.sin(a) * r); i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); }
  if (inner > 0 || a1 - a0 < TAU - 1e-6) {
    for (let i = n; i >= 0; i--) { const a = a0 + (a1 - a0) * i / n; const [px, py] = cam.toScreen(cx + Math.cos(a) * inner, cy + Math.sin(a) * inner); ctx.lineTo(px, py); }
  }
  ctx.closePath();
}
function heatColor(q: number, alpha: number) {
  const stops = [[90, 59, 179], [159, 66, 176], [235, 96, 95], [255, 216, 137]];
  const a = Math.min(2.999, Math.max(0, q * 3)), i = Math.floor(a), f = a - i;
  return `rgba(${stops[i].map((n, j) => Math.round(n + (stops[i + 1][j] - n) * f)).join(",")},${alpha})`;
}

export function buildingSprite(catalog: Map<string, CatalogSprite | null>, b: DocBuilding, turn: number, thCenter: Vec | null) {
  return catalog.get(spriteKey(b, turn, thCenter)) ?? null;
}

/** Fallback when no native sprite exists yet: a soft footprint tile with the building or trap CDN artwork. */
function drawFallbackBuilding(ctx: CanvasRenderingContext2D, cam: Camera, b: DocBuilding) {
  const trap = isTrapFamily(b.family);
  diamond(ctx, cam, b.x + 0.12, b.y + 0.12, b.fp - 0.24);
  ctx.fillStyle = trap ? "rgba(232,165,36,.16)" : "rgba(30,32,38,.85)";
  ctx.fill();
  ctx.save();
  if (trap) ctx.setLineDash([4, 3]);
  ctx.strokeStyle = trap ? "rgba(232,165,36,.72)" : "rgba(255,255,255,.18)";
  ctx.lineWidth = trap ? 1.4 : 1;
  ctx.stroke();
  ctx.restore();
  const img = icon(buildingArtwork(b.family, b.level, b.attributes.mode?.value));
  const [cx, cy] = cam.toScreen(b.x + b.fp / 2, b.y + b.fp / 2);
  const size = b.fp * cam.step[0] * cam.scale * (trap ? 1.05 : 1.15);
  if (img) {
    // Preserve the CDN image's natural aspect ratio so non-square fallback buildings never squish.
    const aspect = img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : 1;
    const w = aspect >= 1 ? size : size * aspect;
    const h = aspect >= 1 ? size / aspect : size;
    ctx.drawImage(img, cx - w / 2, cy - h * (trap ? 0.65 : 0.78), w, h);
  }
}

type ChargeMarker = { x: number; y: number; scale: number };
export type CachedBoard = { image: HTMLCanvasElement; foreground?: HTMLCanvasElement; charges: ChargeMarker[] };

function drawSupercharges(ctx: CanvasRenderingContext2D, layer: SuperchargeLayer, charges: ChargeMarker[], time: number) {
  const frame = Math.floor(Math.max(0, time) * 24 / 1000) % layer.count;
  const [ax, ay] = layer.anchor, [w, h] = layer.size;
  const sx = (frame % layer.columns) * w, sy = Math.floor(frame / layer.columns) * h;
  for (const { x, y, scale } of charges) {
    ctx.drawImage(layer.sheet, sx, sy, w, h, x - ax * scale, y - ay * scale, w * scale, h * scale);
  }
}

export function drawBoard(ctx: CanvasRenderingContext2D, cam: Camera, R: RenderInput, foreground?: CanvasRenderingContext2D): ChargeMarker[] {
  const { kit, doc } = R;
  const k = cam.scale;
  ctx.setTransform(cam.dpr, 0, 0, cam.dpr, 0, 0);
  ctx.clearRect(0, 0, cam.w, cam.h);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  // 1. Terrain
  const [cx, cy] = cam.center;
  if (kit?.background) {
    // Pair the background image with its own kit.scene.origin so switching between
    // differently sized sceneries never misaligns the old image for a frame.
    const [ax, ay] = kit.scene.origin;
    ctx.drawImage(kit.background, cx - ax * k, cy - ay * k, kit.background.naturalWidth * k, kit.background.naturalHeight * k);
  } else {
    diamond(ctx, cam, 0, 0, 44);
    const g = ctx.createLinearGradient(0, cy - 300, 0, cy + 300);
    g.addColorStop(0, "#2f4a2a"); g.addColorStop(1, "#22381f");
    ctx.fillStyle = g; ctx.fill();
  }

  // 2. Edit grid
  if (R.editing) {
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,.07)"; ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= 44; i++) {
      let p = cam.toScreen(i, 0), q = cam.toScreen(i, 44); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]);
      p = cam.toScreen(0, i); q = cam.toScreen(44, i); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]);
    }
    ctx.stroke();
    diamond(ctx, cam, 0, 0, 44); ctx.strokeStyle = "rgba(255,255,255,.22)"; ctx.stroke();
    ctx.restore();
  }

  // 3. Coverage / heat tiles
  const tiles = R.heat || R.coverage;
  if (tiles) {
    const nz = Array.from(tiles).filter((v) => v > 0).sort((a, b) => a - b);
    const high = nz[Math.floor(nz.length * 0.96)] || 1;
    for (let i = 0; i < 1936; i++) {
      const v = tiles[i];
      if (v <= 0) continue;
      const q = Math.sqrt(Math.min(1, v / high));
      diamond(ctx, cam, Math.floor(i / 44), i % 44, 1);
      ctx.fillStyle = heatColor(q, 0.1 + 0.6 * q); ctx.fill();
    }
  }

  const selB = new Set(R.sel.b), selW = new Set(R.sel.w);
  const ghost = R.ghost;
  const swap = ghost?.swap;
  const dragDx = swap?.dx ?? ghost?.dx ?? 0, dragDy = swap?.dy ?? ghost?.dy ?? 0;
  const dragDirection = (uid: string) => swap?.target === uid ? -1 : selB.has(uid) ? 1 : 0;

  // 4. Foundation pads
  if (kit) {
    const padScale = (cam.step[0] / 28) * k;
    for (const b of doc.buildings) {
      const c = buildingSprite(R.catalog, b, cam.turn, R.thCenter);
      if (!c?.pad) continue;
      const direction = dragDirection(b.uid);
      const [px, py] = cam.toScreen(b.x + b.fp / 2 + direction * dragDx, b.y + b.fp / 2 + direction * dragDy);
      ctx.drawImage(c.pad.img, px - c.pad.anchor[0] * k, py - c.pad.anchor[1] * k, c.pad.img.naturalWidth * padScale, c.pad.img.naturalHeight * padScale);
    }
  }

  // 5. Ground highlights: selection, idea targets, destroyed
  const pulse = 0.5 + 0.5 * Math.sin(R.now / 260);
  if (R.idea?.targets?.length) {
    const t = new Set(R.idea.targets);
    doc.buildings.forEach((b) => { if (b.src !== null && t.has(b.src)) { diamond(ctx, cam, b.x, b.y, b.fp); ctx.fillStyle = `rgba(255,90,78,${0.28 + 0.2 * pulse})`; ctx.fill(); } });
  }
  for (const b of doc.buildings) {
    const direction = dragDirection(b.uid);
    if (!direction) continue;
    diamond(ctx, cam, b.x + direction * dragDx, b.y + direction * dragDy, b.fp);
    const bad = ghost?.bad.has(b.uid);
    ctx.fillStyle = bad ? "rgba(227,93,79,.42)" : "rgba(232,165,36,.26)"; ctx.fill();
    ctx.strokeStyle = bad ? "#ff8a7e" : "#ffd27a"; ctx.lineWidth = 1.5; ctx.stroke();
  }
  for (const key of R.sel.w) {
    const [x, y] = wcell(key);
    diamond(ctx, cam, x + (ghost?.dx || 0), y + (ghost?.dy || 0), 1);
    ctx.fillStyle = ghost?.bad.has("w" + key) ? "rgba(227,93,79,.5)" : "rgba(232,165,36,.45)"; ctx.fill();
  }
  const nativeScale = (cam.step[0] / 28) * k;
  const onFxReady = () => repaintHook.fn();
  // Rubble lies flat on the ground beneath standing walls, buildings, and spell zones.
  if (R.priorImpact?.destroyed.size) {
    for (const b of doc.buildings) {
      if (!R.priorImpact.destroyed.has(b.uid)) continue;
      const rubble = getBuildingRubble(b.family, b.fp, onFxReady);
      if (rubble) drawFxSprite(ctx, rubble, cam.toScreen(b.x + b.fp / 2, b.y + b.fp / 2), nativeScale);
    }
  }
  if (R.impact?.destroyedWalls.size) {
    for (const key of R.impact.destroyedWalls) {
      const level = doc.walls[key];
      if (level === undefined) continue;
      const [wx, wy] = wcell(key);
      const rubble = getWallRubble(level, onFxReady);
      if (rubble) drawFxSprite(ctx, rubble, cam.toScreen(wx + 0.5, wy + 0.5), nativeScale);
    }
  }
  if (R.freezeZones?.length || R.freezeSpots?.length) {
    const freezeFx = getFreezeFx(onFxReady);
    // Active expanding/settled Freeze Spells and world-anchored frost spots sit beneath walls & buildings.
    if (freezeFx) {
      if (R.freezeZones?.length) {
        for (const zone of R.freezeZones) {
          drawFreezeGround(ctx, cam, freezeFx, zone.x, zone.y, zone.r, zone.progress);
        }
      }
      if (R.freezeSpots?.length) {
        drawFreezeSpots(ctx, cam, freezeFx, R.freezeSpots, nativeScale);
      }
    }
  }
  if (R.items.some((it) => it.kind === "spell" && it.slug === "invisibility_spell" && it.showImpact !== false)) {
    const invisFx = getInvisFx(onFxReady);
    if (invisFx) {
      // Invisibility ground wash sits on the terrain beneath walls and buildings.
      const perStep = new Map<string, number>();
      for (const it of R.items) {
        const idx = perStep.get(it.step) || 0;
        perStep.set(it.step, idx + 1);
        if (it.kind !== "spell" || it.slug !== "invisibility_spell" || it.showImpact === false) continue;
        const p = itemProgress(R, it, idx);
        if (p <= 0) continue;
        const r = R.spellRadius(it.slug, it.level);
        if (r <= 0) continue;
        const grow = R.playT === null ? 1 : ease(p * 1.4);
        const cast = R.impact?.casts.get(it.id);
        const [castX, castY] = cast || [it.x, it.y];
        drawInvisGround(ctx, cam, invisFx, castX, castY, r * grow, Math.min(1, p * 1.8));
      }
    }
  }
  if (R.impact) {
    for (const b of doc.buildings) {
      const heroPost = isHeroPost(b);
      const status = heroPost ? R.impact.defenderStatuses.get(b.uid) : R.impact.statuses.get(b.uid);
      const isDestroyed = heroPost ? R.impact.defenderDead.has(b.uid) : R.impact.destroyed.has(b.uid);
      const isManual = heroPost ? R.impact.manualDefenderDead.has(b.uid) : R.impact.manualDestroyed.has(b.uid);
      const previouslyDestroyed = heroPost ? R.priorImpact?.defenderDead.has(b.uid) : R.priorImpact?.destroyed.has(b.uid);
      // Prior-step ruins draw the real destroyed-building rubble sprite in the sprite pass.
      if (previouslyDestroyed || (!status && !isDestroyed)) continue;
      if (status === "overgrown" && !isDestroyed) {
        const ogProg = R.overgrowthAnim?.get(b.uid) ?? 1;
        const ogEase = ease(ogProg);
        const [ox, oy] = cam.toScreen(b.x + b.fp / 2, b.y + b.fp / 2);
        const rx = b.fp * cam.step[0] * k * 0.92, ry = b.fp * cam.step[1] * k * 0.95;
        ctx.save();
        ctx.globalAlpha = ogEase;
        const grad = ctx.createRadialGradient(ox, oy, rx * 0.14, ox, oy, rx);
        grad.addColorStop(0, "rgba(176,226,102,.32)");
        grad.addColorStop(0.62, "rgba(126,192,76,.18)");
        grad.addColorStop(1, "rgba(96,158,56,0)");
        ctx.beginPath();
        ctx.ellipse(ox, oy, rx, ry, 0, 0, TAU);
        ctx.fillStyle = grad;
        ctx.fill();
        ctx.restore();
        continue;
      }
      if ((status === "frozen" || status === "hidden") && !isDestroyed) {
        // Freeze and Invisibility render their real ground zones above and building effects in the sprite pass.
        continue;
      }
      diamond(ctx, cam, b.x, b.y, b.fp);
      if (isDestroyed) {
        ctx.fillStyle = "rgba(56,39,28,.48)";
        ctx.fill();
        if (isManual) {
          ctx.save();
          ctx.setLineDash([5, 4]);
          ctx.strokeStyle = "rgba(255,90,78,.72)";
          ctx.lineWidth = 1.6;
          ctx.stroke();
          ctx.restore();
        }
      }
    }
  }

  if (R.deployment?.length) {
    ctx.save();
    ctx.beginPath();
    for (const [x, y, nx, ny] of R.deployment) {
      ctx.moveTo(...cam.toScreen(x, y));
      ctx.lineTo(...cam.toScreen(nx, ny));
    }
    ctx.lineCap = "round";
    ctx.strokeStyle = "#ff5f55ba";
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.restore();
  }

  // Ground effects sit between the pads and the building bodies. Cache both
  // static layers so an animation frame only composites images.
  const charges: ChargeMarker[] = [];
  const art = R.superchargeArt;
  if (art) {
    const [ax, ay] = art.sparkles.anchor, [width, height] = art.sparkles.size;
    for (const b of doc.buildings) {
      if (!b.supercharged || R.impact?.destroyed.has(b.uid) || R.priorImpact?.destroyed.has(b.uid)) continue;
      const direction = dragDirection(b.uid);
      const [x, y] = cam.toScreen(b.x + b.fp / 2 + direction * dragDx, b.y + b.fp / 2 + direction * dragDy);
      const scale = cam.step[0] * k * b.fp / (28 * 3);
      const left = x - ax * scale, top = y - ay * scale;
      if (left < cam.w && top < cam.h && left + width * scale > 0 && top + height * scale > 0) {
        charges.push({ x, y, scale });
      }
    }
    if (!foreground) drawSupercharges(ctx, art.ground, charges, R.reducedMotion ? 0 : R.now);
  }

  if (foreground) {
    ctx = foreground;
    ctx.setTransform(cam.dpr, 0, 0, cam.dpr, 0, 0);
    ctx.clearRect(0, 0, cam.w, cam.h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
  }

  // 6. Depth-sorted sprites
  type Drawable = { d: number; f: () => void };
  const list: Drawable[] = [];
  const walls = doc.walls;
  const destroyedWalls = R.impact?.destroyedWalls;
  // Exclude breached walls when resolving neighbor connectors so surviving end walls cap cleanly.
  const intactWalls = destroyedWalls?.size
    ? Object.fromEntries(Object.entries(walls).filter(([k]) => !destroyedWalls.has(k)))
    : walls;
  const nativeWallScale = cam.step[0] * k / 28;
  for (const key of Object.keys(intactWalls)) {
    const [x, y] = wcell(key);
    const moving = ghost && selW.has(key);
    const gx = x + (moving ? ghost.dx : 0), gy = y + (moving ? ghost.dy : 0);
    const at = cam.toScreen(gx + 0.5, gy + 0.5);
    list.push({ d: at[1], f: () => {
      const level = intactWalls[key];
      const art = R.wallCatalog.get(level);
      const native = art && wallSprite(art.base, art.composites, intactWalls, x, y, cam.turn);
      if (moving) ctx.globalAlpha = 0.75;
      if (selW.has(key) && !moving) glow(ctx, "#ffd27a");
      if (native) {
        const { img, anchor } = native;
        ctx.drawImage(img, at[0] - anchor[0] * nativeWallScale, at[1] - anchor[1] * nativeWallScale,
          img.naturalWidth * nativeWallScale, img.naturalHeight * nativeWallScale);
      } else {
        // Preserve the wall outline while the new level's images are loading.
        ctx.beginPath();
        for (const [dx, dy] of [[1, 0], [0, 1]]) {
          if (intactWalls[(x + dx) + "," + (y + dy)] === undefined) continue;
          ctx.moveTo(...at);
          ctx.lineTo(...cam.toScreen(gx + dx + 0.5, gy + dy + 0.5));
        }
        ctx.strokeStyle = "#8a8f9c";
        ctx.lineWidth = Math.max(1, 8 * nativeWallScale);
        ctx.stroke();
        diamond(ctx, cam, gx + 0.1, gy + 0.1, 0.8);
        ctx.fillStyle = "#8a8f9c";
        ctx.fill();
      }
      noGlow(ctx);
      ctx.globalAlpha = 1;
    } });
  }
  const hasOvergrown = Boolean(R.impact && [...R.impact.statuses.values()].includes("overgrown"));
  const overgrowthFx = hasOvergrown ? getOvergrowthFx(onFxReady) : null;
  const tintFor = (
    dead: boolean,
    moving: boolean,
    status: "frozen" | "overgrown" | "hidden" | undefined,
    ogProg: number,
  ): { fill: string | null; filter?: string } => {
    if (dead || moving) return { fill: null };
    if (status === "overgrown") return { fill: `rgba(154,240,82,${(0.52 * ease(ogProg)).toFixed(3)})` };
    if (status === "frozen") return { fill: "rgba(155,226,255,.46)", filter: "brightness(1.16) saturate(.74)" };
    if (status === "hidden") return { fill: "rgba(186,248,192,.3)", filter: "saturate(.55) brightness(1.08)" };
    return { fill: null };
  };
  for (const b of doc.buildings) {
    const heroPost = isHeroPost(b);
    const guardianHost = isGuardianHost(b);
    const buildingPriorDestroyed = Boolean(R.priorImpact?.destroyed.has(b.uid));
    const defenderPriorDead = Boolean(b.defender && R.priorImpact?.defenderDead.has(b.uid));
    // A Guardian survives even after its shrine is destroyed in an earlier step; keep the draw entry
    // alive so the mounted Guardian overlay still renders over the shrine's rubble.
    if (!heroPost && buildingPriorDestroyed && (!guardianHost || !b.defender || defenderPriorDead)) continue;
    const direction = dragDirection(b.uid);
    const moving = Boolean(ghost && direction !== 0);
    const cxg = b.x + b.fp / 2 + direction * dragDx, cyg = b.y + b.fp / 2 + direction * dragDy;
    const at = cam.toScreen(cxg, cyg);
    list.push({ d: at[1] + b.fp * 0.01, f: () => {
      const c = buildingSprite(R.catalog, b, cam.turn, R.thCenter);
      const buildingDestroyed = Boolean(R.impact?.destroyed.has(b.uid));
      const defenderDead = Boolean(b.defender && R.impact?.defenderDead.has(b.uid));
      const status = heroPost ? R.impact?.defenderStatuses.get(b.uid) : R.impact?.statuses.get(b.uid);
      const defenderStatus = R.impact?.defenderStatuses.get(b.uid);
      const ogProg = status === "overgrown" ? (R.overgrowthAnim?.get(b.uid) ?? 1) : 1;
      const drawBuilding = heroPost ? true : !buildingPriorDestroyed;
      const drawOverlay = Boolean(c?.overlay) && !defenderPriorDead;

      if (drawBuilding && !heroPost && !buildingDestroyed && !moving && status === "overgrown" && overgrowthFx) {
        drawFxSheet(ctx, overgrowthFx.back[clampFxFootprint(b.fp)], at, nativeScale, ogProg);
      }

      const drawLayer = (
        img: CanvasImageSource,
        sx: number, sy: number, sw: number, sh: number,
        dx: number, dy: number, dw: number, dh: number,
        tint: { fill: string | null; filter?: string },
      ) => {
        if (tint.fill) drawTintedSprite(ctx, img, sx, sy, sw, sh, dx, dy, dw, dh, tint.fill, tint.filter);
        else ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
      };

      const applyAlpha = (dead: boolean, priorDead: boolean, layerStatus: "frozen" | "overgrown" | "hidden" | undefined) => {
        ctx.globalAlpha = 1;
        if (moving) ctx.globalAlpha = 0.78;
        if (priorDead) ctx.globalAlpha = 0.28;
        else if (dead || R.dimBuildings?.has(b.uid)) ctx.globalAlpha = 0.38;
        else if (layerStatus === "hidden") ctx.globalAlpha = 0.45;
      };

      if (drawBuilding) {
        const layerDead = heroPost ? defenderDead : buildingDestroyed;
        const layerPriorDead = heroPost ? defenderPriorDead : false;
        applyAlpha(layerDead, layerPriorDead, status);
        if (selB.has(b.uid) && !moving) glow(ctx, "#ffd27a");
        const bTint = tintFor(layerDead || layerPriorDead, moving, status, ogProg);
        const factory = spellFactorySprite(b.family, b.level);
        if (factory) {
          const img = icon(factory.url);
          const scale = cam.step[0] * k / 28;
          if (img) drawLayer(img, 0, 0, img.naturalWidth, img.naturalHeight,
            at[0] - factory.anchor[0] * scale, at[1] - factory.anchor[1] * scale,
            img.naturalWidth * scale, img.naturalHeight * scale, bTint);
        } else if (c) {
          const spriteScale = (cam.step[0] / 28) * k;
          drawLayer(
            c.img,
            0, 0, c.img.naturalWidth, c.img.naturalHeight,
            at[0] - c.anchor[0] * k,
            at[1] - c.anchor[1] * k,
            c.img.naturalWidth * spriteScale,
            c.img.naturalHeight * spriteScale,
            bTint,
          );
        } else {
          const off = { ...b, x: cxg - b.fp / 2, y: cyg - b.fp / 2 };
          drawFallbackBuilding(ctx, cam, off);
        }
        noGlow(ctx);
        ctx.filter = "none";
        ctx.globalAlpha = 1;
        if (!heroPost && !buildingDestroyed && !moving && status === "overgrown" && overgrowthFx) {
          drawFxSheet(ctx, overgrowthFx.front[clampFxFootprint(b.fp)], at, nativeScale, ogProg);
        }
      }

      // Render the mounted Guardian overlay using its own alive/dead/status state,
      // completely independent of Guardian Shrine (or TH18) damage/destruction/overgrowth.
      if (drawOverlay && c?.overlay) {
        const o = c.overlay;
        const spriteScale = (cam.step[0] / 28) * k;
        applyAlpha(defenderDead, false, defenderStatus);
        if (selB.has(b.uid) && !moving) glow(ctx, "#ffd27a");
        const gTint = tintFor(defenderDead, moving, defenderStatus, 1);
        drawLayer(
          o.img,
          0, 0, o.img.naturalWidth, o.img.naturalHeight,
          at[0] + o.offset[0] * spriteScale,
          at[1] + o.offset[1] * spriteScale,
          o.img.naturalWidth * o.scale * spriteScale,
          o.img.naturalHeight * o.scale * spriteScale,
          gTint,
        );
        noGlow(ctx);
        ctx.filter = "none";
        ctx.globalAlpha = 1;
      }
    } });
  }
  list.sort((a, b) => a.d - b.d);
  for (const it of list) it.f();

  // 7. Ranges
  if (R.ranges) {
    for (const b of doc.buildings) {
      if (R.ranges === "selected" && !selB.has(b.uid)) continue;
      drawRange(ctx, cam, b, R.impact);
    }
  }

  return charges;
}

export function drawScene(ctx: CanvasRenderingContext2D, cam: Camera, R: RenderInput, board?: CachedBoard) {
  let charges: ChargeMarker[];
  if (board) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, board.image.width, board.image.height);
    ctx.drawImage(board.image, 0, 0);
    ctx.setTransform(cam.dpr, 0, 0, cam.dpr, 0, 0);
    charges = board.charges;
    if (R.superchargeArt) drawSupercharges(ctx, R.superchargeArt.ground, charges, R.reducedMotion ? 0 : R.now);
    if (board.foreground) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(board.foreground, 0, 0);
      ctx.setTransform(cam.dpr, 0, 0, cam.dpr, 0, 0);
    }
  } else {
    charges = drawBoard(ctx, cam, R);
  }
  const { doc } = R;
  const k = cam.scale;
  if (R.superchargeArt) drawSupercharges(ctx, R.superchargeArt.sparkles, charges, R.reducedMotion ? 0 : R.now);
  // 8. Source photo overlay (transparency compare)
  if (R.compare?.source.alignment) {
    const { ox, oy, sx, sy } = R.compare.source.alignment;
    const [a, b2, c, d, e, f] = cam.gridMatrix();
    // image px → grid: gx = 22 + (x−ox)/(2sx) + (y−oy)/(2sy), gy = 22 − (x−ox)/(2sx) + (y−oy)/(2sy)
    const p = 1 / (2 * sx), q = 1 / (2 * sy), r = 22 - ox * p - oy * q;
    const s = -p, t = q, u = 22 + ox * p - oy * q;
    ctx.save();
    ctx.globalAlpha = R.compare.opacity;
    const dpr = cam.dpr;
    ctx.setTransform(dpr * (a * p + c * s), dpr * (b2 * p + d * s), dpr * (a * q + c * t), dpr * (b2 * q + d * t), dpr * (a * r + c * u + e), dpr * (b2 * r + d * u + f));
    ctx.drawImage(R.compare.img, 0, 0);
    ctx.restore();
    ctx.setTransform(cam.dpr, 0, 0, cam.dpr, 0, 0);
  }

  // 9. Idea preview geometry
  if (R.idea) drawIdea(ctx, cam, R.idea, R.now);

  // 9b. Snapped deployment tile preview (under the troop / deploy-edge equipment icon)
  if (R.deployTile) {
    const [tx, ty] = R.deployTile.cell;
    const blocked = R.deployTile.blocked;
    ctx.save();
    diamond(ctx, cam, tx, ty, 1);
    ctx.fillStyle = blocked ? "rgba(255,90,78,.34)" : "rgba(232,165,36,.24)";
    ctx.fill();
    if (blocked) ctx.setLineDash([4, 3]);
    ctx.strokeStyle = blocked ? "#ff8a7e" : "#ffd27a";
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.setLineDash([]);
    const [cx, cy] = cam.toScreen(tx + 0.5, ty + 0.5);
    ctx.beginPath();
    ctx.arc(cx, cy, blocked ? 3.5 : 3, 0, TAU);
    ctx.fillStyle = blocked ? "#ff5a4e" : "#ffd27a";
    ctx.fill();
    ctx.restore();
  }

  // 10. Plan
  drawTargetGuides(ctx, cam, doc, R.impact, R.priorImpact?.destroyed);
  drawPlan(ctx, cam, R);

  // 11. Damage bars and destruction markers from planned spells (buildings & defenders separately)
  if (R.impact) {
    for (const b of doc.buildings) {
      const heroPost = isHeroPost(b);
      const frac = R.impact.damage.get(b.uid);
      const previouslyDestroyed = Boolean(R.priorImpact?.destroyed.has(b.uid));
      const destroyed = R.impact.destroyed.has(b.uid);
      const defFrac = b.defender ? R.impact.defenderDamage.get(b.uid) : undefined;
      const priorDefenderDead = Boolean(b.defender && R.priorImpact?.defenderDead.has(b.uid));
      const defenderDead = Boolean(b.defender && R.impact.defenderDead.has(b.uid));

      const showBuilding = !heroPost && !previouslyDestroyed && Boolean(frac || destroyed);
      const showDefender = Boolean(b.defender && !priorDefenderDead && (defFrac || defenderDead));
      if (!showBuilding && !showDefender) continue;

      const [x, y] = cam.toScreen(...center(b));
      const w = Math.max(26, b.fp * 9), yy = y - b.fp * cam.step[1] * k - 16;

      if (showBuilding) {
        if (destroyed) {
          badge(ctx, x, yy, "✕", "#ff5a4e", "#fff");
        } else if (frac) {
          roundRect(ctx, x - w / 2, yy - 3, w, 6, 3); ctx.fillStyle = "rgba(0,0,0,.6)"; ctx.fill();
          roundRect(ctx, x - w / 2, yy - 3, w * Math.max(0.06, 1 - frac), 6, 3);
          ctx.fillStyle = frac > 0.66 ? "#ff7a4e" : frac > 0.33 ? "#ffcf57" : "#5fe08a"; ctx.fill();
        }
      }

      if (showDefender && b.defender) {
        // Stack defender HP/death indicator cleanly above any building indicator so Shrine and Guardian never collide.
        const gy = showBuilding ? yy - (destroyed ? 22 : 13) : yy;
        if (defenderDead) {
          if (isGuardianHost(b)) {
            const gImg = icon(`${CDN}/guardians/${slugify(b.defender.name)}/icon.webp`);
            badge(ctx, x, gy, gImg ? "" : "✕", "#252a39", "#fff");
            if (gImg) {
              ctx.save();
              ctx.globalAlpha = 0.5;
              ctx.drawImage(gImg, x - 9, gy - 9, 18, 18);
              ctx.restore();
              ctx.save();
              ctx.strokeStyle = "#ff5a4e";
              ctx.lineWidth = 2.4;
              ctx.lineCap = "round";
              ctx.beginPath();
              ctx.moveTo(x - 6, gy - 6); ctx.lineTo(x + 6, gy + 6);
              ctx.moveTo(x + 6, gy - 6); ctx.lineTo(x - 6, gy + 6);
              ctx.stroke();
              ctx.restore();
            }
          } else {
            badge(ctx, x, gy, "✕", "#ff5a4e", "#fff");
          }
        } else if (defFrac) {
          roundRect(ctx, x - w / 2, gy - 3, w, 6, 3);
          ctx.fillStyle = "rgba(0,0,0,.68)";
          ctx.fill();
          roundRect(ctx, x - w / 2, gy - 3, w * Math.max(0.06, 1 - defFrac), 6, 3);
          ctx.fillStyle = defFrac > 0.66 ? "#ff7a4e" : defFrac > 0.33 ? "#ffcf57" : "#38bdf8";
          ctx.fill();
          if (isGuardianHost(b)) {
            ctx.strokeStyle = "rgba(56,189,248,.85)";
            ctx.lineWidth = 1;
            roundRect(ctx, x - w / 2, gy - 3, w, 6, 3);
            ctx.stroke();
          }
        }
      }
    }
  }

  // 12. Tool previews
  if (R.buildingPreview) {
    const b = R.buildingPreview;
    ctx.save();
    diamond(ctx, cam, b.x, b.y, b.fp);
    ctx.fillStyle = R.buildingPreviewBlocked ? "rgba(227,93,79,.36)" : "rgba(232,165,36,.25)"; ctx.fill();
    ctx.strokeStyle = R.buildingPreviewBlocked ? "#ff8a7e" : "#ffd27a"; ctx.lineWidth = 1.4; ctx.stroke();
    ctx.globalAlpha = 0.65;
    const at = cam.toScreen(...center(b));
    const spriteScale = (cam.step[0] / 28) * k;
    const factory = spellFactorySprite(b.family, b.level);
    const c = buildingSprite(R.catalog, b, cam.turn, R.thCenter);
    if (factory) {
      const img = icon(factory.url);
      if (img) {
        ctx.drawImage(
          img,
          at[0] - factory.anchor[0] * spriteScale,
          at[1] - factory.anchor[1] * spriteScale,
          img.naturalWidth * spriteScale,
          img.naturalHeight * spriteScale,
        );
      }
    } else if (c) {
      // `c.anchor` is pre-scaled by the active scenery's render scale in `kit.ts`,
      // while `img.naturalWidth/Height` are raw 1x sprite pixels. Multiply dimensions by
      // `spriteScale = (cam.step[0] / 28) * k` so placement previews match placed sprites 1:1.
      const { img, anchor, overlay } = c;
      ctx.drawImage(
        img,
        at[0] - anchor[0] * k,
        at[1] - anchor[1] * k,
        img.naturalWidth * spriteScale,
        img.naturalHeight * spriteScale,
      );
      if (overlay) {
        ctx.drawImage(
          overlay.img,
          at[0] + overlay.offset[0] * spriteScale,
          at[1] + overlay.offset[1] * spriteScale,
          overlay.img.naturalWidth * overlay.scale * spriteScale,
          overlay.img.naturalHeight * overlay.scale * spriteScale,
        );
      }
    } else {
      drawFallbackBuilding(ctx, cam, b);
    }
    ctx.restore();
  }
  if (R.brush) {
    diamond(ctx, cam, R.brush[0], R.brush[1], 1);
    ctx.fillStyle = R.brushColor; ctx.fill();
  }
  if (R.marquee) {
    const [x0, y0, x1, y1] = R.marquee;
    ctx.save();
    ctx.fillStyle = "rgba(232,165,36,.1)"; ctx.strokeStyle = "#ffd27a"; ctx.setLineDash([6, 4]); ctx.lineWidth = 1.5;
    ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    ctx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    ctx.restore();
  }

  const hasAnimatedInvis = R.items.some((it) => it.kind === "spell" && it.slug === "invisibility_spell" && it.showImpact !== false);
  return charges.length > 0 || hasAnimatedInvis;
}

function drawTargetGuides(ctx: CanvasRenderingContext2D, cam: Camera, doc: Doc, impact: Impact | null, previouslyDestroyed?: Set<string>) {
  for (const cone of impact?.cones || []) {
    gridEllipse(ctx, cam, ...cone.from, cone.radius, cone.direction - cone.halfAngle, cone.direction + cone.halfAngle);
    ctx.fillStyle = hexA(SPELL_TINT.flame_blower, .18); ctx.fill();
    ctx.strokeStyle = SPELL_TINT.flame_blower; ctx.lineWidth = 1.6; ctx.stroke();
  }
  if (impact?.highlighted.size) for (const b of doc.buildings) {
    const color = impact.highlighted.get(b.uid);
    if (!color || previouslyDestroyed?.has(b.uid)) continue;
    diamond(ctx, cam, b.x, b.y, b.fp);
    ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.stroke();
  }
  for (const wall of impact?.wallTargets || []) {
    diamond(ctx, cam, ...wcell(wall), 1);
    ctx.strokeStyle = "#ffb15a"; ctx.lineWidth = 2; ctx.stroke();
  }
  for (const line of impact?.lines || []) {
    drawArrow(ctx, cam, line.points, line.color, 1, !line.numbered, 3, true, !line.numbered && !line.straight);
    if (line.numbered) line.points.slice(1).forEach((point, index) => {
      const [x, y] = cam.toScreen(...point);
      badge(ctx, x, y, String(index + 1), line.color, "#15191c");
    });
  }
}

const previewCatalogue = new Map(catalogue.map((piece) => [
  (piece.group === "spells" || piece.group === "equipment" ? "spell/" : "unit/") + piece.slug,
  piece,
]));

function drawSpellPoint(ctx: CanvasRenderingContext2D, x: number, y: number, tint: string) {
  ctx.beginPath();
  ctx.arc(x, y, 4, 0, TAU);
  ctx.fillStyle = tint;
  ctx.fill();
}

export function drawRemoteTargetGuide(ctx: CanvasRenderingContext2D, cam: Camera, doc: Doc, impact: Impact, items: PlanItem[], name: string, radius: RenderInput["spellRadius"]) {
  ctx.save();
  ctx.globalAlpha = .84;
  const hits = new Set([...impact.hits.values()].flat());
  for (const b of doc.buildings) {
    if (!hits.has(b.uid) || impact.highlighted.has(b.uid)) continue;
    diamond(ctx, cam, b.x, b.y, b.fp);
    ctx.strokeStyle = "#f9cb65"; ctx.lineWidth = 2; ctx.stroke();
  }
  drawTargetGuides(ctx, cam, doc, impact);
  for (const item of items) {
    if (item.kind !== "spell" || usesTargetGuide(item.slug)) continue;
    const cast = impact.casts.get(item.id);
    if (item.slug === "fireball" && !cast) continue;
    const [x, y] = cast || [item.x, item.y];
    const tint = SPELL_TINT[item.slug] || "#f9cb65";
    if (isPointSpell(item.slug)) {
      drawSpellPoint(ctx, ...cam.toScreen(x, y), tint);
      continue;
    }
    const r = radius(item.slug, item.level);
    if (r <= 0) continue;
    gridEllipse(ctx, cam, x, y, r);
    ctx.strokeStyle = tint; ctx.lineWidth = 1.5; ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.font = "600 12px system-ui";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const labelled = new Set<string>();
  const occupied: { left: number; top: number; width: number }[] = [];
  for (const item of items) {
    if (item.kind !== "spell" && item.kind !== "unit") continue;
    const slug = item.kind === "spell" ? item.slug : item.name;
    const key = item.kind + "/" + slug;
    if (labelled.has(key)) continue;
    labelled.add(key);
    const piece = previewCatalogue.get(key);
    const title = piece?.name || display(slug);
    const img = icon(piece ? CDN + "/" + piece.art : iconFor(slug));
    const [x, y] = cam.toScreen(item.x, item.y);
    const label = name + " · " + title;
    const padding = 7, imageSpace = img ? 25 : 0, height = 27;
    const width = Math.min(cam.w - 12, ctx.measureText(label).width + 2 * padding + imageSpace);
    if (width < height) continue;
    const left = Math.max(6, Math.min(cam.w - width - 6, x - width / 2));
    let top = Math.max(6, Math.min(cam.h - height - 6, y + 12));
    const overlaps = (line: number) => occupied.some((other) =>
      left < other.left + other.width && left + width > other.left && Math.abs(line - other.top) < height + 3);
    for (let offset = height + 3; overlaps(top) && offset < cam.h; offset += height + 3) {
      const below = top + offset, above = top - offset;
      if (below + height <= cam.h - 6 && !overlaps(below)) { top = below; break; }
      if (above >= 6 && !overlaps(above)) { top = above; break; }
    }
    occupied.push({ left, top, width });
    roundRect(ctx, left, top, width, height, height / 2);
    ctx.fillStyle = "#171a22"; ctx.fill();
    ctx.strokeStyle = "#ffffff30"; ctx.lineWidth = 1; ctx.stroke();
    if (img) {
      const scale = 21 / Math.max(img.naturalWidth, img.naturalHeight);
      const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
      ctx.drawImage(img, left + padding + (21 - w) / 2, top + (height - h) / 2, w, h);
    }
    ctx.fillStyle = "#fff";
    ctx.fillText(label, left + padding + imageSpace, top + height / 2, width - 2 * padding - imageSpace);
  }
  ctx.restore();
}

export function drawPeerCursors(ctx: CanvasRenderingContext2D, cam: Camera, peers: Peer[]) {
  ctx.setTransform(cam.dpr, 0, 0, cam.dpr, 0, 0);
  ctx.clearRect(0, 0, cam.w, cam.h);
  for (const p of peers) {
    if (!p.cursor) continue;
    const [x, y] = cam.toScreen(p.cursor[0], p.cursor[1]);
    ctx.save();
    ctx.translate(x, y);
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0, 17); ctx.lineTo(4.5, 13); ctx.lineTo(8, 20); ctx.lineTo(10.5, 19); ctx.lineTo(7, 12); ctx.lineTo(13, 12); ctx.closePath();
    ctx.fillStyle = p.color; ctx.strokeStyle = "#000"; ctx.lineWidth = 1.2; ctx.fill(); ctx.stroke();
    const avatar = p.avatarUrl ? icon(p.avatarUrl) : null;
    const padLeft = avatar ? 22 : 7;
    ctx.font = "600 12px ClashKing, system-ui";
    const tw = ctx.measureText(p.name).width;
    const pillW = tw + padLeft + 8;
    roundRect(ctx, 12, 18, pillW, 22, 11);
    ctx.fillStyle = p.color;
    ctx.fill();
    if (avatar) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(23, 29, 8.5, 0, TAU);
      ctx.clip();
      ctx.drawImage(avatar, 14.5, 20.5, 17, 17);
      ctx.restore();
    }
    ctx.fillStyle = "#0b0b0c";
    ctx.fillText(p.name, 12 + padLeft, 33);
    ctx.restore();
  }
}

function glow(ctx: CanvasRenderingContext2D, color: string) { ctx.shadowColor = color; ctx.shadowBlur = 14; }
function noGlow(ctx: CanvasRenderingContext2D) { ctx.shadowColor = "transparent"; ctx.shadowBlur = 0; }

export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function badge(ctx: CanvasRenderingContext2D, x: number, y: number, text: string, bg: string, fg: string) {
  ctx.beginPath(); ctx.arc(x, y, 10, 0, TAU); ctx.fillStyle = bg; ctx.fill();
  ctx.lineWidth = 2; ctx.strokeStyle = "rgba(0,0,0,.5)"; ctx.stroke();
  ctx.fillStyle = fg; ctx.font = "700 12px system-ui"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(text, x, y + 0.5);
  ctx.textAlign = "start"; ctx.textBaseline = "alphabetic";
}

function levelPill(ctx: CanvasRenderingContext2D, x: number, y: number, text: string) {
  ctx.save();
  ctx.font = "700 10px system-ui";
  const w = ctx.measureText(text).width + 9;
  const h = 15;
  roundRect(ctx, x - w / 2, y - h / 2, w, h, 7);
  ctx.fillStyle = "rgba(16,18,24,.92)";
  ctx.fill();
  ctx.lineWidth = 1.25;
  ctx.strokeStyle = "#e8a524";
  ctx.stroke();
  ctx.fillStyle = "#ffe099";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, y + 0.5);
  ctx.restore();
}

let tintCanvas: HTMLCanvasElement | null = null;
let tintCtx: CanvasRenderingContext2D | null = null;

function drawTintedSprite(
  ctx: CanvasRenderingContext2D,
  img: CanvasImageSource,
  sx: number, sy: number, sw: number, sh: number,
  dx: number, dy: number, dw: number, dh: number,
  tint: string,
  filter?: string,
) {
  const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;
  const pw = Math.max(1, Math.ceil(dw * dpr)), ph = Math.max(1, Math.ceil(dh * dpr));
  if (!tintCanvas) {
    tintCanvas = document.createElement("canvas");
    tintCtx = tintCanvas.getContext("2d");
  }
  if (!tintCtx) {
    ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
    return;
  }
  if (tintCanvas.width < pw) tintCanvas.width = pw;
  if (tintCanvas.height < ph) tintCanvas.height = ph;
  tintCtx.clearRect(0, 0, pw, ph);
  tintCtx.globalCompositeOperation = "source-over";
  tintCtx.filter = filter || "none";
  tintCtx.drawImage(img, sx, sy, sw, sh, 0, 0, dw * dpr, dh * dpr);
  tintCtx.filter = "none";
  tintCtx.globalCompositeOperation = "source-atop";
  tintCtx.fillStyle = tint;
  tintCtx.fillRect(0, 0, dw * dpr, dh * dpr);
  tintCtx.globalCompositeOperation = "source-over";
  ctx.drawImage(tintCanvas, 0, 0, pw, ph, dx, dy, pw / dpr, ph / dpr);
}

function drawFxSprite(ctx: CanvasRenderingContext2D, sprite: FxSprite, at: Vec, nativeScale: number) {
  const s = nativeScale * (sprite.scale ?? 1);
  ctx.drawImage(
    sprite.img,
    at[0] - sprite.anchor[0] * s,
    at[1] - sprite.anchor[1] * s,
    sprite.img.naturalWidth * s,
    sprite.img.naturalHeight * s,
  );
}

function drawFxSheet(ctx: CanvasRenderingContext2D, sheet: FxSheet, at: Vec, nativeScale: number, progress: number) {
  const idx = Math.max(0, Math.min(sheet.count - 1, Math.floor(progress * sheet.count)));
  const [fw, fh] = sheet.frame;
  const sx = (idx % sheet.cols) * fw;
  const sy = Math.floor(idx / sheet.cols) * fh;
  ctx.drawImage(
    sheet.img,
    sx, sy, fw, fh,
    at[0] - sheet.anchor[0] * nativeScale,
    at[1] - sheet.anchor[1] * nativeScale,
    fw * nativeScale,
    fh * nativeScale,
  );
}

function drawFreezeGround(
  ctx: CanvasRenderingContext2D,
  cam: Camera,
  fx: FreezeFx,
  castX: number,
  castY: number,
  r: number,
  progress: number,
) {
  const clamped = Math.max(0, Math.min(1, progress));
  if (clamped <= 0.001) return;
  const expand = 0.22 + 0.78 * ease(clamped);
  const alpha = Math.min(1, clamped * 1.45);
  const effR = r * expand;
  const [cx, cy] = cam.toScreen(castX, castY);
  const rx = effR * cam.step[0] * cam.scale * Math.SQRT2;
  const ry = effR * cam.step[1] * cam.scale * Math.SQRT2;
  if (rx < 2 || ry < 2) return;
  ctx.save();
  ctx.globalAlpha = alpha;

  // Vibrant electric cobalt outer glow from vfx_spells.sc underneath the frost sheet.
  ctx.save();
  ctx.globalAlpha = alpha * 0.85;
  ctx.drawImage(fx.glow, cx - rx * 1.14, cy - ry * 1.14, rx * 2.28, ry * 2.28);
  ctx.restore();

  // Vibrant saturated cornflower/cobalt-blue frosted ground circle (matches in-game Freeze replay).
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(1, ry / rx);
  const wash = ctx.createRadialGradient(0, 0, rx * 0.08, 0, 0, rx);
  wash.addColorStop(0, "rgba(38,140,255,.76)");
  wash.addColorStop(0.58, "rgba(28,120,255,.66)");
  wash.addColorStop(0.84, "rgba(44,146,255,.4)");
  wash.addColorStop(1, "rgba(62,162,255,0)");
  ctx.beginPath();
  ctx.arc(0, 0, rx, 0, TAU);
  ctx.fillStyle = wash;
  ctx.fill();
  ctx.restore();
  ctx.restore();
}

function drawFreezeSpots(
  ctx: CanvasRenderingContext2D,
  cam: Camera,
  fx: FreezeFx,
  spots: FreezeSpot[],
  nativeScale: number,
) {
  ctx.save();
  // Pass 1: Soft trailing blue ice patch + crisp deep cobalt-blue 6-pointed frost stars anchored in world space.
  for (const sp of spots) {
    const p = Math.max(0, Math.min(1, sp.progress));
    if (p <= 0.01) continue;
    const ep = ease(p);
    const [px, py] = cam.toScreen(sp.gx, sp.gy);
    // Subtle per-spot blue ice glow so departing trails melt organically behind a moving Freeze Spell.
    const patchR = 46 * nativeScale * (0.4 + 0.6 * ep);
    ctx.globalAlpha = Math.min(1, p * 1.2) * 0.24;
    ctx.drawImage(fx.glow, px - patchR, py - patchR * 0.75, patchR * 2, patchR * 1.5);

    const kind = sp.hash % 5;
    if (kind <= 2) {
      const img = fx.stars[kind as 0 | 1 | 2];
      const baseSc = (1.15 + ((sp.hash >>> 4) % 45) / 100) * (0.25 + 0.75 * ep);
      const w = img.naturalWidth * nativeScale * baseSc;
      const h = img.naturalHeight * nativeScale * baseSc;
      ctx.globalAlpha = Math.min(1, p * 1.35) * 0.86;
      ctx.drawImage(img, px - w * 0.5, py - h * 0.5, w, h);
    }
  }

  // Pass 2: Additive glowing bright cyan snowflakes & turquoise ground frost ferns sprouting up out of the ice.
  ctx.globalCompositeOperation = "lighter";
  for (const sp of spots) {
    const p = Math.max(0, Math.min(1, sp.progress));
    const localP = Math.max(0, Math.min(1, (p - 0.12) / 0.88));
    if (localP <= 0.01) continue;
    const ep = ease(localP);
    const [px, py] = cam.toScreen(sp.gx, sp.gy);
    const kind = sp.hash % 5;
    if (kind >= 3) {
      // Glowing bright aqua-cyan snowflake (additive frost_star_1 or frost1).
      const img = kind === 3 ? fx.stars[0] : fx.flake;
      const baseSc = (1.05 + ((sp.hash >>> 6) % 40) / 100) * (0.25 + 0.75 * ep);
      const w = img.naturalWidth * nativeScale * baseSc;
      const h = img.naturalHeight * nativeScale * baseSc;
      ctx.globalAlpha = Math.min(1, localP * 1.3) * 0.68;
      ctx.drawImage(img, px - w * 0.5, py - h * 0.5, w, h);
    }
    // ~45% of spots sprout a glowing turquoise ground frost fern (frost_crystal1/2) vertically out of the ice.
    if (((sp.hash >>> 10) & 7) < 3) {
      const cIdx = ((sp.hash >>> 13) & 1) as 0 | 1;
      const img = fx.crystals[cIdx];
      const baseSc = 0.92 + ((sp.hash >>> 14) % 35) / 100;
      const w = img.naturalWidth * nativeScale * baseSc * (0.55 + 0.45 * ep);
      const h = img.naturalHeight * nativeScale * baseSc * ep;
      ctx.globalAlpha = Math.min(1, localP * 1.35) * 0.86;
      ctx.drawImage(img, px - w * 0.5, py - h * 0.88, w, h);
    }
  }
  ctx.restore();
}

function drawInvisGround(ctx: CanvasRenderingContext2D, cam: Camera, fx: InvisFx, castX: number, castY: number, r: number, alpha: number) {
  const [cx, cy] = cam.toScreen(castX, castY);
  const rx = r * cam.step[0] * cam.scale * Math.SQRT2;
  const ry = r * cam.step[1] * cam.scale * Math.SQRT2;
  if (rx < 2 || ry < 2) return;
  ctx.save();
  ctx.globalAlpha = alpha * 0.58;
  ctx.drawImage(fx.glow, cx - rx * 1.12, cy - ry * 1.12, rx * 2.24, ry * 2.24);
  ctx.restore();
}

function drawInvisRing(
  ctx: CanvasRenderingContext2D,
  cam: Camera,
  fx: InvisFx | null,
  castX: number,
  castY: number,
  r: number,
  selected: boolean,
  alpha: number,
  now: number,
  reducedMotion: boolean,
) {
  const [cx, cy] = cam.toScreen(castX, castY);
  const rx = r * cam.step[0] * cam.scale * Math.SQRT2;
  const ry = r * cam.step[1] * cam.scale * Math.SQRT2;
  if (rx < 2 || ry < 2) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  // Soft inner rim haze inside the single border ring (matches in-game Invisibility Spell).
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(1, ry / rx);
  const rim = ctx.createRadialGradient(0, 0, rx * 0.58, 0, 0, rx);
  rim.addColorStop(0, "rgba(216,255,198,0.03)");
  rim.addColorStop(0.76, "rgba(210,255,184,0.08)");
  rim.addColorStop(0.96, "rgba(232,255,214,0.24)");
  rim.addColorStop(1, "rgba(232,255,214,0)");
  ctx.beginPath();
  ctx.arc(0, 0, rx, 0, TAU);
  ctx.fillStyle = rim;
  ctx.fill();
  ctx.restore();

  if (fx) {
    // Draw ONLY the single real animated spell_range_marker_invisibility sprite sheet
    // (no second stroked ellipse, so the border is never doubled).
    const sheet = fx.ring;
    const frameIdx = reducedMotion ? 0 : Math.floor((Math.max(0, now) / 1000) * 14) % sheet.count;
    const [fw, fh] = sheet.frame;
    const sx = (frameIdx % sheet.cols) * fw;
    const sy = Math.floor(frameIdx / sheet.cols) * fh;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    // Pass 1: warm pale lime-mint outer bloom on the animated wavy ring.
    ctx.shadowColor = "rgba(182,255,126,.95)";
    ctx.shadowBlur = selected ? 20 : 14;
    ctx.globalAlpha = alpha * (selected ? 1 : 0.92);
    ctx.drawImage(sheet.img, sx, sy, fw, fh, cx - rx, cy - ry, rx * 2, ry * 2);
    // Pass 2: crisp bright white core on the exact same frame so it pops cleanly over grass.
    ctx.shadowColor = "rgba(255,255,255,.95)";
    ctx.shadowBlur = selected ? 8 : 5;
    ctx.globalAlpha = alpha * 0.95;
    ctx.drawImage(sheet.img, sx, sy, fw, fh, cx - rx, cy - ry, rx * 2, ry * 2);
    ctx.restore();
  } else {
    // Brief fallback while the sheet finishes decoding.
    gridEllipse(ctx, cam, castX, castY, r);
    ctx.shadowColor = "rgba(182,255,126,.95)";
    ctx.shadowBlur = 12;
    ctx.strokeStyle = "rgba(255,255,255,.9)";
    ctx.lineWidth = selected ? 2.8 : 2;
    ctx.stroke();
  }
  ctx.restore();
}

function drawRange(ctx: CanvasRenderingContext2D, cam: Camera, b: DocBuilding, impact?: Impact | null) {
  const s = b.defender ? { range: b.defender.engage_range, minimum: 0, air: b.defender.air, ground: b.defender.ground, cone_degrees: 0, heading: 0 } : b.stats;
  if (!s?.range) return;
  const defenderDead = Boolean(b.defender && impact?.defenderDead.has(b.uid));
  const [x, y] = center(b);
  const color = s.air && s.ground ? "232,165,36" : s.air ? "56,189,248" : "255,122,78";
  const cone = s.cone_degrees ? (s.cone_degrees * Math.PI) / 180 : TAU;
  const h = s.heading || 0;
  gridEllipse(ctx, cam, x, y, s.range, cone < TAU ? h - cone / 2 : 0, cone < TAU ? h + cone / 2 : TAU, s.minimum || 0);
  ctx.save();
  if (defenderDead) {
    ctx.setLineDash([6, 5]);
    ctx.fillStyle = `rgba(${color},.03)`;
    ctx.strokeStyle = `rgba(${color},.38)`;
  } else {
    ctx.fillStyle = `rgba(${color},.08)`;
    ctx.strokeStyle = `rgba(${color},.75)`;
  }
  ctx.fill();
  ctx.lineWidth = 1.4;
  ctx.stroke();
  ctx.restore();
}

// ---------- plan drawing ----------
function catmull(points: Vec[], samples = 14): Vec[] {
  if (points.length < 3) {
    if (points.length === 2) { const out: Vec[] = []; for (let i = 0; i <= samples; i++) { const t = i / samples; out.push([points[0][0] + (points[1][0] - points[0][0]) * t, points[0][1] + (points[1][1] - points[0][1]) * t]); } return out; }
    return points;
  }
  const out: Vec[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i - 1] || points[i], p1 = points[i], p2 = points[i + 1], p3 = points[i + 2] || p2;
    for (let j = 0; j < samples; j++) {
      const t = j / samples, t2 = t * t, t3 = t2 * t;
      out.push([
        0.5 * (2 * p1[0] + (-p0[0] + p2[0]) * t + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3),
        0.5 * (2 * p1[1] + (-p0[1] + p2[1]) * t + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3),
      ]);
    }
  }
  out.push(points[points.length - 1]);
  return out;
}

function tracePath(pts: Vec[], progress: number) {
  const path = new Path2D();
  path.moveTo(...pts[0]);
  let end = pts[0];
  if (progress >= 1) {
    for (let i = 1; i < pts.length; i++) path.lineTo(...pts[i]);
    return { path, end: pts[pts.length - 1] };
  }
  const lengths = [0];
  for (let i = 1; i < pts.length; i++) lengths.push(lengths[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const stop = lengths[lengths.length - 1] * progress;
  for (let i = 1; i < pts.length; i++) {
    if (lengths[i] <= stop) { end = pts[i]; path.lineTo(...end); continue; }
    const fraction = (stop - lengths[i - 1]) / (lengths[i] - lengths[i - 1] || 1);
    end = [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * fraction, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * fraction];
    path.lineTo(...end);
    break;
  }
  return { path, end };
}

const finishedPaths = new WeakMap<Vec[], { cam: Camera; revision: number; pts: Vec[]; path: Path2D; end: Vec }>();
export function drawArrow(ctx: CanvasRenderingContext2D, cam: Camera, gridPts: Vec[], color: string, progress = 1, head = true, width = 5, dashed = false, smooth = true) {
  if (gridPts.length < 2) return;
  // Freehand drafts mutate their points in place. Only cache completed strokes.
  const cacheable = smooth && progress === 1;
  let geometry = cacheable ? finishedPaths.get(gridPts) : undefined;
  if (!geometry || geometry.cam !== cam || geometry.revision !== cam.revision) {
    const projected = gridPts.map((point) => cam.toScreen(...point));
    const pts = smooth && projected.length > 2 ? catmull(projected) : projected;
    geometry = { cam, revision: cam.revision, pts, ...tracePath(pts, progress) };
    if (cacheable) finishedPaths.set(gridPts, geometry);
  }
  const { pts, path, end } = geometry;
  ctx.save();
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  if (dashed) ctx.setLineDash([10, 8]);
  ctx.strokeStyle = "rgba(0,0,0,.55)"; ctx.lineWidth = width + 4; ctx.stroke(path);
  ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke(path);
  ctx.setLineDash([]);
  if (head && end && progress > 0.05) {
    // Direction from a point slightly behind the tip so curved arrows aim along the curve.
    let i = Math.max(0, Math.floor((pts.length - 1) * progress) - 2);
    let prev = pts[i];
    if (Math.hypot(end[0] - prev[0], end[1] - prev[1]) < 4) prev = pts[Math.max(0, i - 3)];
    const ang = Math.atan2(end[1] - prev[1], end[0] - prev[0]), L = 10 + width * 2.2;
    ctx.beginPath();
    ctx.moveTo(end[0] + Math.cos(ang) * L * 0.35, end[1] + Math.sin(ang) * L * 0.35);
    ctx.lineTo(end[0] + Math.cos(ang + 2.5) * L, end[1] + Math.sin(ang + 2.5) * L);
    ctx.lineTo(end[0] + Math.cos(ang - 2.5) * L, end[1] + Math.sin(ang - 2.5) * L);
    ctx.closePath();
    ctx.fillStyle = color; ctx.strokeStyle = "rgba(0,0,0,.55)"; ctx.lineWidth = 2; ctx.stroke(); ctx.fill();
  }
  ctx.restore();
}

function itemProgress(R: RenderInput, it: PlanItem, index: number): number {
  if (R.playT === null) return 1;
  const start = R.stepStart.get(it.step);
  if (start === undefined) return 0;
  return (R.playT - start - index * 0.18) / 0.9;
}

function drawPlan(ctx: CanvasRenderingContext2D, cam: Camera, R: RenderInput) {
  const k = cam.scale;
  const iconSize = Math.max(30, Math.min(54, 46 * Math.sqrt(k / 0.4)));
  const perStep = new Map<string, number>();
  const order = R.items.map((it) => { const i = perStep.get(it.step) || 0; perStep.set(it.step, i + 1); return i; });
  const unitsById = new Map<string, Extract<PlanItem, { kind: "unit" }>>();
  const buildingsById = new Map<string, DocBuilding>();
  for (const it of R.items) if (it.kind === "unit") unitsById.set(it.id, it);
  for (const b of R.doc.buildings) buildingsById.set(b.uid, b);

  // Subtle dashed links from placed troops to buildings or defenders they are marked to clear.
  for (let i = 0; i < R.items.length; i++) {
    const it = R.items[i];
    if (it.kind !== "destroy" || !it.byUnitId) continue;
    const priorDone = it.target === "defender" ? R.priorImpact?.defenderDead.has(it.uid) : R.priorImpact?.destroyed.has(it.uid);
    if (priorDone) continue;
    const p = itemProgress(R, it, order[i]);
    if (p <= 0) continue;
    const unit = unitsById.get(it.byUnitId);
    const b = buildingsById.get(it.uid);
    if (!unit || !b) continue;
    const active = R.selectedItem === unit.id || R.selectedItem === it.id || R.linkedUnitId === unit.id;
    const [ux, uy] = cam.toScreen(unit.x, unit.y);
    const [bx, by] = cam.toScreen(...center(b));
    ctx.save();
    ctx.globalAlpha = Math.min(1, p) * (active ? 0.9 : 0.55);
    ctx.setLineDash([6, 5]);
    ctx.lineCap = "round";
    ctx.strokeStyle = "rgba(0,0,0,.45)";
    ctx.lineWidth = active ? 4 : 3;
    ctx.beginPath(); ctx.moveTo(ux, uy - iconSize * 0.25); ctx.lineTo(bx, by); ctx.stroke();
    ctx.strokeStyle = active ? "#ff8a7e" : "#ff5a4e";
    ctx.lineWidth = active ? 2.2 : 1.6;
    ctx.beginPath(); ctx.moveTo(ux, uy - iconSize * 0.25); ctx.lineTo(bx, by); ctx.stroke();
    ctx.restore();
  }

  // Areas first, then strokes, then stickers on top.
  const ranked = R.items.map((it, i) => ({ it, i })).sort((a, b) => rank(a.it) - rank(b.it));
  for (const { it, i } of ranked) {
    const p = itemProgress(R, it, order[i]);
    if (p <= 0) continue;
    const sel = R.selectedItem === it.id;
    if (it.kind === "destroy") {
      const priorDone = it.target === "defender" ? R.priorImpact?.defenderDead.has(it.uid) : R.priorImpact?.destroyed.has(it.uid);
      if (priorDone) continue;
      const b = buildingsById.get(it.uid);
      if (!b) continue;
      if (sel) {
        ctx.save();
        diamond(ctx, cam, b.x, b.y, b.fp);
        ctx.strokeStyle = "#ffd27a";
        ctx.lineWidth = 2.2;
        ctx.stroke();
        ctx.restore();
      }
      continue;
    }
    if (it.kind === "spell") {
      const tint = SPELL_TINT[it.slug] || "#e8a524";
      const r = R.spellRadius(it.slug, it.level);
      const grow = R.playT === null ? 1 : ease(p * 1.4);
      const drop = R.playT === null ? 0 : Math.max(0, 1 - p * 2.2);
      const cast = R.impact?.casts.get(it.id);
      const [castX, castY] = cast || [it.x, it.y];
      if (it.showImpact !== false && !usesTargetGuide(it.slug) && r > 0 && (it.slug !== "fireball" || cast)) {
        if (it.slug === "invisibility_spell") {
          const invisFx = getInvisFx(() => repaintHook.fn());
          drawInvisRing(ctx, cam, invisFx, castX, castY, r * grow, sel, Math.min(1, p * 1.8), R.now, R.reducedMotion);
        } else {
          const freezeActive = it.slug === "freeze_spell"
            && !it.id.startsWith("suggestion-")
            && (R.impact?.hits.get(it.id)?.length ?? 0) > 0
            && Boolean(R.freezeZones?.some((z) => z.id === it.id && z.progress > 0));
          // Once Freeze is showing its expanding frost carpet, only draw the dashed ring while selected or placing.
          if (!freezeActive || sel || it.id === "placement") {
            gridEllipse(ctx, cam, castX, castY, r * grow);
            if (!freezeActive) {
              const baseFill = it.slug === "overgrowth_spell" ? 0.08 : it.slug === "freeze_spell" ? 0.14 : 0.2;
              ctx.fillStyle = hexA(tint, baseFill + (R.playT !== null && p < 1 ? 0.25 * (1 - p) : 0)); ctx.fill();
            }
            ctx.save();
            ctx.setLineDash([7, 6]);
            ctx.lineDashOffset = -R.now / 60;
            ctx.strokeStyle = hexA(tint, sel ? 1 : it.slug === "overgrowth_spell" ? 0.62 : 0.85);
            ctx.lineWidth = sel ? 2.5 : 1.6;
            ctx.stroke();
            ctx.restore();
          }
        }
      }
      const [x, y] = cam.toScreen(it.x, it.y);
      const img = icon(spellIconUrl(it.slug));
      const sz = iconSize * 0.9;
      if (img) {
        ctx.save();
        if (it.id === "placement" || it.id.startsWith("suggestion-")) ctx.globalAlpha = .65;
        ctx.drawImage(img, x - sz / 2, y - sz / 2 - drop * 80, sz, sz);
        if ((it.count ?? 1) > 1) {
          badge(ctx, x + sz * 0.36, y - sz * 0.36 - drop * 80, "×" + it.count, "#d90709", "#fff");
        }
        const maxLv = R.spellMaxLevel?.(it.slug);
        if (it.level !== undefined && maxLv != null && it.level < maxLv) {
          levelPill(ctx, x - sz * 0.32, y + sz * 0.34 - drop * 80, `Lv${it.level}`);
        }
        ctx.restore();
      } else if (isPointSpell(it.slug)) drawSpellPoint(ctx, x, y, tint);
    } else if (it.kind === "arrow" || it.kind === "path") {
      drawArrow(ctx, cam, it.pts, it.color, Math.min(1, R.playT === null ? 1 : ease(p)), it.kind === "arrow", sel ? 7 : 5, false, it.id !== "draft" && (it.kind !== "arrow" || !it.straight));
    } else if (it.kind === "unit") {
      const [x, y] = cam.toScreen(it.x, it.y);
      const s = R.playT === null ? 1 : spring(p * 1.3);
      if (s <= 0.01) continue;
      const sz = iconSize * s;
      const linking = R.linkedUnitId === it.id;
      ctx.save();
      ctx.beginPath(); ctx.ellipse(x, y + 2, sz * 0.36, sz * 0.16, 0, 0, TAU); ctx.fillStyle = "rgba(0,0,0,.35)"; ctx.fill();
      ctx.beginPath(); ctx.arc(x, y - sz * 0.42, sz * 0.5, 0, TAU);
      ctx.fillStyle = linking ? "#ff5a4e" : sel ? "#e8a524" : "rgba(14,14,17,.82)"; ctx.fill();
      ctx.lineWidth = linking ? 2.5 : 2; ctx.strokeStyle = linking || sel ? "#fff" : "rgba(255,255,255,.35)"; ctx.stroke();
      const img = icon(it.art);
      if (img) { ctx.save(); ctx.beginPath(); ctx.arc(x, y - sz * 0.42, sz * 0.46, 0, TAU); ctx.clip(); ctx.drawImage(img, x - sz * 0.46, y - sz * 0.88, sz * 0.92, sz * 0.92); ctx.restore(); }
      if (it.count > 1) { ctx.globalAlpha = Math.min(1, s); badge(ctx, x + sz * 0.38, y - sz * 0.78, "×" + it.count, "#d90709", "#fff"); }
      ctx.restore();
    } else if (it.kind === "text") {
      const [x, y] = cam.toScreen(it.x, it.y);
      ctx.save();
      ctx.globalAlpha = Math.min(1, p);
      ctx.font = "600 14px ClashKing, system-ui";
      const w = ctx.measureText(it.text).width + 20;
      roundRect(ctx, x - w / 2, y - 15, w, 30, 15); ctx.fillStyle = "rgba(14,14,17,.88)"; ctx.fill();
      ctx.lineWidth = sel ? 2 : 1.5; ctx.strokeStyle = it.color; ctx.stroke();
      ctx.fillStyle = "#fff"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(it.text, x, y + 1);
      ctx.restore();
    }
  }
}
const rank = (it: PlanItem) => (it.kind === "spell" ? 0 : it.kind === "arrow" || it.kind === "path" ? 1 : it.kind === "destroy" ? 1.5 : 2);

export function spellIconUrl(slug: string) {
  return isEquipmentSlug(slug) ? `${CDN}/equipment/${slug}.webp` : `${CDN}/spells/${slug}.webp`;
}
function hexA(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function drawIdea(ctx: CanvasRenderingContext2D, cam: Camera, idea: Approach, now: number) {
  const colors = idea.line_colors || ["#ffcf94", "#89e5ff", "#c8a0ff"];
  (idea.lines || []).forEach((line, i) => {
    if (line.length >= 2) drawArrow(ctx, cam, line, colors[i % colors.length], 1, true, 4, true, idea.kind !== "rc_charge");
  });
  const ringPalette = ["#ffcf94", "#e8a524", "#c8a0ff"];
  (idea.rings || []).forEach((ring: unknown, idx: number) => {
    const r = ring as { xy?: Vec; center?: Vec; radius?: number; r?: number } | number[];
    let c: Vec | undefined, rad: number | undefined;
    if (Array.isArray(r)) { c = [r[0], r[1]]; rad = r[2]; } else { c = r.xy || r.center; rad = r.radius ?? r.r; }
    if (!c || !rad) return;
    // Invis rings (4.0 tiles after the impact ring) tint violet so Fireball + Quake + Invis read clearly.
    const tint = idx > 0 && Math.abs(rad - 4) < 0.25 ? "#c8a0ff" : ringPalette[Math.min(idx, ringPalette.length - 1)];
    gridEllipse(ctx, cam, c[0], c[1], rad);
    ctx.fillStyle = hexA(tint, 0.13); ctx.fill();
    ctx.save(); ctx.setLineDash([6, 5]); ctx.lineDashOffset = -now / 70; ctx.strokeStyle = hexA(tint, 0.9); ctx.lineWidth = 1.6; ctx.stroke(); ctx.restore();
  });
  // Approach coordinates from openings/suggest are already continuous tile centers (e.g. drop = cell + 0.5).
  const markers = idea.markers || (idea.points || []).map((xy, i) => ({ xy, label: ["Start", "Next", "Then"][i] || "", color: colors[i % colors.length] }));
  for (const m of markers) {
    const [x, y] = cam.toScreen(m.xy[0], m.xy[1]);
    ctx.beginPath(); ctx.arc(x, y, 8, 0, TAU); ctx.fillStyle = m.color || "#ffcf94"; ctx.fill();
    ctx.lineWidth = 2.5; ctx.strokeStyle = "#140f0a"; ctx.stroke();
    if (m.label) {
      ctx.font = "600 12px ClashKing, system-ui";
      const w = ctx.measureText(m.label).width + 14;
      roundRect(ctx, x + 12, y - 11, w, 22, 11); ctx.fillStyle = "rgba(14,14,17,.9)"; ctx.fill();
      ctx.fillStyle = m.color || "#ffcf94"; ctx.fillText(m.label, x + 19, y + 4);
    }
  }
}
