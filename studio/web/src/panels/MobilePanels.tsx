import { buildingArtwork } from "../map/kit";
import catalog, { type TroopSection } from "virtual:studio-army-catalog";
import { useShallow } from "zustand/react/shallow";
import {
  Camera, CircleX, Eraser, EyeOff, Film, Link2, Minus, Pause, Pencil, Play, Plus, Search, Sparkles, Trash2, X, Zap, ZapOff,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SavedArmy } from "../api";
import { deleteArmy, importArmyLink, importFiles, isVideoFile, loadDemo, loadIdeas, presetArmies, type ImportProgress } from "../actions";
import { ART, ART_ROOT, display, iconFor, isTrapFamily, townHallIcon } from "../assets";
import { buildingSlots, selectAllOfFamily } from "../edit";
import { hasStandaloneEquipmentPreview, isDirectionalEquipment, orderedSteps, type PlanItem } from "../plan";
import { currentImpact, playbackDuration, requestRender, transient } from "../map/view";
import { S, canEdit, useStore } from "../store";
import { Art, Spinner } from "../ui/common";
import { Inspector, LevelControls, expectedCounts } from "./EditPanel";
import { IdeaCard, QUICK, TROOP_SECTIONS, countPlacedArmyItems, entryArt, heroes, placedCountForEntry, planningPiece } from "./PlanPanel";

const uid = () => Math.random().toString(36).slice(2, 10);

const IMAGE_STAGES = ["Uploading", "Finding village grid", "Reading buildings", "Tracing walls"];
const SCREENSHOT_STAGES = ["Uploading", "Finding village grid", "Reading screenshots", "Merging screenshots", "Tracing walls"];
const VIDEO_STAGES = ["Uploading", "Picking sharpest frames", "Reading frames", "Merging base", "Tracing walls"];

export function MobileScanPanel() {
  const scan = useStore((s) => s.scan);
  const doc = useStore((s) => s.doc);
  const loading = useStore((s) => s.loading);
  const layers = useStore((s) => s.layers);
  const sceneries = useStore((s) => s.sceneries);
  const editable = useStore(canEdit);
  const sceneryOverride = useStore((s) => s.sceneryOverride);
  const battleMode = useStore((s) => s.battleMode);
  const superchargeAnimation = useStore((s) => s.superchargeAnimation);
  const input = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState<{ kind: "image" | "screenshots" | "video"; count: number; progress: ImportProgress } | null>(null);
  const [error, setError] = useState<string | null>(null);


  async function handle(selection: FileList | File[] | null) {
    const files = Array.from(selection || []);
    if (!files.length || !editable || abortRef.current) return;
    setError(null);
    const kind = files.length > 1 ? "screenshots" : isVideoFile(files[0]) ? "video" : "image";
    const ac = new AbortController();
    abortRef.current = ac;
    const bytes = files.reduce((total, file) => total + file.size, 0);
    setBusy({ kind, count: files.length, progress: { stage: 0, uploadPct: 0, loadedMB: 0, totalMB: bytes / (1024 * 1024) } });
    try {
      await importFiles(files, (progress) => setBusy((b) => b && { ...b, progress }), ac.signal);
      S().flash("Base rebuilt.", "ok");
      S().collapseMobilePanel();
    } catch (e) {
      if (!ac.signal.aborted) setError((e as Error).message);
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      setBusy(null);
    }
  }

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files || []).filter((f) => f.type.startsWith("image/") || isVideoFile(f));
      if (!files.length) return;
      if (document.activeElement && ["INPUT", "TEXTAREA"].includes(document.activeElement.tagName)) return;
      e.preventDefault();
      void handle(files);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  });

  const stages = busy?.kind === "video" ? VIDEO_STAGES : busy?.kind === "screenshots" ? SCREENSHOT_STAGES : IMAGE_STAGES;
  const stageIdx = busy?.progress.stage ?? 0;
  const uploadPct = busy?.progress.uploadPct ?? 0;
  const barPct = busy
    ? (stageIdx === 0
      ? Math.max(6, Math.round((uploadPct / 100) * (100 / (stages.length + 1))))
      : Math.round(((stageIdx + 1) / (stages.length + 1)) * 100))
    : 0;
  const isExample = scan?.demo;
  const activeScenery = sceneryOverride || scan?.scenery || "background_war";
  const detectedSc = scan?.scenery_info;
  const warSceneries = sceneries.filter((s) => s.home_type === "war");
  const homeSceneries = sceneries.filter((s) => s.home_type !== "war");
  const th = doc?.buildings.find((b) => b.family === "town_hall")?.level || scan?.town_hall || 19;

  return (
    <div className="m-panel">
      <div className="m-scan-card">
        {busy ? (
          <>
            <div className="m-scan-head">
              <Art src={townHallIcon(th)} size={34} />
              <div className="m-scan-copy">
                <strong>{stages[Math.min(stageIdx, stages.length - 1)]}</strong>
                <span>
                  {stageIdx === 0 && busy.progress.totalMB
                    ? `${uploadPct}% · ${busy.progress.loadedMB?.toFixed(1)} / ${busy.progress.totalMB.toFixed(1)} MB`
                    : `Step ${stageIdx + 1} of ${stages.length}`}
                </span>
              </div>
              <button type="button" className="icon-btn m-sm-icon" aria-label="Cancel upload" onClick={() => abortRef.current?.abort()}>
                <X size={16} />
              </button>
            </div>
            <div className="bar"><i style={{ width: `${barPct}%` }} /></div>
          </>
        ) : (
          <>
            <div className="m-scan-head">
              <Art src={townHallIcon(th)} size={38} />
              <div className="m-scan-copy">
                <strong>Scan a base</strong>
                <span>Up to 5 screenshots or a ≤15s video</span>
              </div>
            </div>
            <div className="m-scan-actions">
                <button className="btn primary m-cta" disabled={!editable} onClick={() => input.current?.click()}>
                  <Camera size={16} />Upload media
                </button>
              {!isExample && (
                <button className="btn m-cta-secondary" onClick={() => loadDemo()} disabled={!editable || !!loading}>
                  {loading ? <Spinner /> : <Sparkles size={15} />}Demo
                </button>
              )}
            </div>
            <input ref={input} type="file" hidden multiple accept="image/png,image/jpeg,image/webp,video/mp4,video/quicktime,video/webm,.mov,.mp4,.webm"
              onChange={(e) => { void handle(e.target.files); e.target.value = ""; }} />
          </>
        )}
      </div>

      {error && <p className="m-alert" role="alert">{error}</p>}

      {scan && doc && !busy && (
        <>
          <div className="m-stat-strip">
            <div className="m-stat-pill">
              <Art src={townHallIcon(th)} size={20} />
              <strong>TH{th}</strong>
            </div>
            <div className="m-stat-pill">
              <strong>{doc.buildings.length}</strong>
              <span>buildings</span>
            </div>
            <div className="m-stat-pill">
              <strong>{Object.keys(doc.walls).length}</strong>
              <span>walls</span>
            </div>
            {scan.source?.alignment && (
              <button className="chip m-compare-chip" aria-pressed={layers.compare} onClick={() => useStore.setState({ layers: { ...layers, compare: !layers.compare } })}>
                Compare
              </button>
            )}
          </div>

          {sceneries.length > 0 && (
            <div className="m-scenery-row">
              <div className="m-scenery-label">
                <span>Scenery</span>
                {detectedSc && !sceneryOverride && detectedSc.confidence !== undefined && (
                  <span className="pill green">{Math.round(detectedSc.confidence * 100)}%</span>
                )}
              </div>
              <select className="input m-compact-input" value={activeScenery} aria-label="Base scenery" disabled={!editable} onChange={(e) => S().setRoomSetting("sceneryOverride", e.target.value)}>
                {detectedSc?.top_k?.length ? (
                  <optgroup label="Top detected matches">
                    {detectedSc.top_k.map((c) => {
                      const pct = Math.round((c.score ?? c.confidence ?? 0) * 100);
                      return (
                        <option key={"top:" + c.name} value={c.name}>
                          {(c.display_name || sceneries.find((s) => s.name === c.name)?.display_name || c.name)} ({pct}%)
                        </option>
                      );
                    })}
                  </optgroup>
                ) : null}
                {warSceneries.length > 0 && (
                  <optgroup label="War sceneries">
                    {warSceneries.map((s) => <option key={s.name} value={s.name}>{s.display_name}</option>)}
                  </optgroup>
                )}
                {homeSceneries.length > 0 && (
                  <optgroup label="Home sceneries">
                    {homeSceneries.map((s) => <option key={s.name} value={s.name}>{s.display_name}</option>)}
                  </optgroup>
                )}
              </select>
            </div>
          )}

          {scan.battle_modes?.length ? (
            <div className="m-scenery-row">
              <div className="m-scenery-label">
                <span>Battle mode</span>
              </div>
              <select
                className="input m-compact-input"
                value={battleMode}
                aria-label="Battle mode"
                disabled={!editable}
                onChange={(e) => {
                  const had = !!S().ideas;
                  S().setRoomSetting("battleMode", e.target.value);
                  if (had) void loadIdeas(e.target.value);
                }}
              >
                {scan.battle_modes.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
            </div>
          ) : null}

          <button
            type="button"
            className="m-toggle-row"
            aria-pressed={superchargeAnimation}
            onClick={() => { S().toggleSuperchargeAnimation(); requestRender(); }}
          >
            <span className={superchargeAnimation ? "m-toggle-lead supercharge-on" : "m-toggle-lead"}>
              {superchargeAnimation ? <Zap size={15} /> : <ZapOff size={15} />}
              <span>Supercharge animations</span>
            </span>
            <span className={"pill " + (superchargeAnimation ? "green" : "")}>{superchargeAnimation ? "On" : "Off"}</span>
          </button>

          <div className="grid-2 m-jump-row">
            <button className="btn m-jump-btn" onClick={() => S().setMode("edit")}><img src={ART.edit} alt="" />Edit base</button>
            <button className="btn gold m-jump-btn" onClick={() => S().setMode("plan")}><img src={ART.plan} alt="" />Plan attack</button>
          </div>
        </>
      )}
    </div>
  );
}

type EditTab = "build" | "traps" | "walls" | "map";

export function MobileEditPanel() {
  const editable = useStore(canEdit);
  const doc = useStore((s) => s.doc);
  const sel = useStore((s) => s.sel);
  const inventory = useStore((s) => s.inventory);
  const wallLevel = useStore((s) => s.wallLevel);
  const editTool = useStore((s) => s.editTool);
  const addSpec = useStore((s) => s.addSpec);
  const [tab, setTab] = useState<EditTab>("build");
  const [query, setQuery] = useState("");

  const counts = useMemo(() => {
    const m = new Map<string, { n: number; level: number }>();
    for (const b of doc?.buildings || []) {
      const c = m.get(b.family) || { n: 0, level: 0 };
      m.set(b.family, { n: c.n + 1, level: Math.max(c.level, b.level) });
    }
    return m;
  }, [doc]);

  const expected = useMemo(() => {
    const have = new Map<string, number>();
    counts.forEach((v, k) => have.set(k, v.n));
    return expectedCounts(inventory, have);
  }, [inventory, counts]);

  const slots = useMemo(() => (doc ? buildingSlots(doc, inventory) : new Map<string, number>()), [doc, inventory]);

  if (!doc) return null;
  if (!editable) return <div className="m-panel"><p className="inset muted">Ask the room owner for editor access to edit this layout.</p></div>;

  const single = sel.b.length === 1 && !sel.w.length ? doc.buildings.find((b) => b.uid === sel.b[0]) : null;
  const wallCount = Object.keys(doc.walls).length;
  const wallInventory = inventory.find((i) => i.family === "wall");
  const wallMax = wallInventory?.max_count || 350;
  const wallLevels = wallInventory?.levels || [wallLevel];
  const previousWallLevel = [...wallLevels].reverse().find((level) => level < wallLevel);
  const nextWallLevel = wallLevels.find((level) => level > wallLevel);

  const families = [...new Set([...counts.keys(), ...inventory.filter((i) => i.family !== "wall").map((i) => i.family)])];
  const allRows = families.map((f) => {
    const inv = inventory.find((i) => i.family === f);
    const effMax = expected.get(f) ?? inv?.max_count ?? 0;
    const isTrap = inv?.kind === "trap" || isTrapFamily(f);
    const inTrapSection = isTrap || f === "hidden_tesla";
    return {
      f, name: inv?.name || display(f), isTrap, inTrapSection,
      have: counts.get(f)?.n || 0, max: effMax, remaining: slots.get(f) ?? 0,
      hidden: !!inv?.hidden, level: counts.get(f)?.level || inv?.max_level || 1,
      fp: inv?.footprint || (isTrap ? 1 : 3),
    };
  }).sort((a, b) => (b.have ? 1 : 0) - (a.have ? 1 : 0) || (b.max - b.have) - (a.max - a.have) || a.name.localeCompare(b.name));

  const buildingRows = allRows.filter((r) => !r.inTrapSection);
  const trapRows = allRows.filter((r) => r.inTrapSection).sort((a, b) => a.name.localeCompare(b.name));
  const trapsPlaced = trapRows.reduce((sum, r) => sum + r.have, 0);
  const trapsMax = trapRows.reduce((sum, r) => sum + r.max, 0);
  const missing = buildingRows.filter((r) => !r.hidden && r.remaining > 0 && r.have < r.max);
  const placeable = buildingRows.filter((r) => r.remaining > 0);
  const missingSet = new Set(missing.map((r) => r.f));
  // Keep a stable alphabetical order so placing one building never reshuffles neighboring tiles.
  const buildOrder = [...placeable].sort((a, b) => a.name.localeCompare(b.name));

  const q = query.trim().toLowerCase();
  const filteredBuild = buildOrder.filter((r) => !q || r.name.toLowerCase().includes(q));
  const filteredOnMap = buildingRows
    .filter((r) => r.have > 0 && (!q || r.name.toLowerCase().includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name));

  const startPlace = (r: { f: string; level: number; fp: number; name: string }) => {
    useStore.setState({ addSpec: { family: r.f, level: r.level, fp: r.fp, name: r.name }, editTool: "add" });
    S().collapseMobilePanel();
    S().flash(`Tap map to place ${r.name}`);
  };

  // Never inject the tall Inspector card while actively placing items, which would shove
  // the Build/Traps tile grid down on every tap. SelectionBar on the map still exposes quick edits.
  const showInspector = editTool !== "add";

  return (
    <div className="m-panel">
      <div className="m-subtabs" role="tablist" aria-label="Edit categories">
        <button role="tab" aria-selected={tab === "build"} onClick={() => setTab("build")}>
          Build{missing.length > 0 && <em className="m-dot">{missing.length}</em>}
        </button>
        <button role="tab" aria-selected={tab === "traps"} onClick={() => setTab("traps")}>
          Traps
        </button>
        <button role="tab" aria-selected={tab === "walls"} onClick={() => setTab("walls")}>
          Walls
        </button>
        <button role="tab" aria-selected={tab === "map"} onClick={() => setTab("map")}>
          On map
        </button>
      </div>

      {showInspector && single && <div className="m-inspector-wrap"><Inspector b={single} doc={doc} /></div>}
      {showInspector && !single && (sel.b.length > 0 || sel.w.length > 0) && (
        <div className="m-multi-sel">
          <span className="m-sub-title">{sel.b.length ? `${sel.b.length + sel.w.length} selected` : `${sel.w.length} walls selected`}</span>
          <LevelControls />
        </div>
      )}

      {tab === "build" && (
        <div className="m-tab-body">
          {buildOrder.length > 8 && (
            <div className="search-field m-search">
              <Search size={14} />
              <input className="input m-compact-input" placeholder="Search buildings…" value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
          )}
          {filteredBuild.length > 0 ? (
            <div className="m-tile-grid">
              {filteredBuild.map((r) => (
                <button
                  key={r.f}
                  type="button"
                  className={"m-tile" + (missingSet.has(r.f) ? " is-missing" : "")}
                  aria-pressed={addSpec?.family === r.f}
                  onClick={() => startPlace(r)}
                >
                  <span className="m-tile-badge">+{r.remaining}</span>
                  <img src={buildingArtwork(r.f, r.level)} alt={r.name} />
                  <span className="m-tile-name">{r.name}</span>
                </button>
              ))}
            </div>
          ) : (
            <div className="m-empty-note">All Town Hall buildings are placed. Switch to <strong>On map</strong> to select or adjust them.</div>
          )}
        </div>
      )}

      {tab === "traps" && (
        <div className="m-tab-body">
          <div className="m-inline-meta">
            <span>Tap a trap to drop on the map</span>
            <span className={"pill " + (trapsPlaced > 0 ? "gold" : "")}>{trapsPlaced} / {trapsMax}</span>
          </div>
          <div className="m-tile-grid">
            {trapRows.map((r) => (
              <button
                key={r.f}
                type="button"
                className="m-tile"
                disabled={r.remaining <= 0}
                aria-pressed={addSpec?.family === r.f}
                onClick={() => startPlace(r)}
              >
                <span className="m-tile-badge">{r.remaining > 0 ? `+${r.remaining}` : "Max"}</span>
                <img src={buildingArtwork(r.f, r.level)} alt={r.name} />
                <span className="m-tile-name">{r.name}</span>
              </button>
            ))}
          </div>
          {trapsPlaced > 0 && (
            <div className="m-chip-wrap">
              {trapRows.filter((r) => r.have > 0).map((r) => (
                <button key={r.f} type="button" className="chip" onClick={() => { S().select(selectAllOfFamily(doc, r.f)); useStore.setState({ editTool: "select" }); S().collapseMobilePanel(); }}>
                  <img src={buildingArtwork(r.f, r.level)} alt="" />
                  {r.name} ({r.have})
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === "walls" && (
        <div className="m-tab-body">
          <div className="m-wall-card">
            <div className="m-wall-top">
              <Art src={buildingArtwork("wall", wallLevel)} size={42} />
              <div className="m-wall-info">
                <strong>Wall Level {wallLevel}</strong>
                <span>{wallCount} / {wallMax} placed</span>
              </div>
              <div className="m-stepper">
                <button type="button" className="icon-btn m-sm-icon" aria-label="Lower wall brush level" disabled={previousWallLevel === undefined} onClick={() => previousWallLevel !== undefined && useStore.setState({ wallLevel: previousWallLevel })}>
                  <Minus size={15} />
                </button>
                <button type="button" className="icon-btn m-sm-icon" aria-label="Raise wall brush level" disabled={nextWallLevel === undefined} onClick={() => nextWallLevel !== undefined && useStore.setState({ wallLevel: nextWallLevel })}>
                  <Plus size={15} />
                </button>
              </div>
            </div>
            <div className="bar"><i style={{ width: `${Math.min(100, Math.round((wallCount / Math.max(1, wallMax)) * 100))}%` }} /></div>
            <div className="grid-2">
              <button type="button" className="btn primary m-cta" onClick={() => { useStore.setState({ editTool: "wall" }); S().collapseMobilePanel(); }}>
                <img src={ART.wall} alt="" />Draw walls
              </button>
              <button type="button" className="btn m-cta-secondary" onClick={() => { S().select({ b: [], w: Object.keys(doc.walls) }); useStore.setState({ editTool: "select" }); S().collapseMobilePanel(); }}>
                Select all
              </button>
            </div>
          </div>
        </div>
      )}

      {tab === "map" && (
        <div className="m-tab-body">
          <div className="search-field m-search">
            <Search size={14} />
            <input className="input m-compact-input" placeholder="Search placed buildings…" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <div className="m-map-grid">
            {filteredOnMap.map((r) => (
              <button
                key={r.f}
                type="button"
                className="m-map-item"
                onClick={() => { S().select(selectAllOfFamily(doc, r.f)); useStore.setState({ editTool: "select" }); S().collapseMobilePanel(); }}
              >
                <Art src={buildingArtwork(r.f, r.level)} size={30} />
                <div className="m-map-text">
                  <strong>{r.name}</strong>
                  <span className={r.max && r.have < r.max ? "warn-text" : ""}>{r.have}{r.max ? ` / ${r.max}` : ""}</span>
                </div>
              </button>
            ))}
          </div>
          {filteredOnMap.length === 0 && <div className="m-empty-note">No matching buildings on the map.</div>}
        </div>
      )}
    </div>
  );
}

type PlanTab = "drop" | "army" | "steps" | "ideas";

const DROP_GROUPS: { id: string; label: string }[] = [
  { id: "quick", label: "Quick" },
  { id: "spells", label: "Spells" },
  { id: "equipment", label: "Equip" },
  { id: "heroes", label: "Heroes" },
  { id: "troops", label: "Troops" },
  { id: "pets", label: "Pets" },
];

export function MobilePlanPanel({ onExport }: { onExport: () => void }) {
  const plan = useStore((s) => s.plan);
  const activeStep = useStore((s) => s.activeStep);
  const armies = useStore((s) => s.armies);
  const armyId = useStore((s) => s.armyId);
  const placing = useStore((s) => s.placing);
  const spells = useStore((s) => s.spells);
  const ideas = useStore((s) => s.ideas);
  const ideasState = useStore((s) => s.ideasState);
  const ideasError = useStore((s) => s.ideasError);
  const activeIdea = useStore((s) => s.activeIdea);
  const editable = useStore(canEdit);
  const playback = useStore((s) => s.playback);
  const doc = useStore((s) => s.doc);
  const scan = useStore((s) => s.scan);
  const battleMode = useStore((s) => s.battleMode);
  const hidePreviousSteps = useStore((s) => s.hidePreviousSteps);
  const st = useStore(useShallow((s) => ({ plan: s.plan, doc: s.doc, activeStep: s.activeStep, spells: s.spells, mode: s.mode, battleMode: s.battleMode })));

  const [tab, setTab] = useState<PlanTab>("drop");
  const [group, setGroup] = useState("quick");
  const [troopSection, setTroopSection] = useState<TroopSection>("normal");
  const [query, setQuery] = useState("");
  const [presets, setPresets] = useState<SavedArmy[]>([]);
  const [link, setLink] = useState("");
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkErr, setLinkErr] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [stepDraft, setStepDraft] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => { presetArmies().then(setPresets).catch(() => {}); }, []);
  useEffect(() => { setRenaming(false); }, [activeStep]);
  useEffect(() => {
    if (!confirmClear) return;
    const t = window.setTimeout(() => setConfirmClear(false), 4000);
    return () => window.clearTimeout(t);
  }, [confirmClear]);

  const steps = orderedSteps(plan);
  const currentStep = plan.steps[activeStep];
  const allArmies = [...armies, ...presets];
  const army = allArmies.find((a) => a.id === armyId) || null;
  const impact = currentImpact(st);
  const phaseContents = useMemo(() => {
    const phases = new Map<string, PlanItem[]>();
    const items = Object.values(plan.items);
    for (const item of items) {
      const current = phases.get(item.step);
      if (current) current.push(item); else phases.set(item.step, [item]);
    }
    return { phases, totalItems: items.length };
  }, [plan.items]);
  const { phases, totalItems } = phaseContents;
  const stepItems = phases.get(activeStep) || [];
  const destroyed = useMemo(() => doc?.buildings.filter((b) => impact?.destroyed.has(b.uid)) || [], [doc, impact]);

  const addStep = () => {
    const order = Math.max(...steps.map((s) => s.order)) + 1;
    const id = uid();
    S().setStep({ id, title: ["Opening", "Funnel", "Main push", "Clean up"][Math.min(3, steps.length)] || `Step ${order}`, order });
    useStore.setState({ activeStep: id });
  };
  const play = () => {
    if (playback && playback.pausedAt === undefined) { useStore.setState({ playback: null }); return; }
    useStore.setState({ playback: { started: performance.now(), duration: playbackDuration() } });
    S().collapseMobilePanel();
    requestRender();
  };
  const scrub = (t: number) => {
    useStore.setState({ playback: { started: performance.now() - t * 1000, duration: playbackDuration(), pausedAt: t } });
    requestRender();
  };
  const doImport = async () => {
    setLinkBusy(true); setLinkErr(null);
    try { await importArmyLink(link); setLink(""); } catch (e) { setLinkErr((e as Error).message); } finally { setLinkBusy(false); }
  };
  const commitRename = () => {
    const t = stepDraft.trim();
    if (t && currentStep) S().setStep({ ...currentStep, title: t.slice(0, 30) });
    setRenaming(false);
  };

  const shownPalette = group === "quick" && !query
    ? QUICK.flatMap((slug) => planningPiece("spells", slug) || planningPiece("equipment", slug) || [])
    : catalog.filter((entry) => (group === "quick" || entry.group === group)
      && (group !== "troops" || entry.troopSection === troopSection)
      && entry.name.toLowerCase().includes(query.trim().toLowerCase()));

  const armyUsed = useMemo(() => countPlacedArmyItems(plan), [plan]);

  const armyPieces = army ? [
    ...heroes(army.recipe).map((h) => ({ entry: planningPiece("heroes", h.name), total: 1 })),
    ...army.recipe.sieges.map((name) => ({ entry: planningPiece("troops", name), total: 1 })),
    ...Object.entries(army.recipe.troops).map(([name, count]) => ({ entry: planningPiece("troops", name), total: count })),
    ...Object.entries(army.recipe.spells).map(([name, count]) => ({ entry: planningPiece("spells", name), total: count })),
    ...heroes(army.recipe).flatMap((h) => h.equipment).map((name) => ({ entry: planningPiece("equipment", name), total: 1 })).filter(({ entry }) =>
      entry && (hasStandaloneEquipmentPreview(entry.slug) || spells.some((spell) => spell.slug === entry.slug && spell.damage.type !== "none"))),
  ] : [];

  return (
    <div className="m-panel">
      {/* Persistent compact attack phase strip + Play/Export */}
      <div className="m-phase-bar">
        <div className="steps m-phase-chips">
          {steps.map((s, idx) => {
            const active = s.id === activeStep;
            return (
              <div key={s.id} className="m-step-pill-wrap" data-active={active || undefined}>
                <button type="button" className="step-chip m-step-pill" aria-pressed={active}
                  onClick={() => useStore.setState({ activeStep: s.id, playback: null })}>
                  <b>{idx + 1}</b><span>{s.title}</span>
                </button>
                {editable && active && steps.length > 1 && (
                  <button
                    type="button"
                    className="m-step-del"
                    aria-label={`Delete ${s.title}`}
                    title={`Delete ${s.title}`}
                    onClick={() => S().removeStep(s.id)}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            );
          })}
          {editable && (
            <button type="button" className="step-chip m-step-add" aria-label="Add attack section" onClick={addStep}>
              <Plus size={14} />
            </button>
          )}
        </div>
        <div className="m-phase-actions">
          <button type="button" className="icon-btn m-sm-icon" disabled={!totalItems} aria-label={playback && playback.pausedAt === undefined ? "Stop" : "Play plan"} onClick={play}>
            {playback && playback.pausedAt === undefined ? <Pause size={15} /> : <Play size={15} />}
          </button>
          <button type="button" className="icon-btn m-sm-icon" disabled={!totalItems} aria-label="Export plan" onClick={onExport}>
            <Film size={15} />
          </button>
        </div>
      </div>

      <div className="m-subtabs" role="tablist" aria-label="Plan tools">
        {editable && <button role="tab" aria-selected={tab === "drop"} onClick={() => setTab("drop")}>Drop</button>}
        <button role="tab" aria-selected={tab === "army"} onClick={() => setTab("army")}>Army</button>
        <button role="tab" aria-selected={tab === "steps"} onClick={() => setTab("steps")}>Steps</button>
        <button role="tab" aria-selected={tab === "ideas"} onClick={() => setTab("ideas")}>Ideas</button>
      </div>

      {tab === "drop" && editable && (
        <div className="m-tab-body">
          <div className="steps m-cat-chips">
            {DROP_GROUPS.map((g) => (
              <button key={g.id} type="button" className="chip" aria-pressed={group === g.id} onClick={() => setGroup(g.id)}>{g.label}</button>
            ))}
          </div>
          {group === "troops" && (
            <div className="segmented m-mini-seg" role="group" aria-label="Troop section">
              {TROOP_SECTIONS.map(({ id, label }) => (
                <button key={id} type="button" aria-pressed={troopSection === id} onClick={() => setTroopSection(id)}>{label}</button>
              ))}
            </div>
          )}
          <div className="search-field m-search">
            <Search size={14} />
            <input className="input m-compact-input" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search planning pieces" placeholder="Search spells, troops, heroes…" />
          </div>
          <div className="m-drop-grid">
            {shownPalette.map((entry) => {
              const art = ART_ROOT + "/" + entry.art;
              const active = placing?.name === entry.name;
              const area = entry.group === "spells" || hasStandaloneEquipmentPreview(entry.slug) || spells.some((spell) => spell.slug === entry.slug && spell.kind === "equipment");
              return (
                <button
                  type="button"
                  key={entry.group + entry.slug}
                  className="m-drop-tile"
                  title={entry.name}
                  aria-pressed={active}
                  onClick={() => {
                    useStore.setState({
                      placing: active ? null : area ? { kind: "spell", slug: entry.slug, name: entry.name } : { kind: "unit", name: entry.name, art },
                      selectedItem: null,
                      planTool: "move",
                    });
                    if (!active) S().collapseMobilePanel();
                  }}
                >
                  <img src={art} alt={entry.name} loading="lazy" />
                </button>
              );
            })}
          </div>
          {placing && (
            <p className="muted small">
              {placing.kind === "spell" && isDirectionalEquipment(placing.slug)
                ? `Drag on the map to aim ${placing.name}.`
                : `Tap the map to place ${placing.name}.`}
            </p>
          )}
        </div>
      )}

      {tab === "army" && (
        <div className="m-tab-body">
          <div className="steps m-cat-chips">
            {allArmies.map((a) => (
              <button key={a.id} type="button" className="step-chip m-step-pill" aria-pressed={a.id === armyId}
                onClick={() => useStore.setState({ armyId: a.id === armyId ? null : a.id, ideas: null, activeIdea: null })}>
                {heroes(a.recipe)[0] ? <Art src={iconFor(heroes(a.recipe)[0].name, "hero")} size={18} /> : null}{a.name}
              </button>
            ))}
          </div>
          {army && editable && (
            <>
              <div className="m-drop-grid">
                {armyPieces.map(({ entry, total }) => {
                  if (!entry) return null;
                  const art = ART_ROOT + "/" + entry.art;
                  const { name, slug, group: grp } = entry;
                  const active = placing?.name === name;
                  const placed = placedCountForEntry(armyUsed, entry);
                  const remaining = Math.max(0, total - placed);
                  const depleted = remaining === 0;
                  return (
                    <button key={grp + slug} type="button" className={"m-drop-tile" + (depleted ? " is-used" : "")} aria-pressed={active}
                      title={placed > 0 ? `${name} (${remaining} of ${total} left)` : name}
                      onClick={() => {
                        const next = active ? null : (grp === "spells" || grp === "equipment" ? { kind: "spell" as const, name, slug } : { kind: "unit" as const, name, art });
                        useStore.setState({ placing: next, selectedItem: null, planTool: "move" });
                        if (next) S().collapseMobilePanel();
                      }}>
                      <img src={art} alt={name} />
                      {(total > 1 || depleted) && (
                        <span className={"m-tile-badge" + (depleted ? " is-zero" : "")}>
                          {depleted && total === 1 ? "✓" : remaining}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              {army.link && <button type="button" className="btn small ghost" onClick={() => deleteArmy(army.id)}><Trash2 size={14} />Remove saved army</button>}
            </>
          )}
          <div className="m-link-row">
            <input className="input m-compact-input" placeholder="Paste Clash army link…" value={link} onChange={(e) => setLink(e.target.value)} inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
            <button type="button" className="btn small" onClick={doImport} disabled={!link.trim() || linkBusy}>{linkBusy ? <Spinner /> : <Link2 size={14} />}Save</button>
          </div>
          {linkErr && <p className="m-alert">{linkErr}</p>}
        </div>
      )}

      {tab === "steps" && (
        <div className="m-tab-body">
          <div className="phase-list">
            {steps.map((section) => {
              const contents = phases.get(section.id) || [];
              const icons = [...new Set(contents.map(entryArt).filter(Boolean))].slice(0, 5) as string[];
              const destroyCount = contents.filter((item) => item.kind === "destroy").length;
              return (
                <div key={section.id} className="m-phase-row-wrap">
                  <button type="button" className="phase-row m-phase-row" aria-pressed={section.id === activeStep}
                    onClick={() => useStore.setState({ activeStep: section.id, playback: null })}>
                    <span><strong>{section.title}</strong><small>{contents.length ? `${contents.length} items` : "Empty"}</small></span>
                    <span className="phase-icons">
                      {icons.map((src) => <img key={src} src={src} alt="" />)}
                      {destroyCount > 0 && <span className="phase-destroy-pill" title={`${destroyCount} marked destroyed`}><CircleX size={11} />{destroyCount}</span>}
                    </span>
                  </button>
                  {editable && steps.length > 1 && (
                    <button
                      type="button"
                      className="icon-btn m-phase-del"
                      aria-label={`Delete ${section.title}`}
                      title={`Delete ${section.title}`}
                      onClick={() => S().removeStep(section.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          <button
            type="button"
            className="chip step-filter-toggle"
            aria-pressed={hidePreviousSteps}
            onClick={() => S().toggleHidePreviousSteps()}
          >
            <EyeOff size={14} />
            <span>Hide previous steps</span>
            <span className="step-filter-state">{hidePreviousSteps ? "On" : "Off"}</span>
          </button>
          {editable && (renaming && currentStep ? (
            <form className="m-link-row" onSubmit={(e) => { e.preventDefault(); commitRename(); }}>
              <input className="input m-compact-input" autoFocus maxLength={30} value={stepDraft} onChange={(e) => setStepDraft(e.target.value)} placeholder="Section name" />
              <button className="btn small primary" type="submit">Save</button>
            </form>
          ) : (
            <div className="m-step-tools">
              <button type="button" className="chip" onClick={() => { if (currentStep) { setStepDraft(currentStep.title); setRenaming(true); } }}><Pencil size={13} />Rename</button>
              {stepItems.length > 0 && <button type="button" className="chip" onClick={() => S().clearStep(activeStep)}><Eraser size={13} />Clear step</button>}
              {steps.length > 1 && <button type="button" className="chip" style={{ color: "#ff9b90" }} onClick={() => S().removeStep(activeStep)}><Trash2 size={13} />Delete</button>}
              {(steps.length > 1 || totalItems > 0) && (
                <button type="button" className={confirmClear ? "chip warn" : "chip"}
                  onClick={() => {
                    if (!confirmClear) { setConfirmClear(true); return; }
                    setConfirmClear(false);
                    S().clearPlan();
                    S().flash("Plan cleared");
                  }}>
                  {confirmClear ? "Tap to confirm" : "Clear all"}
                </button>
              )}
            </div>
          ))}
          {totalItems > 0 && (
            <div className="m-link-row">
              <span className="muted small">Timeline</span>
              <input type="range" style={{ flex: 1 }} min={0} max={playbackDuration()} step={0.05}
                value={playback ? (playback.pausedAt ?? Math.min(playback.duration, (performance.now() - playback.started) / 1000)) : playbackDuration()}
                aria-label="Scrub plan timeline" onChange={(e) => scrub(Number(e.target.value))} />
              {playback && <button type="button" className="btn small ghost" onClick={() => useStore.setState({ playback: null })}>Live</button>}
            </div>
          )}
        </div>
      )}

      {tab === "ideas" && (
        <div className="m-tab-body">
          <div className="m-ideas-head">
            <div className="m-ideas-meta">
              <strong>{army ? army.name : "Any army"}</strong>
              <span>{scan?.battle_modes?.find((m) => m.id === battleMode)?.label.split(" · ")[0] || "Normal"}</span>
            </div>
            <button type="button" className="btn small gold" onClick={() => loadIdeas()} disabled={ideasState === "loading"}>
              {ideasState === "loading" ? <Spinner /> : <Sparkles size={14} />}{ideas ? "Refresh" : "Find"}
            </button>
          </div>
          {ideasState === "loading" && <div className="m-empty-note">Testing openings against this base…</div>}
          {ideasState === "error" && <p className="m-alert">{ideasError}</p>}
          {!ideas && ideasState === "idle" && <div className="m-empty-note">Pick an army or tap <strong>Find</strong> to scan weak spots on this base.</div>}
          {ideas && ideas.length === 0 && <div className="m-empty-note">No distinct openings found for this army.</div>}
          {ideas?.map((idea, i) => (
            <IdeaCard key={i} idea={idea} active={activeIdea === i}
              onHover={(on) => { transient.hoverIdea = on ? i : null; requestRender(); }}
              onPick={() => useStore.setState({ activeIdea: activeIdea === i ? null : i })} />
          ))}
        </div>
      )}

      {impact && (destroyed.length > 0 || impact.defenderDead.size > 0 || impact.destroyedWalls.size > 0 || impact.statuses.size > 0 || impact.defenderStatuses.size > 0) && (
        <div className="m-impact-strip">
          {destroyed.length > 0 && <span className="m-impact-ko">Takes out {destroyed.length}</span>}
          {impact.defenderDead.size > 0 && <span className="m-impact-ko">{impact.defenderDead.size} defender{impact.defenderDead.size === 1 ? "" : "s"} down</span>}
          {impact.destroyedWalls.size > 0 && <span>{impact.destroyedWalls.size} walls</span>}
          {(impact.statuses.size > 0 || impact.defenderStatuses.size > 0) && <span>{new Set([...impact.statuses.keys(), ...impact.defenderStatuses.keys()]).size} affected</span>}
        </div>
      )}
    </div>
  );
}
