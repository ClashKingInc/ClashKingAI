import { Camera, Film, ImageIcon, Sparkles, X, Zap, ZapOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { importFiles, isVideoFile, loadDemo, loadIdeas, type ImportProgress } from "../actions";
import { ART, townHallIcon } from "../assets";
import { requestRender } from "../map/view";
import { S, useStore, canEdit } from "../store";
import { Art, Section, Spinner } from "../ui/common";

const IMAGE_STAGES = ["Uploading", "Finding the village grid", "Reading buildings and levels", "Tracing walls"];
const SCREENSHOT_STAGES = ["Uploading", "Finding the village grid", "Reading each screenshot", "Merging screenshots", "Tracing walls"];
const VIDEO_STAGES = ["Uploading", "Picking the sharpest frames", "Reading every frame", "Merging frames into one base", "Tracing walls"];

export function ScanPanel() {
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
  const [over, setOver] = useState(false);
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
    } catch (e) {
      if (!ac.signal.aborted) setError((e as Error).message);
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      setBusy(null);
    }
  }

  // Allow Ctrl+V / Cmd+V clipboard screenshot paste (especially helpful inside Discord Activity).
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
      ? Math.max(4, Math.round((uploadPct / 100) * (100 / (stages.length + 1))))
      : Math.round(((stageIdx + 1) / (stages.length + 1)) * 100))
    : 0;
  const isExample = scan?.demo;
  const activeScenery = sceneryOverride || scan?.scenery || "background_war";
  const detectedSc = scan?.scenery_info;
  const activeScLabel = sceneries.find((s) => s.name === activeScenery)?.display_name || detectedSc?.display_name || "Classic War Scenery";
  const warSceneries = sceneries.filter((s) => s.home_type === "war");
  const homeSceneries = sceneries.filter((s) => s.home_type !== "war");

  return (
    <div>
      <Section>
        {busy ? (
          <div className="dropzone" aria-live="polite">
            <img className="th" src={townHallIcon(19)} alt="" />
            <h3>{busy.kind === "video" ? (stageIdx === 0 ? "Uploading your video" : "Reading your video")
              : busy.kind === "screenshots" ? `Reading ${busy.count} screenshots` : "Reading your screenshot"}</h3>
            <div className="bar" style={{ width: "100%" }}><i style={{ width: `${barPct}%` }} /></div>
            <div className="progress-steps" style={{ justifySelf: "stretch", textAlign: "left" }}>
              {stages.map((s, i) => {
                const label = i === 0 && stageIdx === 0
                  ? (busy.progress.note
                    || (busy.progress.totalMB
                      ? `Uploading (${uploadPct}% · ${busy.progress.loadedMB?.toFixed(1)} / ${busy.progress.totalMB.toFixed(1)} MB)`
                      : s))
                  : s;
                return (
                  <div key={s} className={"pstep " + (i < stageIdx ? "done" : i === stageIdx ? "active" : "")}><i>{i < stageIdx ? "✓" : i + 1}</i>{label}</div>
                );
              })}
            </div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", gap: 8 }}>
              <button type="button" className="btn small ghost" onClick={() => abortRef.current?.abort()}><X size={14} />Cancel</button>
            </div>
          </div>
        ) : (
          <div className={"dropzone" + (over ? " over" : "")}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); void handle(e.dataTransfer.files); }}>
            <img className="th" src={townHallIcon(19)} alt="" />
            <h3>Scan a base</h3>
            <p className="muted">Choose or paste up to five overlapping screenshots of the same base, or one video up to 15 seconds.</p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
                <button className="btn primary" disabled={!editable} onClick={() => input.current?.click()}>
                  <Camera size={18} />Screenshots or video
                </button>
              {!isExample && <button className="btn" onClick={() => loadDemo()} disabled={!editable || !!loading}>{loading ? <Spinner /> : <Sparkles size={16} />}Example base</button>}
            </div>
            <div style={{ display: "flex", gap: 14, color: "var(--muted)", fontSize: 12 }}>
              <span style={{ display: "flex", alignItems: "center", gap: 4 }}><ImageIcon size={14} />PNG, JPG, WebP</span>
              <span style={{ display: "flex", alignItems: "center", gap: 4 }}><Film size={14} />MP4, MOV, WebM</span>
            </div>
            <input ref={input} type="file" hidden multiple accept="image/png,image/jpeg,image/webp,video/mp4,video/quicktime,video/webm,.mov,.mp4,.webm"
              onChange={(e) => { void handle(e.target.files); e.target.value = ""; }} />
          </div>
        )}
        {error && <p className="inset" style={{ color: "#ffb4ab" }} role="alert">{error}</p>}
      </Section>

      {scan && doc && !busy && (
        <>
          <Section title={isExample ? "Example base" : "What we found"} action={scan.source?.alignment && (
            <button className="chip" aria-pressed={layers.compare} onClick={() => useStore.setState({ layers: { ...layers, compare: !layers.compare } })}>Compare</button>
          )}>
            <div className="grid-2">
              <div className="stat"><small>Town Hall</small><b style={{ display: "flex", alignItems: "center", gap: 6 }}><Art src={townHallIcon(scan.town_hall)} size={24} />{scan.town_hall ?? "?"}</b></div>
              <div className="stat"><small>Buildings · walls</small><b>{doc.buildings.length} · {Object.keys(doc.walls).length}</b></div>
            </div>
            {sceneries.length > 0 && (
              <label className="field">
                <span style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span>Scenery</span>
                  {detectedSc && !sceneryOverride && detectedSc.confidence !== undefined && (
                    <span className="pill green">Detected · {Math.round(detectedSc.confidence * 100)}%</span>
                  )}
                </span>
                <select className="input" value={activeScenery} aria-label="Base scenery" disabled={!editable} onChange={(e) => S().setRoomSetting("sceneryOverride", e.target.value)}>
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
                {activeScLabel && detectedSc && !sceneryOverride && detectedSc.foundation && (
                  <span className="muted small">Ground pads matched to {activeScLabel}.</span>
                )}
              </label>
            )}
            {scan.battle_modes?.length ? (
              <label className="field">
                <span>Battle mode</span>
                <select
                  className="input"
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
              </label>
            ) : null}
            <button
              type="button"
              className="row setting-toggle"
              aria-pressed={superchargeAnimation}
              onClick={() => { S().toggleSuperchargeAnimation(); requestRender(); }}
            >
              <span className={superchargeAnimation ? "setting-icon supercharge-on" : "setting-icon"}>
                {superchargeAnimation ? <Zap size={17} /> : <ZapOff size={17} />}
              </span>
              <div>
                <strong>Supercharge animations</strong>
                <span className="sub">{superchargeAnimation ? "Sparkles and ground glow enabled" : "Paused for a calmer map"}</span>
              </div>
              <span className={"pill " + (superchargeAnimation ? "green" : "")}>{superchargeAnimation ? "On" : "Off"}</span>
            </button>
          </Section>
          <Section>
            <div className="grid-2">
              <button className="btn block" onClick={() => S().setMode("edit")}><img src={ART.edit} alt="" />Edit layout</button>
              <button className="btn block gold" onClick={() => S().setMode("plan")}><img src={ART.plan} alt="" />Plan attack</button>
            </div>
          </Section>
        </>
      )}
    </div>
  );
}
