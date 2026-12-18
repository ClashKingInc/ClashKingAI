// The map controller: one camera, one canvas, and the logic that turns store
// state into a RenderInput. React components only call into this module, so
// pointer handling and painting never wait on React renders.
import type { Approach, Vec } from "../api";
import { ideaItems } from "../idea";
import { type Doc, type DocBuilding, EMPTY_SEL, buildingPlacement, center } from "../edit";
import { computeImpact, itemsUpTo, orderedSteps, spellMaxLevelFor, spellRadiusFor, type Impact, type PlanItem } from "../plan";
import { S, useStore, canEdit, type State } from "../store";
import { Camera } from "./camera";
import { deploymentEdges } from "./deployment";
import { type CatalogSprite, type LoadedKit, type WallLevelArt, type SuperchargeArt, catalogSprite, loadLayoutKit, loadSuperchargeArt, loadWallLevel, spriteKey } from "./kit";
import { type CachedBoard, type FreezeSpot, type RenderInput, drawBoard, drawScene, repaintHook } from "./render";

export const cam = new Camera();
cam.setTurn(S().turn);
useStore.subscribe((next, prev) => {
  if (next.turn !== prev.turn) cam.setTurn(next.turn);
});
let canvas: HTMLCanvasElement | null = null;
let ctx: CanvasRenderingContext2D | null = null;
let raf = 0;
let paintRevision = 0;
let board: (CachedBoard & { key: unknown[] }) | null = null;
let superchargeArt: SuperchargeArt | null = null;
let loadingSupercharges = false;
let superchargeTimer = 0;
let motionPreference: MediaQueryList | null = null;
let kit: LoadedKit | null = null;
let kitKey = "";
let installedKitKey = "";
const catalog = new Map<string, CatalogSprite | null>();
const wallCatalog = new Map<number, WallLevelArt | null>();
let sourceImg: HTMLImageElement | null = null;
let sourceUrl = "";

/** Transient interaction state painted on top of the store (never persisted). */
export const transient = {
  ghost: null as RenderInput["ghost"],
  marquee: null as RenderInput["marquee"],
  brush: null as Vec | null,
  brushColor: "rgba(232,165,36,.45)",
  draftDoc: null as Doc | null,
  buildingPointer: null as Vec | null,
  draftItem: null as PlanItem | null,
  placement: null as PlanItem | null,
  erasedItems: null as Set<string> | null,
  /** Live building uids swept during a Destroy-tool drag before pointerup commits them. */
  draftDestroyUids: null as Set<string> | null,
  /** Live position of a plan item being dragged; committed only on pointerup so a 2nd finger pinch cancels cleanly. */
  dragItem: null as PlanItem | null,
  /** Snapped deployment tile preview while hovering, aiming, or dragging a tile-snapped unit/equipment. */
  deployTile: null as { cell: Vec; blocked: boolean } | null,
  hoverIdea: null as number | null,
};

/** Direct DOM callback for desktop hover readout (zero React re-renders per mouse move). */
// Inline editors follow the camera without a React render on every map frame.
export const labelPositionHook: { fn: () => void } = { fn: () => {} };

export const hoverHook: { fn: (text: string) => void } = { fn: () => {} };

export function attachCanvas(el: HTMLCanvasElement | null, cursors?: HTMLCanvasElement) {
  clearTimeout(superchargeTimer);
  superchargeTimer = 0;
  motionPreference?.removeEventListener("change", requestRender);
  motionPreference = el ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  motionPreference?.addEventListener("change", requestRender);
  canvas = el;
  board = null;
  ctx = el?.getContext("2d") || null;
  repaintHook.fn = () => { paintRevision++; requestRender(); };
  requestRender();
}

export function requestRender() {
  if (!raf) raf = requestAnimationFrame(frame);
}

let lastAnimated = false;
const OVERGROWTH_EMERGE_MS = 560;
const FREEZE_EXPAND_MS = 420;
const FREEZE_SHRINK_MS = 380;
let prevOvergrown = new Set<string>();
const overgrowthStart = new Map<string, number>();

type FreezeAnimState = { id: string; x: number; y: number; r: number; value: number; target: 0 | 1; updatedAt: number };
type FreezeSpotState = { gx: number; gy: number; hash: number; value: number; target: 0 | 1; updatedAt: number };
const freezeStates = new Map<string, FreezeAnimState>();
const freezeSpotStates = new Map<string, FreezeSpotState>();
const FROST_CELL_STEP = 1.35;

function frostHash(ix: number, iy: number): number {
  let h = (ix * 374761393 + iy * 668265263) ^ 0x5bd1e995;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
}

function spotCoords(ix: number, iy: number): { gx: number; gy: number; hash: number } {
  const hash = frostHash(ix, iy);
  const jx = (((hash & 255) / 255) - 0.5) * 0.55;
  const jy = ((((hash >>> 8) & 255) / 255) - 0.5) * 0.55;
  return { gx: (ix + 0.5 + jx) * FROST_CELL_STEP, gy: (iy + 0.5 + jy) * FROST_CELL_STEP, hash };
}

function collectCoveredSpots(zones: { x: number; y: number; r: number }[]): Map<string, { gx: number; gy: number; hash: number; frac: number }> {
  const covered = new Map<string, { gx: number; gy: number; hash: number; frac: number }>();
  for (const z of zones) {
    const minIx = Math.floor((z.x - z.r) / FROST_CELL_STEP) - 1;
    const maxIx = Math.ceil((z.x + z.r) / FROST_CELL_STEP) + 1;
    const minIy = Math.floor((z.y - z.r) / FROST_CELL_STEP) - 1;
    const maxIy = Math.ceil((z.y + z.r) / FROST_CELL_STEP) + 1;
    for (let ix = minIx; ix <= maxIx; ix++) {
      for (let iy = minIy; iy <= maxIy; iy++) {
        const pt = spotCoords(ix, iy);
        const dist = Math.hypot(pt.gx - z.x, pt.gy - z.y);
        if (dist > z.r * 0.96) continue;
        const key = `${ix},${iy}`;
        const frac = dist / Math.max(0.1, z.r);
        const prev = covered.get(key);
        if (!prev || frac < prev.frac) covered.set(key, { ...pt, frac });
      }
    }
  }
  return covered;
}

function syncFreezeAnimations(input: RenderInput, now: number): boolean {
  const impact = input.impact;
  const activeItems = new Map<string, { x: number; y: number; r: number }>();
  for (const it of input.items) {
    if (it.kind !== "spell" || it.slug !== "freeze_spell" || it.showImpact === false) continue;
    if (it.id.startsWith("suggestion-")) continue;
    if ((impact?.hits.get(it.id)?.length ?? 0) <= 0) continue;
    const r = input.spellRadius(it.slug, it.level);
    if (r <= 0) continue;
    const cast = impact?.casts.get(it.id);
    const [x, y] = cast || [it.x, it.y];
    activeItems.set(it.id, { x, y, r });
  }

  if (input.reducedMotion) {
    freezeStates.clear();
    freezeSpotStates.clear();
    if (activeItems.size) {
      const zList = [...activeItems.values()];
      input.freezeZones = [...activeItems.entries()].map(([id, z]) => ({ id, ...z, progress: 1 }));
      input.freezeSpots = [...collectCoveredSpots(zList).values()].map((s) => ({ gx: s.gx, gy: s.gy, hash: s.hash, progress: 1 }));
    }
    return false;
  }

  // During playback, compute freeze expand progress deterministically from each landed spell's timestamp.
  if (input.playT !== null) {
    const zones: NonNullable<RenderInput["freezeZones"]> = [];
    const spotMap = new Map<string, FreezeSpot>();
    let animating = false;
    for (const it of input.items) {
      const z = activeItems.get(it.id);
      if (!z) continue;
      const start = (input.stepStart.get(it.step) ?? 0) + 0.5;
      const progress = Math.max(0, Math.min(1, (input.playT - start) / (FREEZE_EXPAND_MS / 1000)));
      if (progress <= 0) continue;
      zones.push({ id: it.id, ...z, progress });
      if (progress < 1) animating = true;
      for (const [key, sp] of collectCoveredSpots([z])) {
        const localP = Math.max(0, Math.min(1, (progress - sp.frac * 0.25) / 0.65));
        if (localP <= 0) continue;
        const prev = spotMap.get(key);
        if (!prev || localP > prev.progress) spotMap.set(key, { gx: sp.gx, gy: sp.gy, hash: sp.hash, progress: localP });
      }
    }
    if (zones.length) input.freezeZones = zones;
    if (spotMap.size) input.freezeSpots = [...spotMap.values()];
    freezeStates.clear();
    freezeSpotStates.clear();
    return animating;
  }

  // Seamless handoff when clicking to place a hovered Freeze preview so it doesn't replay from 0.
  const prevPlacement = freezeStates.get("placement");
  if (prevPlacement && !activeItems.has("placement")) {
    for (const [id, z] of activeItems) {
      if (!freezeStates.has(id) && Math.hypot(z.x - prevPlacement.x, z.y - prevPlacement.y) < 1.5) {
        freezeStates.set(id, { id, ...z, value: prevPlacement.value, target: 1, updatedAt: now });
        freezeStates.delete("placement");
        break;
      }
    }
  }

  for (const [id, z] of activeItems) {
    const cur = freezeStates.get(id);
    if (cur) {
      cur.x = z.x;
      cur.y = z.y;
      cur.r = z.r;
      cur.target = 1;
    } else {
      freezeStates.set(id, { id, ...z, value: 0, target: 1, updatedAt: now });
    }
  }
  for (const [id, state] of freezeStates) {
    if (!activeItems.has(id)) state.target = 0;
  }

  // World-anchored frost spots: moving Freeze across the base expands frost onto newly
  // covered ground tiles while old tiles smoothly melt & un-expand behind it.
  const coveredSpots = collectCoveredSpots([...activeItems.values()]);
  for (const [key, sp] of coveredSpots) {
    const cur = freezeSpotStates.get(key);
    if (cur) {
      cur.target = 1;
    } else {
      // Slight radial stagger so newly dropped Freeze visibly ripples outward from center to edge.
      freezeSpotStates.set(key, { gx: sp.gx, gy: sp.gy, hash: sp.hash, value: -sp.frac * 0.28, target: 1, updatedAt: now });
    }
  }
  for (const [key, state] of freezeSpotStates) {
    if (!coveredSpots.has(key)) state.target = 0;
  }

  const zones: NonNullable<RenderInput["freezeZones"]> = [];
  let animating = false;
  for (const [id, state] of [...freezeStates.entries()]) {
    const dt = Math.max(0, Math.min(80, now - state.updatedAt));
    state.updatedAt = now;
    if (state.target === 1 && state.value < 1) {
      state.value = Math.min(1, state.value + dt / FREEZE_EXPAND_MS);
    } else if (state.target === 0 && state.value > 0) {
      state.value = Math.max(0, state.value - dt / FREEZE_SHRINK_MS);
    }
    if (state.target === 0 && state.value <= 0.001) {
      freezeStates.delete(id);
      continue;
    }
    zones.push({ id: state.id, x: state.x, y: state.y, r: state.r, progress: state.value });
    if (state.value !== state.target) animating = true;
  }

  const spots: FreezeSpot[] = [];
  for (const [key, state] of [...freezeSpotStates.entries()]) {
    const dt = Math.max(0, Math.min(80, now - state.updatedAt));
    state.updatedAt = now;
    if (state.target === 1 && state.value < 1) {
      state.value = Math.min(1, state.value + dt / 340);
    } else if (state.target === 0 && state.value > 0) {
      state.value = Math.max(0, state.value - dt / 400);
    }
    if (state.target === 0 && state.value <= 0.001) {
      freezeSpotStates.delete(key);
      continue;
    }
    if (state.value > 0) {
      spots.push({ gx: state.gx, gy: state.gy, hash: state.hash, progress: state.value });
    }
    if (state.value !== state.target) animating = true;
  }

  if (zones.length) input.freezeZones = zones;
  if (spots.length) input.freezeSpots = spots;
  return animating;
}

function syncOvergrowthAnimations(input: RenderInput, now: number): boolean {
  const impact = input.impact;
  if (!impact || input.reducedMotion) {
    prevOvergrown.clear();
    overgrowthStart.clear();
    return false;
  }
  const curr = new Set<string>();
  for (const [uid, status] of impact.statuses) {
    if (status === "overgrown" && !impact.destroyed.has(uid)) curr.add(uid);
  }
  // During playback, drive vine emerge progress deterministically from each landed
  // Overgrowth spell's time since impact so play, pause, and scrubbing stay in sync.
  if (input.playT !== null) {
    const anim = new Map<string, number>();
    let active = false;
    for (const uid of curr) {
      let best = 1;
      for (const it of input.items) {
        if (it.kind !== "spell" || it.slug !== "overgrowth_spell") continue;
        if (!impact.hits.get(it.id)?.includes(uid)) continue;
        const start = (input.stepStart.get(it.step) ?? 0) + 0.5;
        const p = Math.max(0, Math.min(1, (input.playT - start) / (OVERGROWTH_EMERGE_MS / 1000)));
        best = Math.min(best, p);
      }
      if (best < 1) {
        anim.set(uid, best);
        active = true;
      }
    }
    if (anim.size) input.overgrowthAnim = anim;
    prevOvergrown = curr;
    return active;
  }
  for (const uid of curr) {
    if (!prevOvergrown.has(uid)) overgrowthStart.set(uid, now);
  }
  for (const uid of [...overgrowthStart.keys()]) {
    if (!curr.has(uid)) overgrowthStart.delete(uid);
  }
  prevOvergrown = curr;
  const anim = new Map<string, number>();
  let active = false;
  for (const uid of curr) {
    const started = overgrowthStart.get(uid);
    if (started === undefined) continue;
    const elapsed = now - started;
    if (elapsed < OVERGROWTH_EMERGE_MS) {
      anim.set(uid, Math.max(0, Math.min(1, elapsed / OVERGROWTH_EMERGE_MS)));
      active = true;
    } else {
      overgrowthStart.delete(uid);
    }
  }
  if (anim.size) input.overgrowthAnim = anim;
  return active;
}

function frame(now: number) {
  raf = 0;
  if (!canvas || !ctx) return;
  const st = S();
  labelPositionHook.fn();
  if (!st.doc || !st.scan) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height); return; }
  const input = buildInput(st, now);
  const animatingOvergrowth = syncOvergrowthAnimations(input, now);
  const animatingFreeze = syncFreezeAnimations(input, now);
  const animatingFx = animatingOvergrowth || animatingFreeze;
  let visibleCharges: boolean;
  if (input.ghost || animatingFx || (transient.placement && st.placing) || transient.dragItem || transient.erasedItems || transient.draftDestroyUids?.size) {
    // Clear any pre-animation cached board so the first settled frame bakes the final FX state cleanly.
    if (animatingFx) board = null;
    visibleCharges = drawScene(ctx, cam, input);
  } else {
    // Strokes, labels, playback progress between step landings, and peer events do not change
    // terrain or building sprites. Use stable store references + memoized `input.impact` so
    // 30 FPS supercharges, Invisibility, and playback reuse the cached static board.
    const key = [input.doc, input.kit, input.sel, input.editing, input.coverage, input.ranges, input.deployment, input.impact, input.priorImpact,
      st.plan, st.activeStep, st.hidePreviousSteps, st.mode, Boolean(st.playback), st.spells, st.activeIdea, transient.hoverIdea, input.idea, input.superchargeArt, paintRevision,
      canvas.width, canvas.height, cam.turn, ...cam.gridMatrix()];
    if (!board || !key.every((value, i) => value === board!.key[i])) {
      const image = board?.image || document.createElement("canvas");
      const foreground = input.superchargeArt && input.doc.buildings.some((b) => b.supercharged)
        ? board?.foreground || document.createElement("canvas") : undefined;
      for (const layer of foreground ? [image, foreground] : [image]) {
        if (layer.width !== canvas.width) layer.width = canvas.width;
        if (layer.height !== canvas.height) layer.height = canvas.height;
      }
      const charges = drawBoard(image.getContext("2d")!, cam, input, foreground?.getContext("2d") ?? undefined);
      board = { key, image, foreground, charges };
    }
    visibleCharges = drawScene(ctx, cam, input, board);
  }
  const playing = !!st.playback && st.playback.pausedAt === undefined;
  const animated = playing || animatingFx;
  if (playing && st.playback && (now - st.playback.started) / 1000 > st.playback.duration + 0.6) useStore.setState({ playback: null });
  if (animated || lastAnimated) requestRender();
  lastAnimated = animated;
  if (visibleCharges && !input.reducedMotion && !animated) {
    if (!superchargeTimer) superchargeTimer = window.setTimeout(() => {
      superchargeTimer = 0;
      requestRender();
    }, 1000 / 30);
  } else {
    clearTimeout(superchargeTimer);
    superchargeTimer = 0;
  }
}

export function spellRadius(slug: string, level?: number) {
  return spellRadiusFor(slug, S().spells, level);
}

export function spellMaxLevel(slug: string) {
  return spellMaxLevelFor(slug, S().spells);
}

type ImpactState = Pick<State, "plan" | "doc" | "activeStep" | "spells" | "mode" | "battleMode"> & { hidePreviousSteps?: boolean };
type ImpactMemo = { plan: State["plan"]; key: unknown[]; items: PlanItem[]; value: Impact | null };
let impactMemo: ImpactMemo | null = null, priorMemo: ImpactMemo | null = null;

function activeStepGuideIndex(items: PlanItem[], activeStep: string): number {
  const idx = items.findIndex((item) => item.step === activeStep);
  return idx === -1 ? items.length : idx;
}

function memoizedImpact(st: ImpactState, prior: boolean) {
  const memo = prior ? priorMemo : impactMemo;
  const hidePrev = !prior && Boolean(st.hidePreviousSteps);
  const key = [st.doc, st.activeStep, st.spells, st.mode, st.battleMode, hidePrev];
  const sameBoard = memo && key.every((value, i) => value === memo.key[i]);
  if (sameBoard && st.plan === memo.plan) return memo.value;
  const items = itemsUpTo(st.plan, st.activeStep).filter((item) =>
    (!prior || item.step !== st.activeStep) && (item.kind === "spell" || item.kind === "unit" || item.kind === "destroy"));
  const guidesFrom = hidePrev ? activeStepGuideIndex(items, st.activeStep) : 0;
  const value = sameBoard && items.length === memo.items.length && items.every((item, i) => item === memo.items[i])
    ? memo.value : st.mode === "plan" && st.doc && items.length ? computeImpact(st.doc, items, st.spells, st.battleMode, guidesFrom) : null;
  const next = { plan: st.plan, key, items, value };
  if (prior) priorMemo = next; else impactMemo = next;
  return value;
}

export const currentImpact = (st: ImpactState) => memoizedImpact(st, false);
export const priorStepImpact = (st: ImpactState) => memoizedImpact(st, true);

// During playback and video export, the set of landed steps only changes every ~2.4 s.
// Memoize the ordered plan items and landed impact by landed item count so 60 FPS playback
// avoids rerunning computeImpact() and preserves `input.impact` identity for the board cache.
let playbackOrderMemo: { plan: State["plan"]; items: PlanItem[] } | null = null;
let playbackImpactMemo: { key: unknown[]; value: Impact | null } | null = null;
function playbackImpactFor(
  doc: Doc,
  plan: State["plan"],
  spells: State["spells"],
  battleMode: string,
  stepStart: Map<string, number>,
  playT: number,
): Impact | null {
  if (!playbackOrderMemo || playbackOrderMemo.plan !== plan) {
    playbackOrderMemo = { plan, items: itemsUpTo(plan, null) };
  }
  const all = playbackOrderMemo.items;
  let landedCount = 0;
  for (let i = 0; i < all.length; i++) {
    if (playT >= (stepStart.get(all[i]!.step) ?? 0) + 0.5) landedCount++;
  }
  const key = [doc, plan, spells, battleMode, landedCount];
  if (playbackImpactMemo && key.every((v, i) => v === playbackImpactMemo!.key[i])) {
    return playbackImpactMemo.value;
  }
  const landed = landedCount ? all.filter((item) => playT >= (stepStart.get(item.step) ?? 0) + 0.5) : [];
  const value = landed.length ? computeImpact(doc, landed, spells, battleMode) : null;
  playbackImpactMemo = { key, value };
  return value;
}
let coverageMemo: { doc: Doc | null; plane: string; mode: string; value: Float32Array | null } = { doc: null, plane: "", mode: "", value: null };
export function coverage(doc: Doc, plane: "ground" | "air", modeId: string): Float32Array {
  if (coverageMemo.doc === doc && coverageMemo.plane === plane && coverageMemo.mode === modeId && coverageMemo.value) return coverageMemo.value;
  const bm = S().scan?.battle_modes?.find((m) => m.id === modeId) || { building_damage: 1, hero_damage: 1, guardian_damage: 1 };
  const out = new Float32Array(1936);
  for (const b of doc.buildings) {
    const s = b.defender ? { ...b.stats, range: b.defender.engage_range, dps: b.defender.dps, air: b.defender.air, ground: b.defender.ground, minimum: 0, cone_degrees: 0 } : b.stats;
    const per = b.defender ? b.defender.dps : ((b.stats as { coverage_dps?: number } | undefined)?.coverage_dps ?? s?.dps);
    if (!s?.range || !per) continue;
    if (plane === "air" ? !s.air : !s.ground) continue;
    const mult = b.defender?.damage_kind === "guardian" ? bm.guardian_damage : b.defender ? bm.hero_damage : bm.building_damage;
    const [cx, cy] = center(b);
    const coneLimit = Math.cos(((s.cone_degrees || 360) * Math.PI) / 360);
    for (let i = 0; i < 1936; i++) {
      const dx = Math.floor(i / 44) + 0.5 - cx, dy = (i % 44) + 0.5 - cy, d = Math.hypot(dx, dy);
      if (d > s.range || d < (s.minimum || 0)) continue;
      if (s.cone_degrees && dx * Math.cos(s.heading || 0) + dy * Math.sin(s.heading || 0) < d * coneLimit) continue;
      out[i] += per * mult;
    }
  }
  coverageMemo = { doc, plane, mode: modeId, value: out };
  return out;
}

const suggestedPlacements = new WeakMap<Approach, { items: PlanItem[]; highlights: Approach | null }>();
let suggestedImpact: { key: unknown[]; value: Impact } | null = null;
function previewPlacements(idea: Approach) {
  let draft = suggestedPlacements.get(idea);
  if (!draft) {
    draft = {
      items: ideaItems(idea, "suggestion", (index) => "suggestion-" + index),
      // RC and Flinger simulations also provide observed kills. Keep those
      // highlights while the regular renderer shows the proposed placements.
      highlights: idea.kind === "rc_charge" || idea.kind === "flinger"
        ? { ...idea, points: [], markers: [], lines: [], rings: [] } : null,
    };
    suggestedPlacements.set(idea, draft);
  }
  return draft;
}

function buildInput(st: State, now: number, previews = true): RenderInput {
  const doc = (previews && transient.draftDoc) || st.doc!;
  ensureKit(st);
  const th = doc.buildings.find((b) => b.family === "town_hall");
  const thCenter = th ? center(th) : null;
  const add = previews && st.mode === "edit" && st.editTool === "add" && canEdit(st) ? st.addSpec : null;
  const landing = add && transient.buildingPointer ? buildingPlacement(doc, add.fp, transient.buildingPointer) : null;
  const buildingPreview: DocBuilding | null = add && landing
    ? { uid: "", src: null, family: add.family, level: add.level, fp: add.fp, x: landing.x, y: landing.y, attributes: {} }
    : null;
  ensureCatalog(doc, cam.turn, st.scan!.id, st.sceneryOverride, thCenter, buildingPreview);
  ensureWallArtwork(doc.walls);
  const reducedMotion = !st.superchargeAnimation || (motionPreference?.matches ?? false);
  if (!loadingSupercharges && !superchargeArt && !reducedMotion && doc.buildings.some((b) => b.supercharged)) {
    loadingSupercharges = true;
    void loadSuperchargeArt().then((art) => {
      superchargeArt = art;
      requestRender();
    }).catch(() => {
      loadingSupercharges = false;
    });
  }
  ensureSource(st);
  const playT = st.playback ? (st.playback.pausedAt !== undefined ? st.playback.pausedAt : (now - st.playback.started) / 1000) : null;
  const stepStart = new Map<string, number>();
  let items: PlanItem[] = [];
  if (st.mode === "plan" || st.playback) {
    if (st.playback) {
      orderedSteps(st.plan).forEach((s, i) => stepStart.set(s.id, 0.4 + i * stepSeconds));
      items = Object.values(st.plan.items);
    } else items = itemsUpTo(st.plan, st.activeStep);
    if (previews && transient.erasedItems) items = items.filter((i) => !transient.erasedItems!.has(i.id));
    if (previews && transient.dragItem) items = items.map((i) => (i.id === transient.dragItem!.id ? transient.dragItem! : i));
    if (previews && transient.draftItem) items = [...items, transient.draftItem];
    if (previews && transient.draftDestroyUids?.size) {
      const linked = st.destroyUnitId && st.plan.items[st.destroyUnitId]?.step === st.activeStep ? st.destroyUnitId : undefined;
      for (const uid of transient.draftDestroyUids) {
        items = [...items, { id: "draft-destroy-" + uid, step: st.activeStep, kind: "destroy", uid, ...(linked ? { byUnitId: linked } : {}) }];
      }
    }
  }
  let impact = st.mode === "plan" ? currentImpact(st) : null;
  if (previews && st.mode === "plan" && !st.playback && transient.placement && st.placing && !transient.dragItem) {
    const placement = transient.placement;
    if (placement.kind === "spell" || placement.kind === "unit") {
      items = [...items, { ...placement, showImpact: st.newItemImpact }];
    }
  }
  const prior = memoizedImpact(st, true);
  if (st.playback && playT !== null) {
    impact = playbackImpactFor(doc, st.plan, st.spells, st.battleMode, stepStart, playT);
  } else if (previews && (transient.dragItem || (transient.placement && st.placing) || transient.erasedItems || transient.draftDestroyUids?.size)) {
    const guidesFrom = st.hidePreviousSteps ? activeStepGuideIndex(items, st.activeStep) : 0;
    impact = computeImpact(doc, items, st.spells, st.battleMode, guidesFrom);
  }
  if (!st.playback && st.mode === "plan" && st.hidePreviousSteps) {
    // Keep cumulative destruction/damage in `impact` & `prior`, while rendering
    // only the active step's annotations, placements, and guides on the canvas.
    items = items.filter((i) => i.step === st.activeStep);
  }
  const ideaIndex = transient.hoverIdea ?? st.activeIdea;
  let idea = previews && st.mode === "plan" && !st.playback && ideaIndex !== null ? st.ideas?.[ideaIndex] : null;
  if (idea && !st.placing && !transient.dragItem && !transient.draftItem && !transient.erasedItems) {
    const { items: draft, highlights } = previewPlacements(idea);
    if (draft.some((item) => item.kind === "spell")) {
      // Drafts simulate the proposed section at its eventual position without
      // writing to the plan or broadcasting to anyone else in the room.
      const key = [doc, st.plan, draft, st.spells, st.battleMode];
      if (!suggestedImpact || key.some((value, index) => value !== suggestedImpact!.key[index])) {
        suggestedImpact = { key, value: computeImpact(doc, [...itemsUpTo(st.plan, null), ...draft], st.spells, st.battleMode) };
      }
      impact = suggestedImpact.value;
      items = [...items, ...draft];
      idea = highlights;
    }
  }
  return {
    doc, kit, catalog, wallCatalog, superchargeArt,
    reducedMotion,
    sel: st.sel, ghost: transient.ghost, editing: st.mode === "edit",
    coverage: st.layers.ground ? coverage(doc, "ground", st.battleMode) : st.layers.air ? coverage(doc, "air", st.battleMode) : null,
    coverageTint: st.layers.air ? "air" : "ground",
    heat: null,
    deployment: st.mapView === "deployment" ? deploymentEdges(doc) : null,
    // Clicking a building in Edit or Plan mode always shows its range without needing a separate range layer toggle.
    ranges: st.playback ? null : (st.mode === "plan" || st.mode === "edit" ? "selected" : null),
    compare: st.layers.compare && sourceImg && st.scan?.source?.alignment ? { img: sourceImg, source: st.scan.source, opacity: st.compareOpacity } : null,
    items, impact, priorImpact: st.playback ? null : prior, playT, stepStart, selectedItem: st.selectedItem,
    linkedUnitId: !st.playback && st.mode === "plan" && st.planTool === "destroy" ? st.destroyUnitId : null,
    idea: idea || null,
    buildingPreview, buildingPreviewBlocked: landing?.valid === false, deployTile: previews ? transient.deployTile : null, marquee: transient.marquee, brush: transient.brush, brushColor: transient.brushColor,
    now, spellRadius, spellMaxLevel,
    thCenter,
  };
}
export const stepSeconds = 2.4;
export function playbackDuration() { return 0.4 + orderedSteps(S().plan).length * stepSeconds + 0.8; }

function ensureKit(st: State) {
  const scan = st.scan!;
  const sc = st.sceneryOverride || "";
  const key = `${scan.id}/${cam.turn}/${sc}`;
  if (key === kitKey) return;
  kitKey = key;
  if (!kit) { cam.step = scan.scene.step; cam.sceneOrigin = scan.scene.origin; }
  const wanted = key;
  loadLayoutKit(scan, st.doc!, cam.turn, sc || null, () => {
    if (kitKey === wanted) {
      paintRevision++;
      requestRender();
    }
  }).then((k) => {
    if (kitKey === wanted) {
      catalog.clear();
      kit = k;
      installedKitKey = wanted;
      cam.step = k.scene.step;
      cam.sceneOrigin = k.scene.origin;
      cam.sync();
      requestRender();
    }
  }).catch(() => {
    if (kitKey === wanted) S().flash("Couldn’t load this scenery.", "error");
  });
}
function ensureCatalog(doc: Doc, turn: number, scanId: string, scenery: string | null, thCenter: Vec | null, preview: DocBuilding | null) {
  if (!kit || kitKey !== installedKitKey) return;
  const keyForRequest = installedKitKey;
  for (const b of preview ? [...doc.buildings, preview] : doc.buildings) {
    const key = spriteKey(b, turn, thCenter);
    if (catalog.has(key)) continue;
    catalog.set(key, null);
    catalogSprite(b, turn, scanId, scenery, thCenter).then((c) => {
      if (installedKitKey === keyForRequest) {
        if (c) catalog.set(key, c);
        else catalog.delete(key);
      }
      paintRevision++;
      requestRender();
    });
  }
}
function ensureWallArtwork(walls: Doc["walls"]) {
  // The same native images serve all rotations, room updates and scenery scales.
  for (const level of new Set(Object.values(walls))) {
    if (wallCatalog.has(level)) continue;
    wallCatalog.set(level, null);
    void loadWallLevel(level).then((art) => {
      wallCatalog.set(level, art);
      paintRevision++;
      requestRender();
    }).catch(() => { /* Keep the connected placeholder when artwork is unavailable. */ });
  }
}
let sourceObjectUrl = "";
function ensureSource(st: State) {
  const url = st.scan?.source?.url || "";
  if (!st.layers.compare || url === sourceUrl) return;
  sourceUrl = url;
  sourceImg = null;
  if (sourceObjectUrl) { URL.revokeObjectURL(sourceObjectUrl); sourceObjectUrl = ""; }
  if (!url) return;
  void fetch(url)
    .then((res) => (res.ok ? res.blob() : null))
    .then((blob) => {
      if (!blob || sourceUrl !== url) return;
      const objUrl = URL.createObjectURL(blob);
      sourceObjectUrl = objUrl;
      const img = new Image();
      img.onload = () => { if (sourceUrl === url) { sourceImg = img; requestRender(); } };
      img.src = objUrl;
    })
    .catch(() => { /* ignore source load failure */ });
}

export function resetKit() { kitKey = installedKitKey = ""; kit = null; catalog.clear(); }

function populateDeterministicFx(input: RenderInput) {
  const impact = input.impact;
  if (!impact) return;
  const activeFreeze = new Map<string, { x: number; y: number; r: number }>();
  for (const it of input.items) {
    if (it.kind !== "spell" || it.slug !== "freeze_spell" || it.showImpact === false) continue;
    if (it.id.startsWith("suggestion-")) continue;
    if ((impact.hits.get(it.id)?.length ?? 0) <= 0) continue;
    const r = input.spellRadius(it.slug, it.level);
    if (r <= 0) continue;
    const cast = impact.casts.get(it.id);
    const [x, y] = cast || [it.x, it.y];
    activeFreeze.set(it.id, { x, y, r });
  }
  if (input.playT === null || input.reducedMotion) {
    if (activeFreeze.size) {
      input.freezeZones = [...activeFreeze.entries()].map(([id, z]) => ({ id, ...z, progress: 1 }));
      input.freezeSpots = [...collectCoveredSpots([...activeFreeze.values()]).values()]
        .map((s) => ({ gx: s.gx, gy: s.gy, hash: s.hash, progress: 1 }));
    }
    return;
  }
  // Animated video export: compute Freeze expand & Overgrowth emerge deterministically from playT
  // without mutating the interactive canvas's animation state maps.
  const zones: NonNullable<RenderInput["freezeZones"]> = [];
  const spotMap = new Map<string, FreezeSpot>();
  for (const it of input.items) {
    const z = activeFreeze.get(it.id);
    if (!z) continue;
    const start = (input.stepStart.get(it.step) ?? 0) + 0.5;
    const progress = Math.max(0, Math.min(1, (input.playT - start) / (FREEZE_EXPAND_MS / 1000)));
    if (progress <= 0) continue;
    zones.push({ id: it.id, ...z, progress });
    for (const [key, sp] of collectCoveredSpots([z])) {
      const localP = Math.max(0, Math.min(1, (progress - sp.frac * 0.25) / 0.65));
      if (localP <= 0) continue;
      const prev = spotMap.get(key);
      if (!prev || localP > prev.progress) spotMap.set(key, { gx: sp.gx, gy: sp.gy, hash: sp.hash, progress: localP });
    }
  }
  if (zones.length) input.freezeZones = zones;
  if (spotMap.size) input.freezeSpots = [...spotMap.values()];

  const ogAnim = new Map<string, number>();
  for (const [uid, status] of impact.statuses) {
    if (status !== "overgrown" || impact.destroyed.has(uid)) continue;
    let best = 1;
    for (const it of input.items) {
      if (it.kind !== "spell" || it.slug !== "overgrowth_spell") continue;
      if (!impact.hits.get(it.id)?.includes(uid)) continue;
      const start = (input.stepStart.get(it.step) ?? 0) + 0.5;
      best = Math.min(best, Math.max(0, Math.min(1, (input.playT - start) / (OVERGROWTH_EMERGE_MS / 1000))));
    }
    if (best < 1) ogAnim.set(uid, best);
  }
  if (ogAnim.size) input.overgrowthAnim = ogAnim;
}

/** Render the current plan into an arbitrary canvas (exports) with its own camera. */
export function renderTo(target: HTMLCanvasElement, c: Camera, now: number, playT: number | null) {
  const st = S();
  const g = target.getContext("2d")!;
  const input = buildInput({ ...st, playback: playT === null ? null : { started: now - playT * 1000, duration: playbackDuration() } } as State, now, false);
  input.sel = EMPTY_SEL;
  input.editing = false;
  input.ghost = null;
  input.marquee = null;
  input.brush = null;
  input.selectedItem = null;
  populateDeterministicFx(input);
  drawScene(g, c, input);
}

export function hitBuilding(doc: Doc, px: number, py: number): DocBuilding | null {
  const [gx, gy] = cam.toGrid(px, py);
  let best: DocBuilding | null = null, bestD = -Infinity;
  for (const b of doc.buildings) {
    if (gx >= b.x && gx < b.x + b.fp && gy >= b.y && gy < b.y + b.fp) {
      const d = cam.toScreen(...center(b))[1];
      if (d > bestD) { bestD = d; best = b; }
    }
  }
  return best;
}

export function hitPlanItem(items: PlanItem[], px: number, py: number): PlanItem | null {
  let best: PlanItem | null = null, bestD = 32;
  const doc = S().doc;
  for (const it of items) {
    let d = Infinity;
    if (it.kind === "destroy") {
      const b = doc?.buildings.find((bb) => bb.uid === it.uid);
      if (!b) continue;
      const [x, y] = cam.toScreen(...center(b));
      d = Math.hypot(px - x, py - y);
    } else if (it.kind === "unit" || it.kind === "text" || it.kind === "spell") {
      const [x, y] = cam.toScreen(it.x, it.y);
      d = Math.hypot(px - x, py - (it.kind === "unit" ? y - 18 : y));
    } else {
      for (const p of it.pts) { const [x, y] = cam.toScreen(p[0], p[1]); d = Math.min(d, Math.hypot(px - x, py - y)); }
    }
    if (d < bestD) { bestD = d; best = it; }
  }
  return best;
}
