// Persist the user's solo web workspace in localStorage for 24 hours so accidental
// browser refreshes do not wipe base edits or attack plans.
import type { Scan } from "./api";
import type { Doc } from "./edit";
import { emptyPlan, type Plan } from "./plan";
import { S, useStore, type Mode } from "./store";

const DRAFT_STORAGE_KEY = "clashking.studio.draft.v1";
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export interface LocalDraft {
  version: 1;
  savedAt: number;
  scan: Scan;
  doc: Doc;
  plan: Plan;
  activeStep: string;
  mode: Mode;
  turn: number;
  sceneryOverride: string | null;
  battleMode: string;
  mapView: "standard" | "deployment";
  hidePreviousSteps: boolean;
  deploySnap: boolean;
  newItemImpact: boolean;
  planLevels: Record<string, number>;
  syncedScanId: string | null;
}

function canUseDraftStorage(): boolean {
  return typeof localStorage !== "undefined";
}

export function clearLocalDraft() {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(DRAFT_STORAGE_KEY);
  } catch {
    /* private mode or storage blocked */
  }
}

export function loadLocalDraft(): LocalDraft | null {
  if (!canUseDraftStorage()) return null;
  try {
    const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LocalDraft> | null;
    if (
      !parsed ||
      parsed.version !== 1 ||
      typeof parsed.savedAt !== "number" ||
      !Number.isFinite(parsed.savedAt) ||
      Date.now() - parsed.savedAt > DRAFT_TTL_MS ||
      !parsed.scan ||
      typeof parsed.scan !== "object" ||
      !parsed.doc ||
      typeof parsed.doc !== "object" ||
      !Array.isArray(parsed.doc.buildings) ||
      !parsed.doc.walls ||
      typeof parsed.doc.walls !== "object"
    ) {
      clearLocalDraft();
      return null;
    }
    const plan = parsed.plan && typeof parsed.plan === "object" && parsed.plan.steps && parsed.plan.items
      ? parsed.plan
      : emptyPlan();
    const stepIds = Object.keys(plan.steps);
    const activeStep = typeof parsed.activeStep === "string" && plan.steps[parsed.activeStep]
      ? parsed.activeStep
      : (stepIds[0] ?? "s1");
    const mode: Mode = parsed.mode === "scan" || parsed.mode === "edit" || parsed.mode === "plan" ? parsed.mode : "scan";
    return {
      version: 1,
      savedAt: parsed.savedAt,
      scan: parsed.scan,
      doc: parsed.doc,
      plan,
      activeStep,
      mode,
      turn: typeof parsed.turn === "number" && Number.isFinite(parsed.turn) ? ((Math.round(parsed.turn) % 4) + 4) % 4 : 0,
      sceneryOverride: typeof parsed.sceneryOverride === "string" ? parsed.sceneryOverride : null,
      battleMode: typeof parsed.battleMode === "string" && parsed.battleMode ? parsed.battleMode : "normal",
      mapView: parsed.mapView === "standard" ? "standard" : "deployment",
      hidePreviousSteps: typeof parsed.hidePreviousSteps === "boolean" ? parsed.hidePreviousSteps : true,
      deploySnap: typeof parsed.deploySnap === "boolean" ? parsed.deploySnap : true,
      newItemImpact: typeof parsed.newItemImpact === "boolean" ? parsed.newItemImpact : true,
      planLevels: parsed.planLevels && typeof parsed.planLevels === "object" ? parsed.planLevels : {},
      syncedScanId: typeof parsed.syncedScanId === "string" ? parsed.syncedScanId : null,
    };
  } catch {
    clearLocalDraft();
    return null;
  }
}

export function saveLocalDraftNow() {
  if (!canUseDraftStorage()) return;
  const st = S();
  if (!st.scan || !st.doc) return;
  // Strip scan.buildings and scan.walls since `doc` is the authoritative layout; avoids duplicating large layouts in localStorage.
  const scan: Scan = { ...st.scan, buildings: [], walls: [] };
  const payload: LocalDraft = {
    version: 1,
    savedAt: Date.now(),
    scan,
    doc: st.doc,
    plan: st.plan,
    activeStep: st.activeStep,
    mode: st.mode,
    turn: st.turn,
    sceneryOverride: st.sceneryOverride,
    battleMode: st.battleMode,
    mapView: st.mapView,
    hidePreviousSteps: st.hidePreviousSteps,
    deploySnap: st.deploySnap,
    newItemImpact: st.newItemImpact,
    planLevels: st.planLevels,
    syncedScanId: st.syncedScanId,
  };
  try {
    localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    /* ignore storage quota or private mode errors */
  }
}

/** Subscribe to workspace edits and persist them to localStorage for 24h (web only). */
export function startLocalDraftSync(): () => void {
  if (!canUseDraftStorage()) return () => {};
  let timer = 0;
  const schedule = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = 0;
      saveLocalDraftNow();
    }, 350);
  };
  const unsub = useStore.subscribe((next, prev) => {
    if (!next.scan || !next.doc) return;
    if (
      next.scan !== prev.scan ||
      next.doc !== prev.doc ||
      next.plan !== prev.plan ||
      next.activeStep !== prev.activeStep ||
      next.mode !== prev.mode ||
      next.turn !== prev.turn ||
      next.sceneryOverride !== prev.sceneryOverride ||
      next.battleMode !== prev.battleMode ||
      next.mapView !== prev.mapView ||
      next.hidePreviousSteps !== prev.hidePreviousSteps ||
      next.deploySnap !== prev.deploySnap ||
      next.newItemImpact !== prev.newItemImpact ||
      next.planLevels !== prev.planLevels ||
      next.syncedScanId !== prev.syncedScanId
    ) {
      schedule();
    }
  });
  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = 0;
    }
    saveLocalDraftNow();
  };
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);
  return () => {
    clearTimeout(timer);
    unsub();
    window.removeEventListener("pagehide", flush);
    window.removeEventListener("beforeunload", flush);
  };
}
