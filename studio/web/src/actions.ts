// Async flows shared by panels: loading bases, syncing edits to the server for
// analysis, army presets, and suggested approaches.
import { api, post, type Approach, type InventoryItem, type SavedArmy, type Scan, type SceneryOption, type SpellInfo, type ArmyRecipe } from "./api";
import { loadLocalDraft } from "./draft";
import { docToRaw, isGuardianHost, isHeroPost, selectionLevelEdit, type LevelChange } from "./edit";
import { S, canEdit, saveArmies, useStore } from "./store";
import { cam, requestRender, resetKit } from "./map/view";

let syncing: Promise<string> | null = null;
let loadedTh = 0;

/** Restore a <24h solo browser draft on page reload. */
export function restoreLocalDraft(): boolean {
  const draft = loadLocalDraft();
  if (!draft) return false;
  useStore.setState({
    scan: draft.scan,
    doc: draft.doc,
    past: [],
    future: [],
    sel: { b: [], w: [] },
    kit: null,
    // The local server loses its scan cache on restart. Resync the draft before requesting suggestions.
    syncedScanId: null,
    sceneryOverride: draft.sceneryOverride,
    battleMode: draft.battleMode,
    mapView: draft.mapView,
    turn: draft.turn,
    mode: draft.mode,
    plan: draft.plan,
    planPast: [],
    planFuture: [],
    activeStep: draft.activeStep,
    hidePreviousSteps: draft.hidePreviousSteps,
    deploySnap: draft.deploySnap,
    newItemImpact: draft.newItemImpact,
    planLevels: draft.planLevels,
    ideas: null,
    ideasState: "idle",
    activeIdea: null,
    selectedItem: null,
    destroyUnitId: null,
    placing: null,
  });
  cam.setTurn(draft.turn);
  void loadInventory(draft.scan.town_hall || 19);
  resetKit();
  cam.fit();
  requestRender();
  // Hydrate missing stats or defender entries (e.g. after adding buildings or restoring a pre-defender draft).
  if (draft.doc.buildings.some((b) =>
    (!b.stats && !isHeroPost(b)) || ((isHeroPost(b) || isGuardianHost(b)) && (!b.defender || !b.defender.hp))
  )) {
    refreshEditedStats(true);
  }
  return true;
}

function publishBase(scan: Scan) {
  S().setScan(scan);
}

export async function loadDemo() {
  if (!canEdit(S())) return;
  useStore.setState({ loading: "Loading the example base…" });
  try {
    const scan = await api<Scan>("/api/demo");
    scan.name = "Example TH19 Base";
    publishBase(scan);
    loadInventory(scan.town_hall || 19);
    resetKit(); cam.fit(); requestRender();
  } catch (e) { S().flash((e as Error).message, "error"); }
  finally { useStore.setState({ loading: null }); }
}

export interface ImportProgress {
  stage: number;
  uploadPct?: number;
  loadedMB?: number;
  totalMB?: number;
  note?: string;
}

const MAX_UPLOAD_VIDEO_BYTES = 95 * 1024 * 1024;
const MAX_UPLOAD_IMAGE_BYTES = 30 * 1024 * 1024;
export const MAX_SCAN_SCREENSHOTS = 5;
const FRAME_BUNDLE_TYPE = "application/x-studio-frames";
export const isVideoFile = (file: File) => file.type.startsWith("video/") || /\.(mp4|mov|webm|m4v)$/i.test(file.name);

function packFrames(frames: Blob[], durationSeconds: number): Blob {
  const header = new Uint8Array(12);
  header.set([0x46, 0x52, 0x4d, 0x53]); // FRMS
  const view = new DataView(header.buffer);
  view.setUint32(4, Math.round(durationSeconds * 1000));
  view.setUint32(8, frames.length);
  const parts: BlobPart[] = [header];
  for (const frame of frames) {
    const size = new DataView(new ArrayBuffer(4));
    size.setUint32(0, frame.size);
    parts.push(size.buffer, frame);
  }
  return new Blob(parts, { type: FRAME_BUNDLE_TYPE });
}

export async function importFiles(
  files: File[],
  onProgress: (p: ImportProgress) => void,
  signal?: AbortSignal,
): Promise<Scan> {
  if (!canEdit(S())) throw new Error("Only room editors can change the base.");
  signal?.throwIfAborted();
  const [file] = files;
  if (!file) throw new Error("Choose a screenshot or video.");
  if (files.length > MAX_SCAN_SCREENSHOTS) throw new Error("Choose up to five screenshots.");
  const screenshots = files.length > 1;
  if (screenshots && files.some(isVideoFile)) throw new Error("Choose up to five screenshots or one video.");
  const video = isVideoFile(file);
  if (!video && file.size > MAX_UPLOAD_IMAGE_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(0);
    throw new Error(`That photo is ${mb} MB. Use a photo smaller than 30 MB.`);
  }

  let body: Blob = file;
  let contentType = file.type || "application/octet-stream";

  if (screenshots) {
    const bytes = files.reduce((total, image) => total + image.size + 4, 12);
    if (bytes > MAX_UPLOAD_IMAGE_BYTES) throw new Error("Choose screenshots totaling less than 30 MB.");
    body = packFrames(files, 0);
    contentType = body.type;
  } else if (video) {
    if (file.size > MAX_UPLOAD_VIDEO_BYTES) {
      const mb = (file.size / (1024 * 1024)).toFixed(0);
      throw new Error(`That video is ${mb} MB. Trim or compress it under 95 MB and try again.`);
    }
    const dur = await videoDuration(file).catch(() => 0);
    if (dur > 15.5) throw new Error(`That video is ${Math.round(dur)}s. Trim it to 15 seconds or less.`);
  }

  const totalMB = body.size / (1024 * 1024);
  onProgress({ stage: 0, uploadPct: video && contentType === FRAME_BUNDLE_TYPE ? 50 : 0, loadedMB: 0, totalMB });
  const multiFrame = video || screenshots;
  let stage = 0;
  let stageTimer = 0;
  const startServerStages = () => {
    if (stageTimer) return;
    stage = 1;
    onProgress({ stage: 1, uploadPct: 100, loadedMB: totalMB, totalMB });
    stageTimer = window.setInterval(() => {
      stage = Math.min(multiFrame ? 4 : 3, stage + 1);
      onProgress({ stage, uploadPct: 100, loadedMB: totalMB, totalMB });
    }, multiFrame ? 2600 : 1200);
  };
  try {
    const filename = screenshots ? "Screenshot scan" : file.name;
    const scan = await uploadImport(body, filename, contentType, (loaded, total) => {
      const rawPct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
      onProgress({ stage: 0, uploadPct: rawPct, loadedMB: loaded / (1024 * 1024), totalMB: (total || body.size) / (1024 * 1024) });
    }, startServerStages, signal);
    scan.name = `TH${scan.town_hall || 19} Base`;
    publishBase(scan);
    loadInventory(scan.town_hall || 19);
    resetKit(); cam.fit(); requestRender();
    return scan;
  } finally { if (stageTimer) clearInterval(stageTimer); }
}

/** Extract up to `count` evenly spaced JPEG frames locally in the browser and pack into an FRMS bundle. */
function uploadImport(
  body: Blob,
  filename: string,
  contentType: string,
  onUpload: (loaded: number, total: number) => void,
  onUploaded: () => void,
  signal?: AbortSignal,
): Promise<Scan> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/import");
    xhr.withCredentials = true;
    xhr.timeout = 0;
    let watchdog = 0;
    let timedOut = false;
    const armWatchdog = (ms: number) => {
      clearTimeout(watchdog);
      watchdog = window.setTimeout(() => { timedOut = true; xhr.abort(); }, ms);
    };
    armWatchdog(60_000);

    xhr.setRequestHeader("Content-Type", contentType);
    xhr.setRequestHeader("X-Filename", encodeURIComponent(filename));
    xhr.upload.onprogress = (e) => {
      armWatchdog(60_000);
      if (e.lengthComputable) onUpload(e.loaded, e.total);
    };
    xhr.upload.onload = () => {
      armWatchdog(120_000);
      onUploaded();
    };
    xhr.onload = () => {
      clearTimeout(watchdog);
      let data: unknown = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* non-JSON proxy error */ }
      if (xhr.status >= 200 && xhr.status < 300 && data) {
        resolve(data as Scan);
        return;
      }
      if (xhr.status === 413) {
        reject(new Error("That video is too large for the upload limit. Trim or compress it under 95 MB and try again."));
        return;
      }
      reject(new Error((data as { error?: string })?.error || `Upload failed (${xhr.status}). Please try again.`));
    };
    xhr.onerror = () => { clearTimeout(watchdog); reject(new Error("Network connection dropped during upload. Please try again.")); };
    xhr.onabort = () => {
      clearTimeout(watchdog);
      reject(new Error(timedOut ? "Upload stalled or timed out. Please try again." : "Upload cancelled."));
    };
    if (signal) {
      if (signal.aborted) { clearTimeout(watchdog); reject(new Error("Upload cancelled.")); return; }
      signal.addEventListener("abort", () => xhr.abort(), { once: true });
    }
    xhr.send(body);
  });
}

function videoDuration(file: File): Promise<number> {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    const url = URL.createObjectURL(file);
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      fn();
    };
    const timer = window.setTimeout(() => done(() => resolve(0)), 4000);
    v.preload = "metadata";
    v.onloadedmetadata = () => done(() => resolve(Number.isFinite(v.duration) ? v.duration : 0));
    v.onerror = () => done(() => reject(new Error("Unreadable video")));
    v.src = url;
    v.load();
  });
}

/** Server scan id for the current layout, uploading edits first when needed. */
export function syncLayout(): Promise<string> {
  const st = S();
  if (!st.scan || !st.doc) return Promise.reject(new Error("Load a base first."));
  if (st.syncedScanId) return Promise.resolve(st.syncedScanId);
  if (syncing) return syncing;
  const doc = st.doc;
  syncing = post<Scan>("/api/layout", { base: st.scan.id, scenery: st.sceneryOverride || st.scan.scenery, ...docToRaw(doc) })
    .then((scan) => {
      if (S().doc === doc) {
        useStore.setState({ syncedScanId: scan.id });
      }
      return scan.id;
    })
    .finally(() => { syncing = null; });
  return syncing;
}

export function changeSelectedLevels(change: LevelChange) {
  const { doc, sel, inventory, commit } = S();
  if (!doc) return;
  const next = selectionLevelEdit(doc, sel, inventory).apply(change);
  commit(next);
  if (S().doc === next && next.buildings !== doc.buildings) refreshEditedStats();
}

let statsTimer = 0;
export function refreshEditedStats(immediate = false) {
  clearTimeout(statsTimer);
  statsTimer = window.setTimeout(() => {
    const { doc, scan, sceneryOverride } = S();
    if (!doc || !scan || !canEdit(S())) return;
    const sent = doc.buildings;
    void post<Scan>("/api/layout", { base: scan.id, scenery: sceneryOverride || scan.scenery, ...docToRaw(doc) })
      .then((revised) => {
        const current = S().doc;
        if (!current || S().scan?.id !== scan.id || !canEdit(S())) return;
        // Match primarily by building uid (via request order) so dragging a newly placed
        // building while /api/layout is in flight still hydrates its catalog stats.
        const byUid = new Map<string, { sent: (typeof sent)[number]; next: (typeof revised.buildings)[number] }>();
        sent.forEach((b, i) => {
          const next = revised.buildings[i];
          if (next && next.family === b.family) byUid.set(b.uid, { sent: b, next });
        });
        const rows = new Map(revised.buildings.map((b) => [b.family + "/" + b.grid_top_left.join(","), b]));
        const buildings = current.buildings.map((b) => {
          const matched = byUid.get(b.uid);
          const next = matched && matched.sent.family === b.family && matched.sent.level === b.level && matched.sent.attributes === b.attributes
            ? matched.next
            : rows.get(b.family + "/" + b.x + "," + b.y);
          if (!next) return b;
          const tier = b.family === "crafting_station" ? next.attributes?.visual_tier : undefined;
          const attributes = tier && tier.value !== b.attributes.visual_tier?.value
            ? { ...b.attributes, visual_tier: tier } : b.attributes;
          return attributes !== b.attributes || JSON.stringify(next.stats) !== JSON.stringify(b.stats) || JSON.stringify(next.defender) !== JSON.stringify(b.defender)
            ? { ...b, attributes, stats: next.stats, defender: next.defender } : b;
        });
        if (buildings.some((b, i) => b !== current.buildings[i])) S().refreshStats({ ...current, buildings });
        if (current !== doc || S().sceneryOverride !== sceneryOverride) return;
        useStore.setState({ syncedScanId: revised.id });
      }).catch((error) => S().flash((error as Error).message, "error"));
  }, immediate ? 0 : 180);
}

export async function loadInventory(th = 19) {
  const clamped = Math.max(9, Math.min(19, Math.round(th)));
  if (clamped === loadedTh && S().inventory.length) return;
  loadedTh = clamped;
  const inv = await api<InventoryItem[]>(`/api/catalog/inventory?th=${clamped}`).catch(() => []);
  if (inv.length && loadedTh === clamped) {
    const wall = inv.find((row) => row.family === "wall");
    useStore.setState({ inventory: inv, wallLevel: wall?.levels?.includes(S().wallLevel) ? S().wallLevel : wall?.max_level ?? S().wallLevel });
  }
}

const spellModes = new Map<string, Promise<{ spells: SpellInfo[] | null }>>();
export async function loadModeSpells(mode: string) {
  let pending = spellModes.get(mode);
  if (!pending) {
    pending = api<{ spells: SpellInfo[] | null }>(`/api/spells?mode=${encodeURIComponent(mode)}`);
    spellModes.set(mode, pending);
  }
  try {
    const { spells } = await pending;
    if (spells?.length && S().battleMode === mode) useStore.setState({ spells });
  } catch { spellModes.delete(mode); }
}

export async function loadCatalogs() {
  const [scs] = await Promise.all([
    api<{ sceneries: SceneryOption[] }>("/api/catalog/sceneries").catch(() => ({ sceneries: [] })),
    loadModeSpells(S().battleMode),
    loadInventory(19),
  ]);
  if (scs.sceneries?.length) useStore.setState({ sceneries: scs.sceneries });
}

let presetCache: SavedArmy[] | null = null;
export async function presetArmies(): Promise<SavedArmy[]> {
  if (presetCache) return presetCache;
  const { presets } = await api<{ presets: (ArmyRecipe & { name: string })[] }>("/api/armies/presets");
  presetCache = presets.map((p) => ({ id: "preset:" + p.name, name: p.name, preset: p.name, recipe: p, savedAt: 0 }));
  return presetCache;
}

export async function importArmyLink(link: string, name?: string): Promise<SavedArmy> {
  const id = await syncLayout();
  const recipe = await post<ArmyRecipe>(`/api/player/import/${id}`, { link, mode: "normal" });
  const army: SavedArmy = { id: "army:" + Date.now().toString(36), name: name?.trim() || autoName(recipe), link, recipe, savedAt: Date.now() };
  const armies = [army, ...S().armies.filter((a) => a.link !== link)].slice(0, 40);
  saveArmies(armies);
  useStore.setState({ armies, armyId: army.id, ideas: null });
  return army;
}

function autoName(r: ArmyRecipe): string {
  const top = Object.entries(r.troops).sort((a, b) => b[1] - a[1])[0];
  const heroes = (r.heroes as unknown[]).length;
  return top ? `${top[0]}${heroes ? ` + ${heroes} heroes` : ""}` : "Imported army";
}

export function deleteArmy(id: string) {
  const armies = S().armies.filter((a) => a.id !== id);
  saveArmies(armies);
  useStore.setState({ armies, armyId: S().armyId === id ? null : S().armyId });
}

export async function activeArmy(): Promise<SavedArmy | null> {
  const id = S().armyId;
  if (!id) return null;
  return S().armies.find((a) => a.id === id) || (await presetArmies()).find((a) => a.id === id) || null;
}

export async function loadIdeas(modeOverride?: string) {
  const mode = modeOverride || S().battleMode || "normal";
  useStore.setState({ ideasState: "loading", ideasError: null, activeIdea: null });
  try {
    const id = await syncLayout();
    const army = await activeArmy();
    const q = army?.link ? `?link=${encodeURIComponent(army.link)}` : army?.preset ? `?preset=${encodeURIComponent(army.preset)}` : "";
    const { approaches, unavailable, message } = await api<{ approaches: Approach[]; unavailable?: boolean; message?: string }>(
      `/api/suggest/${id}/${mode}${q}`,
    );
    if (unavailable) {
      useStore.setState({ ideas: [], ideasState: "idle", ideasError: message || "Suggested approaches API is not connected yet." });
      return;
    }
    useStore.setState({ ideas: approaches, ideasState: "idle" });
  } catch (e) {
    useStore.setState({ ideasState: "error", ideasError: (e as Error).message });
  }
}
