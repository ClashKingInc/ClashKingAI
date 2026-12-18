import { create } from "zustand";
import type { Approach, InventoryItem, Kit, SavedArmy, Scan, SceneryOption, SpellInfo, Vec } from "./api";
import { type Doc, type Selection, EMPTY_SEL, buildingSlots, docFromScan, layoutProblem } from "./edit";
import { type Plan, type PlanItem, type PlanStep, emptyPlan, orderedSteps, FALLBACK_SPELLS, PLAN_COLORS } from "./plan";

export type Mode = "scan" | "edit" | "plan";
export type EditTool = "select" | "marquee" | "wall" | "erase" | "add";
export type PlanTool = "move" | "arrow" | "draw" | "spell" | "unit" | "text" | "destroy" | "erase";
export type Placing = { kind: "spell"; slug: string; name: string } | { kind: "unit"; name: string; art: string } | null;
export type SheetSnap = "collapsed" | "half" | "full";
export type LayoutMode = "desktop" | "mobile-portrait" | "mobile-landscape";

/**
 * Classify viewport into desktop, mobile-portrait, or Clash-style mobile-landscape.
 * Phone landscape viewports (including wide 932x430 phones) must never trigger desktop
 * chrome or portrait bottom sheets, which leave an unusable sliver of map.
 */
export function detectLayout(vw: number, vh: number, mobileDiscordActivity = false): LayoutMode {
  if (vw > vh && (vh <= 540 || (mobileDiscordActivity && vh <= 620))) return "mobile-landscape";
  if (mobileDiscordActivity || vw < 900) return "mobile-portrait";
  return "desktop";
}

function initialLayout(): LayoutMode {
  if (typeof window === "undefined") return "desktop";
  const vw = window.visualViewport?.width || window.innerWidth;
  const vh = window.visualViewport?.height || window.innerHeight;
  return detectLayout(vw, vh);
}
export interface Peer {
  id: string;
  userId?: string;
  provider?: "discord" | "email";
  name: string;
  avatarUrl?: string | null;
  color: string;
  cursor?: Vec | null;
  mode?: Mode;
  seen: number;
}
export type Participant = {
  id: string;
  userId: string;
  provider?: "discord" | "email";
  name: string;
  avatarUrl?: string | null;
  color: string;
  role: "owner" | "editor" | "watcher";
};
export interface Room {
  id: string;
  role: "editor" | "watcher";
  owner?: boolean;
  editor?: string;
  expires?: number;
  me: { id: string; userId?: string; provider?: "discord" | "email"; name: string; avatarUrl?: string | null; color: string };
  peers: Record<string, Peer>;
  connected: boolean;
  locked: boolean;
  participants: Record<string, Participant>;
}


export interface Layers { ground: boolean; air: boolean; compare: boolean }

export interface State {
  scan: Scan | null;
  kit: { kit: Kit; atlas: HTMLImageElement; background: HTMLImageElement } | null;
  loading: string | null;
  doc: Doc | null;
  past: Doc[];
  future: Doc[];
  sel: Selection;
  mode: Mode;
  editTool: EditTool;
  planTool: PlanTool;
  wallLevel: number;
  addSpec: { family: string; level: number; fp: number; name: string } | null;
  turn: number;
  layers: Layers;
  superchargeAnimation: boolean;
  mapView: "standard" | "deployment";
  compareOpacity: number;
  plan: Plan;
  planPast: Plan[];
  planFuture: Plan[];
  activeStep: string;
  /** Hide earlier steps' marks/guides while keeping buildings destroyed in earlier steps cleared. Default off. */
  hidePreviousSteps: boolean;
  /** Optional placed troop/hero item id linked to newly marked destroyed buildings. */
  destroyUnitId: string | null;
  /** Remembered level overrides per spell/equipment slug for new placements. */
  planLevels: Record<string, number>;
  planColor: string;
  placing: Placing;
  selectedItem: string | null;
  newItemImpact: boolean;
  /** Snap troops and deploy-edge hero equipment to valid deployment tile centers. */
  deploySnap: boolean;
  pendingLabel: Vec | null;
  spells: SpellInfo[];
  inventory: InventoryItem[];
  sceneries: SceneryOption[];
  sceneryOverride: string | null;
  battleMode: string;
  armies: SavedArmy[];
  armyId: string | null;
  ideas: Approach[] | null;
  ideasState: "idle" | "loading" | "error";
  ideasError: string | null;
  activeIdea: number | null;
  toast: { text: string; tone?: "error" | "ok" } | null;
  playback: { started: number; duration: number; pausedAt?: number } | null;
  room: Room | null;
  sheet: SheetSnap;
  /** Whether the Clash-style right pull-out drawer is open in mobile-landscape. */
  drawerOpen: boolean;
  /** Server scan id whose layout matches the current doc (null = edits not yet synced). */
  syncedScanId: string | null;
  layout: LayoutMode;
  mobile: boolean;

  setScan(scan: Scan): void;
  toggleSuperchargeAnimation(): void;
  refreshStats(doc: Doc): void;
  rotateView(direction: 1 | -1): void;
  setRoomSetting(key: "sceneryOverride" | "battleMode", value: string): void;
  erasePlanItems(ids: Iterable<string>): void;
  commit(doc: Doc, sel?: Selection): void;
  undo(): void;
  redo(): void;
  undoPlan(): void;
  redoPlan(): void;
  select(sel: Selection): void;
  selectBuilding(uid: string | null, additive: boolean): void;
  setMode(mode: Mode): void;
  setDrawerOpen(open: boolean): void;
  collapseMobilePanel(): void;
  saveLabel(text: string): void;
  setPlanItem(item: PlanItem, remote?: boolean): void;
  removePlanItem(id: string, remote?: boolean): void;
  toggleDestroyBuilding(uid: string, byUnitId?: string | null, target?: "building" | "defender"): void;
  markDestroyedBuildings(uids: Iterable<string>, byUnitId?: string | null): void;
  toggleHidePreviousSteps(): void;
  setStep(step: PlanStep, remote?: boolean): void;
  removeStep(id: string, remote?: boolean): void;
  clearStep(id: string): void;
  clearPlan(): void;
  flash(text: string, tone?: "error" | "ok"): void;
}

const ARMY_KEY = "base-studio.armies.v1";
const SUPERCHARGE_ANIM_KEY = "base-studio.supercharge-anim.v1";
const loadArmies = (): SavedArmy[] => { try { return JSON.parse(localStorage.getItem(ARMY_KEY) || "[]"); } catch { return []; } };
const loadSuperchargeAnim = (): boolean => { try { return localStorage.getItem(SUPERCHARGE_ANIM_KEY) !== "false"; } catch { return true; } };
export const saveArmies = (armies: SavedArmy[]) => { try { localStorage.setItem(ARMY_KEY, JSON.stringify(armies)); } catch { /* private mode */ } };

let toastTimer = 0;

/** Outbound collaboration hook; the room module installs it. Remote-applied changes never call it. */
export const outbound: { send: ((collection: string, id: string, value: unknown) => void) | null; layout: ((before: Doc, after: Doc) => void) | null } = { send: null, layout: null };

function syncPlanDiff(before: Plan, after: Plan) {
  if (!outbound.send) return;
  for (const id of Object.keys(before.steps)) {
    if (!(id in after.steps)) outbound.send("steps", id, null);
  }
  for (const [id, step] of Object.entries(after.steps)) {
    if (before.steps[id] !== step) outbound.send("steps", id, step);
  }
  for (const id of Object.keys(before.items)) {
    if (!(id in after.items)) outbound.send("items", id, null);
  }
  for (const [id, item] of Object.entries(after.items)) {
    if (before.items[id] !== item) outbound.send("items", id, item);
  }
}

export const canEdit = (state: Pick<State, "room">) => !state.room || state.room.role === "editor";

export const useStore = create<State>((set, get) => ({
  scan: null, kit: null, loading: null, doc: null, past: [], future: [], sel: EMPTY_SEL,
  mode: "scan", editTool: "select", planTool: "move", wallLevel: 18, addSpec: null, turn: 0,
  layers: { ground: false, air: false, compare: false }, superchargeAnimation: loadSuperchargeAnim(), mapView: "deployment", compareOpacity: 0.55,
  plan: emptyPlan(), planPast: [], planFuture: [], activeStep: "s1", hidePreviousSteps: true, destroyUnitId: null, planLevels: {}, planColor: PLAN_COLORS[0], placing: null, selectedItem: null, newItemImpact: true, deploySnap: true, pendingLabel: null,
  spells: FALLBACK_SPELLS, inventory: [], sceneries: [], sceneryOverride: null, battleMode: "normal", armies: loadArmies(), armyId: null,
  ideas: null, ideasState: "idle", ideasError: null, activeIdea: null,
  toast: null, playback: null, room: null,
  sheet: "half", drawerOpen: true, syncedScanId: null,
  layout: initialLayout(),
  mobile: initialLayout() !== "desktop",

  toggleSuperchargeAnimation() {
    const next = !get().superchargeAnimation;
    try { localStorage.setItem(SUPERCHARGE_ANIM_KEY, next ? "true" : "false"); } catch { /* private mode */ }
    set({ superchargeAnimation: next });
  },
  setScan(scan) {
    set({
      scan, doc: docFromScan(scan), past: [], future: [], sel: EMPTY_SEL, kit: null, syncedScanId: scan.id,
      sceneryOverride: null, ideas: null, ideasState: "idle", activeIdea: null, selectedItem: null,
      layers: { ...get().layers, compare: false },
    });
  },
  refreshStats(doc) {
    const prior = get().doc;
    if (!prior || prior === doc) return;
    set({ doc });
    outbound.layout?.(prior, doc);
  },
  rotateView(direction) {
    const state = get();
    if (!canEdit(state)) return;
    const turn = (state.turn + direction + 4) % 4;
    set({ turn });
    outbound.send?.("meta", "turn", turn);
  },
  setRoomSetting(key, value) {
    if (!canEdit(get())) return;
    if (key === "sceneryOverride") set({ sceneryOverride: value });
    else set({ battleMode: value, ideas: null, activeIdea: null });
    outbound.send?.("meta", key === "sceneryOverride" ? "scenery" : key, value);
  },
  commit(doc, sel) {
    const { doc: prev, past, inventory, scan } = get();
    if (!prev || doc === prev || !canEdit(get())) return;
    const problem = layoutProblem(prev, doc, inventory, scan?.town_hall);
    if (problem) { get().flash(problem, "error"); return; }
    set({ doc, past: [...past.slice(-99), prev], future: [], sel: sel ?? get().sel, syncedScanId: null, ideas: null, activeIdea: null });
    outbound.layout?.(prev, doc);
  },
  undo() {
    const { past, doc, future } = get();
    if (!canEdit(get()) || !past.length || !doc) return;
    const prev = past[past.length - 1];
    set({ doc: prev, past: past.slice(0, -1), future: [doc, ...future], sel: EMPTY_SEL, syncedScanId: null });
    outbound.layout?.(doc, prev);
  },
  redo() {
    const { past, doc, future } = get();
    if (!canEdit(get()) || !future.length || !doc) return;
    const next = future[0];
    set({ doc: next, past: [...past, doc], future: future.slice(1), sel: EMPTY_SEL, syncedScanId: null });
    outbound.layout?.(doc, next);
  },
  select(sel) { set({ sel }); },
  selectBuilding(uid, additive) {
    if (!additive) { set({ sel: uid ? { b: [uid], w: [] } : EMPTY_SEL }); return; }
    if (!uid) return;
    const { sel } = get();
    const b = sel.b.includes(uid) ? sel.b.filter((id) => id !== uid) : [...sel.b, uid];
    set({ sel: { ...sel, b } });
  },
  setMode(mode) {
    const cur = get();
    if (cur.mode === mode) {
      // Tapping the already-active mode tab toggles the mobile drawer/sheet open or closed.
      if (cur.layout === "mobile-portrait") {
        set({ sheet: cur.sheet === "collapsed" ? "half" : "collapsed" });
      } else if (cur.layout === "mobile-landscape") {
        set({ drawerOpen: !cur.drawerOpen });
      }
      return;
    }
    set({
      mode,
      pendingLabel: null,
      sel: mode === "edit" ? cur.sel : EMPTY_SEL,
      placing: null,
      selectedItem: null,
      destroyUnitId: null,
      sheet: cur.layout === "mobile-portrait"
        ? (mode === "edit" ? "collapsed" : cur.sheet === "collapsed" ? "half" : cur.sheet)
        : cur.sheet,
      drawerOpen: cur.layout === "mobile-landscape"
        ? (mode === "scan" ? true : cur.drawerOpen)
        : cur.drawerOpen,
    });
  },
  setDrawerOpen(open) {
    set({ drawerOpen: open });
  },
  collapseMobilePanel() {
    const cur = get();
    // In portrait, collapse the bottom sheet so the user can see and tap the base.
    // In landscape, keep the right side drawer open so switching troops, spells,
    // traps, or buildings stays 1 tap away without reopening the drawer.
    if (cur.layout === "mobile-portrait") set({ sheet: "collapsed" });
  },
  saveLabel(text) {
    const st = get(), point = st.pendingLabel;
    if (!point) return;
    const label = text.trim().slice(0, 60);
    set({ pendingLabel: null });
    if (!label || st.mode !== "plan" || !canEdit(st)) return;
    const id = Math.random().toString(36).slice(2, 10);
    st.setPlanItem({ id, step: st.activeStep, kind: "text", x: point[0], y: point[1], text: label, color: st.planColor, by: st.room?.me.name });
    set({ selectedItem: id, planTool: "move", placing: null });
  },
  undoPlan() {
    const st = get();
    if (!canEdit(st) || !st.planPast.length) return;
    const prev = st.planPast[st.planPast.length - 1];
    syncPlanDiff(st.plan, prev);
    const activeStep = prev.steps[st.activeStep] ? st.activeStep : (orderedSteps(prev)[0]?.id ?? "s1");
    set({
      plan: prev,
      planPast: st.planPast.slice(0, -1),
      planFuture: [st.plan, ...st.planFuture.slice(0, 49)],
      activeStep,
      selectedItem: st.selectedItem && prev.items[st.selectedItem] ? st.selectedItem : null,
    });
  },
  redoPlan() {
    const st = get();
    if (!canEdit(st) || !st.planFuture.length) return;
    const next = st.planFuture[0];
    syncPlanDiff(st.plan, next);
    const activeStep = next.steps[st.activeStep] ? st.activeStep : (orderedSteps(next)[0]?.id ?? "s1");
    set({
      plan: next,
      planPast: [...st.planPast.slice(-49), st.plan],
      planFuture: st.planFuture.slice(1),
      activeStep,
      selectedItem: st.selectedItem && next.items[st.selectedItem] ? st.selectedItem : null,
    });
  },
  setPlanItem(item, remote) {
    const st = get();
    if (!remote && !canEdit(st)) return;
    const existing = st.plan.items[item.id];
    let placed: PlanItem = !remote && !existing && (item.kind === "spell" || item.kind === "unit") && item.showImpact === undefined
      ? { ...item, showImpact: st.newItemImpact } : item;
    if (!remote && !existing && placed.kind === "spell" && placed.level === undefined && st.planLevels[placed.slug] !== undefined) {
      placed = { ...placed, level: st.planLevels[placed.slug] };
    }
    const nextPlanLevels = !remote && placed.kind === "spell" && placed.level !== undefined
      ? { ...st.planLevels, [placed.slug]: placed.level } : st.planLevels;
    set({
      plan: { ...st.plan, items: { ...st.plan.items, [placed.id]: placed } },
      ...(nextPlanLevels !== st.planLevels ? { planLevels: nextPlanLevels } : {}),
      ...(remote ? {} : { planPast: [...st.planPast.slice(-49), st.plan], planFuture: [] }),
    });
    if (!remote) outbound.send?.("items", placed.id, placed);
  },
  removePlanItem(id, remote) {
    const st = get();
    if (!remote && !canEdit(st)) return;
    const items = { ...st.plan.items };
    const target = items[id];
    if (!target) return;
    const removedIds = [id];
    delete items[id];
    // Deleting a troop also clears any destroyed-building markers explicitly linked to it.
    if (!remote && target.kind === "unit") {
      for (const [k, it] of Object.entries(items)) {
        if (it.kind === "destroy" && it.byUnitId === id) {
          delete items[k];
          removedIds.push(k);
        }
      }
    }
    set({
      plan: { ...st.plan, items },
      selectedItem: st.selectedItem && items[st.selectedItem] ? st.selectedItem : null,
      destroyUnitId: st.destroyUnitId === id ? null : st.destroyUnitId,
      ...(st.destroyUnitId === id && st.planTool === "destroy" ? { planTool: "move" } : {}),
      ...(remote ? {} : { planPast: [...st.planPast.slice(-49), st.plan], planFuture: [] }),
    });
    if (!remote) {
      for (const removedId of removedIds) outbound.send?.("items", removedId, null);
    }
  },
  toggleDestroyBuilding(uid, byUnitId, target = "building") {
    const st = get();
    if (!canEdit(st)) return;
    const linked = byUnitId && st.plan.items[byUnitId]?.kind === "unit" && st.plan.items[byUnitId]?.step === st.activeStep
      ? byUnitId : undefined;
    const existing = Object.values(st.plan.items).find(
      (it) => it.kind === "destroy" && it.step === st.activeStep && it.uid === uid && (it.target || "building") === target,
    );
    if (existing && existing.kind === "destroy") {
      if (linked && existing.byUnitId !== linked) {
        st.setPlanItem({ ...existing, byUnitId: linked });
      } else {
        st.removePlanItem(existing.id);
      }
      return;
    }
    const id = Math.random().toString(36).slice(2, 10);
    st.setPlanItem({
      id,
      step: st.activeStep,
      kind: "destroy",
      uid,
      ...(target === "defender" ? { target: "defender" } : {}),
      ...(linked ? { byUnitId: linked } : {}),
      by: st.room?.me.name,
    });
  },
  markDestroyedBuildings(uids, byUnitId) {
    const st = get();
    if (!canEdit(st)) return;
    const linked = byUnitId && st.plan.items[byUnitId]?.kind === "unit" && st.plan.items[byUnitId]?.step === st.activeStep
      ? byUnitId : undefined;
    const existingByUid = new Map<string, Extract<PlanItem, { kind: "destroy" }>>();
    for (const it of Object.values(st.plan.items)) {
      if (it.kind === "destroy" && it.step === st.activeStep && (it.target || "building") === "building") existingByUid.set(it.uid, it);
    }
    const items = { ...st.plan.items };
    const updated: PlanItem[] = [];
    for (const uid of uids) {
      const prev = existingByUid.get(uid);
      if (prev) {
        if (linked && prev.byUnitId !== linked) {
          const next = { ...prev, byUnitId: linked };
          items[prev.id] = next;
          updated.push(next);
        }
        continue;
      }
      const id = Math.random().toString(36).slice(2, 10);
      const next: PlanItem = {
        id,
        step: st.activeStep,
        kind: "destroy",
        uid,
        ...(linked ? { byUnitId: linked } : {}),
        by: st.room?.me.name,
      };
      items[id] = next;
      existingByUid.set(uid, next);
      updated.push(next);
    }
    if (!updated.length) return;
    set({
      plan: { ...st.plan, items },
      planPast: [...st.planPast.slice(-49), st.plan],
      planFuture: [],
    });
    for (const item of updated) outbound.send?.("items", item.id, item);
  },
  toggleHidePreviousSteps() {
    set({ hidePreviousSteps: !get().hidePreviousSteps });
  },
  setStep(step, remote) {
    const st = get();
    if (!remote && !canEdit(st)) return;
    set({
      plan: { ...st.plan, steps: { ...st.plan.steps, [step.id]: step } },
      ...(remote ? {} : { planPast: [...st.planPast.slice(-49), st.plan], planFuture: [] }),
    });
    if (!remote) outbound.send?.("steps", step.id, step);
  },
  removeStep(id, remote) {
    const st = get();
    if (!remote && !canEdit(st)) return;
    const { plan } = st;
    if (Object.keys(plan.steps).length <= 1 || !plan.steps[id]) return;
    const steps = { ...plan.steps };
    delete steps[id];
    const items = Object.fromEntries(Object.entries(plan.items).filter(([, it]) => it.step !== id));
    const first = orderedSteps({ steps, items })[0];
    set({
      plan: { steps, items },
      activeStep: st.activeStep === id ? first.id : st.activeStep,
      selectedItem: null,
      destroyUnitId: st.destroyUnitId && items[st.destroyUnitId] ? st.destroyUnitId : null,
      ...(remote ? {} : { planPast: [...st.planPast.slice(-49), plan], planFuture: [] }),
    });
    if (!remote) {
      outbound.send?.("steps", id, null);
      for (const it of Object.values(plan.items)) if (it.step === id) outbound.send?.("items", it.id, null);
    }
  },
  clearStep(id) {
    get().erasePlanItems(Object.values(get().plan.items).filter((item) => item.step === id).map((item) => item.id));
  },
  clearPlan() {
    const st = get();
    if (!canEdit(st)) return;
    const { plan } = st;
    const first = orderedSteps(plan)[0] ?? { id: "s1", title: "Step 1", order: 1 };
    for (const item of Object.values(plan.items)) outbound.send?.("items", item.id, null);
    for (const step of Object.values(plan.steps)) if (step.id !== first.id) outbound.send?.("steps", step.id, null);
    set({
      plan: { steps: { [first.id]: first }, items: {} },
      planPast: [...st.planPast.slice(-49), plan],
      planFuture: [],
      activeStep: first.id,
      selectedItem: null,
      destroyUnitId: null,
      playback: null,
      activeIdea: null,
    });
  },
  erasePlanItems(ids) {
    const st = get();
    if (!canEdit(st)) return;
    const { plan, selectedItem } = st;
    const items = { ...plan.items };
    const removedUnitIds = new Set<string>();
    const removedIds: string[] = [];
    for (const id of ids) {
      const target = items[id];
      if (!target) continue;
      if (target.kind === "unit") removedUnitIds.add(id);
      delete items[id];
      removedIds.push(id);
    }
    if (removedUnitIds.size) {
      for (const [k, it] of Object.entries(items)) {
        if (it.kind === "destroy" && it.byUnitId && removedUnitIds.has(it.byUnitId)) {
          delete items[k];
          removedIds.push(k);
        }
      }
    }
    if (removedIds.length) {
      for (const id of removedIds) outbound.send?.("items", id, null);
      set({
        plan: { ...plan, items },
        planPast: [...st.planPast.slice(-49), plan],
        planFuture: [],
        selectedItem: selectedItem && items[selectedItem] ? selectedItem : null,
        destroyUnitId: st.destroyUnitId && items[st.destroyUnitId] ? st.destroyUnitId : null,
      });
    }
  },
  flash(text, tone) {
    clearTimeout(toastTimer);
    set({ toast: { text, tone } });
    toastTimer = window.setTimeout(() => set({ toast: null }), 2600);
  },
}));

export const S = () => useStore.getState();

// A room update or an undo/redo can consume the last slot while Add is armed.
useStore.subscribe((next, previous) => {
  if (next.destroyUnitId && (next.activeStep !== previous.activeStep || next.plan !== previous.plan)) {
    const unit = next.plan.items[next.destroyUnitId];
    if (!unit || unit.kind !== "unit" || unit.step !== next.activeStep) {
      useStore.setState({ destroyUnitId: null });
    }
  }
  if (!next.doc || !next.addSpec ||
      (next.doc === previous.doc && next.inventory === previous.inventory && next.addSpec === previous.addSpec)) return;
  if (!buildingSlots(next.doc, next.inventory).get(next.addSpec.family)) {
    useStore.setState({ addSpec: null, ...(next.editTool === "add" ? { editTool: "select" } : {}) });
  }
});
