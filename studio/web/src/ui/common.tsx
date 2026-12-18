import { X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useStore } from "../store";

export function Art({ src, alt = "", size = 28, className }: { src: string | null | undefined; alt?: string; size?: number; className?: string }) {
  const [bad, setBad] = useState(false);
  useEffect(() => setBad(false), [src]);
  if (!src || bad) return <span style={{ width: size, height: size, display: "inline-block" }} aria-hidden />;
  return <img src={src} alt={alt} width={size} height={size} className={className} style={{ width: size, height: size, objectFit: "contain" }} loading="lazy" onError={() => setBad(true)} draggable={false} />;
}

export function Toast() {
  const toast = useStore((s) => s.toast);
  if (!toast) return null;
  return <div className="toast glass" role="status" style={toast.tone === "error" ? { color: "#ffb4ab" } : undefined}>{toast.text}</div>;
}

export function Section({ title, action, children }: { title?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="section">
      {(title || action) && <div className="section-head">{title ? <h3>{title}</h3> : <span />}{action}</div>}
      {children}
    </section>
  );
}

export function Modal({
  open,
  onClose,
  title,
  className,
  hideHeader,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  className?: string;
  hideHeader?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      // Focus the dialog itself on open so the close button doesn't get a bright focus ring immediately.
      d.focus({ preventScroll: true });
    }
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      className={className ? `modal ${className}` : "modal"}
      aria-label={hideHeader ? title : undefined}
      onClose={onClose}
      onClick={(e) => { if (e.target === ref.current) onClose(); }}
    >
      <div className="modal-body">
        {!hideHeader && (
          <div className="modal-head">
            <h2>{title}</h2>
            <button type="button" className="modal-close" onClick={onClose} aria-label="Close">
              <X size={16} />
            </button>
          </div>
        )}
        {children}
      </div>
    </dialog>
  );
}

export function Spinner() { return <span className="spin" aria-hidden />; }
