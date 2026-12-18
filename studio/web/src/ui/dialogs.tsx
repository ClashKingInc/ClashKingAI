import { Download, Film, Share2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useStore, S } from "../store";
import { Modal, Spinner } from "./common";

export function ExportDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const hasPlan = useStore((s) => Object.keys(s.plan.items).length > 0);
  const [progress, setProgress] = useState<number | null>(null);
  const [result, setResult] = useState<{ blob: Blob; name: string; url: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<"save" | "share" | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const resultUrlRef = useRef<string | null>(null);

  const clearResult = () => {
    if (resultUrlRef.current) {
      URL.revokeObjectURL(resultUrlRef.current);
      resultUrlRef.current = null;
    }
    setResult(null);
  };

  const run = async () => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setErr(null);
    clearResult();
    setProgress(0);
    const prevMode = S().mode;
    try {
      const { exportPlanVideo } = await import("../export");
      const r = await exportPlanVideo(setProgress, ac.signal);
      if (ac.signal.aborted) return;
      const url = URL.createObjectURL(r.blob);
      resultUrlRef.current = url;
      setResult({ ...r, url });
    } catch (e) {
      if (!ac.signal.aborted) setErr((e as Error).message);
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      setProgress(null);
      if (S().mode !== prevMode) S().setMode(prevMode);
    }
  };

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      clearResult();
      setErr(null);
      setBusyAction(null);
      return;
    }
    if (hasPlan) {
      void run();
    }
    return () => {
      abortRef.current?.abort();
    };
  }, [open, hasPlan]);

  const close = () => {
    abortRef.current?.abort();
    clearResult();
    onClose();
  };

  const handleAction = async (kind: "save" | "share") => {
    if (!result || busyAction) return;
    setErr(null);
    setBusyAction(kind);
    try {
      const { saveVideoBlob, shareVideoBlob } = await import("../export");
      if (kind === "save") await saveVideoBlob(result.blob, result.name);
      else await shareVideoBlob(result.blob, result.name);
    } catch (e) {
      setErr((e as Error).message || "Could not export video.");
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <Modal open={open} onClose={close} title="Export video">
      {!hasPlan && <p className="inset muted">Add arrows, troops, or spells in Plan first to export a video.</p>}
      {progress !== null && (
        <div style={{ display: "grid", gap: 8 }}>
          <div className="bar"><i style={{ width: `${Math.round(progress * 100)}%` }} /></div>
          <span className="muted small" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Spinner />Recording plan… {Math.round(progress * 100)}%
          </span>
        </div>
      )}
      {err && <p style={{ color: "#ffb4ab" }}>{err}</p>}
      {result && <video className="preview-media" src={result.url} autoPlay loop muted playsInline controls />}
      {result ? (
        <div className="grid-2">
          <button className="btn" disabled={busyAction !== null} onClick={() => void handleAction("save")}>
            {busyAction === "save" ? <Spinner /> : <Download size={16} />}Save
          </button>
          <button className="btn primary" disabled={busyAction !== null} onClick={() => void handleAction("share")}>
            {busyAction === "share" ? <Spinner /> : <Share2 size={16} />}Share
          </button>
        </div>
      ) : (
        hasPlan && progress === null && (
          <button className="btn primary block" onClick={() => void run()}>
            <Film size={16} />Record video
          </button>
        )
      )}
    </Modal>
  );
}

export function LabelDialog() {
  const pt = useStore((s) => s.pendingLabel);
  const [text, setText] = useState("");
  useEffect(() => { if (pt) setText(""); }, [pt]);
  const close = () => useStore.setState({ pendingLabel: null });
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    S().saveLabel(text);
  };
  return (
    <Modal open={!!pt} onClose={close} title="Add map label">
      <form style={{ display: "grid", gap: 12 }} onSubmit={save}>
        <input className="input" autoFocus maxLength={60} placeholder="e.g. Funnel with King, Fireball here" value={text} onChange={(e) => setText(e.target.value)} />
        <div className="grid-2">
          <button type="button" className="btn" onClick={close}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!text.trim()}>Place label</button>
        </div>
      </form>
    </Modal>
  );
}

const SHORTCUT_GROUPS: [string, [string, string][]][] = [
  ["Navigation", [
    ["1 / 2 / 3", "Switch Scan / Edit / Plan"],
    ["Space + drag", "Pan canvas in any tool"],
    ["[ / ]", "Rotate view 90°"],
    ["+ / - / 0", "Zoom in, out, or fit base"],
  ]],
  ["Edit layout", [
    ["V / M / W / E", "Select / Box / Wall / Erase"],
    ["R / D", "Rotate or duplicate selection"],
    ["Alt + drag", "Duplicate while dragging"],
    ["Arrow keys", "Nudge selection 1 tile"],
    ["Cmd/Ctrl + A", "Select all of same type"],
    ["Cmd/Ctrl + Z", "Undo (Shift to redo)"],
  ]],
  ["Plan attack", [
    ["V / A / P / T / X / E", "Move / Arrow / Draw / Label / Destroy / Erase"],
    ["Space", "Play or stop plan"],
    ["Delete", "Remove selected item"],
  ]],
];

export function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose} title="Keyboard shortcuts">
      <div style={{ display: "grid", gap: 12, maxHeight: "65dvh", overflowY: "auto" }}>
        {SHORTCUT_GROUPS.map(([group, rows]) => (
          <div key={group} style={{ display: "grid", gap: 6 }}>
            <strong style={{ fontSize: 13, color: "var(--gold)" }}>{group}</strong>
            {rows.map(([keys, desc]) => (
              <div key={keys} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: "4px 0" }}>
                <span className="small" style={{ color: "var(--fg-2)" }}>{desc}</span>
                <kbd className="kbd">{keys}</kbd>
              </div>
            ))}
          </div>
        ))}
      </div>
    </Modal>
  );
}
