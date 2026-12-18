import { useCallback, useEffect, useRef, useState } from "react";
import { loadCatalogs, loadDemo, loadInventory, loadModeSpells, restoreLocalDraft } from "./actions";
import { startLocalDraftSync } from "./draft";
import { MapCanvas } from "./map/MapCanvas";
import { preloadSpriteIndex } from "./map/kit";
import { cam, requestRender } from "./map/view";
import { EditPanel } from "./panels/EditPanel";
import { MobileEditPanel, MobilePlanPanel, MobileScanPanel } from "./panels/MobilePanels";
import { PlanPanel } from "./panels/PlanPanel";
import { ScanPanel } from "./panels/ScanPanel";
import { CompareBar, DesktopStatus, MapHud, ModeBar, SelectionBar, ToolRail, TopBar } from "./ui/chrome";
import { Toast } from "./ui/common";
import { ExportDialog, LabelDialog, ShortcutsDialog } from "./ui/dialogs";
import { detectLayout, useStore, type LayoutMode, type Mode, type SheetSnap } from "./store";

const TITLES: Record<Mode, string> = { scan: "Scan", edit: "Edit layout", plan: "Plan attack" };

function readViewport() {
  const vw = window.visualViewport?.width || window.innerWidth;
  const vh = window.visualViewport?.height || window.innerHeight;
  return { vw, vh, layout: detectLayout(vw, vh) };
}

function useViewport() {
  const [vp, setVp] = useState(readViewport);
  useEffect(() => {
    const on = () => {
      const next = readViewport();
      setVp((prev) => {
        if (prev.layout !== next.layout && next.layout === "mobile-landscape") {
          // Give the landscape layout a fresh fit after rotating from portrait.
          requestAnimationFrame(() => { cam.fit(); requestRender(); });
        }
        return next;
      });
      useStore.setState({ layout: next.layout, mobile: next.layout !== "desktop" });
    };
    on();
    window.addEventListener("resize", on);
    window.visualViewport?.addEventListener("resize", on);
    return () => {
      window.removeEventListener("resize", on);
      window.visualViewport?.removeEventListener("resize", on);
    };
  }, []);
  return { ...vp, mobile: vp.layout !== "desktop" };
}

function Sheet({ children, title, mobile, activity, vh }: { children: React.ReactNode; title: string; mobile: boolean; activity: boolean; vh: number }) {
  const snap = useStore((s) => s.sheet);
  const heights: Record<SheetSnap, number> = {
    collapsed: 24,
    half: activity ? Math.max(210, Math.round(vh * 0.4)) : Math.max(240, Math.round(vh * 0.44)),
    full: activity ? Math.max(320, Math.round(vh * 0.78)) : Math.max(360, Math.round(vh * 0.82)),
  };
  const [dragH, setDragH] = useState<number | null>(null);
  const gesture = useRef<{ id: number; y0: number; h0: number; lastY: number; lastT: number; vy: number; moved: boolean } | null>(null);
  const h = dragH ?? heights[snap];

  useEffect(() => {
    document.documentElement.style.setProperty("--sheet-h", mobile ? `${h}px` : "0px");
    if (activity) return;
    const cs = getComputedStyle(document.documentElement);
    const tab = (parseFloat(cs.getPropertyValue("--tabbar-h")) || 58) + (parseFloat(cs.getPropertyValue("--safe-b")) || 0);
    cam.inset = mobile ? { t: 54, r: 0, b: tab + Math.min(h, heights.half) + 56, l: 0 } : { t: 60, r: 424, b: 0, l: 64 };
    cam.sync();
    requestRender();
  }, [activity, h, mobile, vh]);

  const onDown = (e: React.PointerEvent) => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    gesture.current = { id: e.pointerId, y0: e.clientY, h0: h, lastY: e.clientY, lastT: performance.now(), vy: 0, moved: false };
  };
  const onMove = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    const dy = g.y0 - e.clientY;
    if (!g.moved && Math.abs(dy) < 6) return;
    g.moved = true;
    const now = performance.now();
    const dt = Math.max(1, now - g.lastT);
    g.vy = (g.lastY - e.clientY) / dt;
    g.lastY = e.clientY; g.lastT = now;
    setDragH(Math.max(heights.collapsed, Math.min(heights.full, g.h0 + dy)));
  };
  const onUp = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    gesture.current = null;
    if (!g.moved) {
      setDragH(null);
      useStore.setState({ sheet: snap === "collapsed" ? "half" : "collapsed" });
      return;
    }
    const cur = dragH ?? h;
    setDragH(null);
    const order: SheetSnap[] = ["collapsed", "half", "full"];
    let target: SheetSnap;
    if (g.vy > 0.45) target = cur > heights.half - 20 ? "full" : "half";
    else if (g.vy < -0.45) target = cur < heights.half + 20 ? "collapsed" : "half";
    else target = order.reduce((a, b) => (Math.abs(heights[b] - cur) < Math.abs(heights[a] - cur) ? b : a));
    useStore.setState({ sheet: target });
  };

  return (
    <aside className={"sheet" + (dragH !== null ? " dragging" : "") + (mobile && snap === "collapsed" ? " collapsed" : "")}
      style={mobile ? { height: h } : undefined} aria-label={title}>
      {mobile && (
        <div
          className="sheet-header sheet-handle-only"
          role="button"
          tabIndex={0}
          aria-label={snap === "collapsed" ? `Open ${title} panel` : `Collapse ${title} panel`}
          aria-expanded={snap !== "collapsed"}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              useStore.setState({ sheet: snap === "collapsed" ? "half" : "collapsed" });
            }
          }}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
        >
          <div className="sheet-pill" aria-hidden />
        </div>
      )}
      <div className="sheet-body">
        {children}
      </div>
    </aside>
  );
}

/**
 * Clash of Clans Village Editor-style right pull-out drawer for phone landscape.
 * Keeps the map full-bleed when tucked away and supports both tap and horizontal swipe.
 */
function LandscapeDrawer({
  children,
  vw,
  mode,
  hasRightSidebar,
}: {
  children: React.ReactNode;
  vw: number;
  mode: Mode;
  hasRightSidebar: boolean;
}) {
  const open = useStore((s) => s.drawerOpen);
  const rightChrome = hasRightSidebar
    ? Math.max(80, parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--discord-safe-area-inset-right")) || 0)
    : 0;
  const drawerW = hasRightSidebar
    ? Math.min(324, Math.max(256, Math.round((vw - rightChrome) * 0.42)))
    : Math.min(324, Math.max(276, Math.round(vw * 0.39)));
  const [dragOffset, setDragOffset] = useState<number | null>(null);
  const gesture = useRef<{ id: number; x0: number; offset0: number; lastX: number; lastT: number; vx: number; moved: boolean } | null>(null);
  const visibleW = dragOffset ?? (open ? drawerW : 0);

  useEffect(() => {
    document.documentElement.style.setProperty("--drawer-w", `${drawerW}px`);
    document.documentElement.style.setProperty("--drawer-offset", `${visibleW}px`);
    const cs = getComputedStyle(document.documentElement);
    const safeT = parseFloat(cs.getPropertyValue("--safe-t")) || 0;
    const safeB = parseFloat(cs.getPropertyValue("--safe-b")) || 0;
    const safeL = parseFloat(cs.getPropertyValue("--safe-l")) || 0;
    // In voice-call Activities the drawer docks flush to right: 0; in mobile DM / text
    // channel Activities we reserve `rightChrome` so the tab and HUD stay clear of
    // Discord's translucent right control sidebar.
    cam.inset = {
      t: safeT + 44,
      r: rightChrome + (open ? drawerW + 10 : 34),
      b: safeB + (mode === "scan" ? 10 : 58),
      l: safeL + 10,
    };
    cam.sync();
    requestRender();
    return () => {
      document.documentElement.style.removeProperty("--drawer-offset");
    };
  }, [drawerW, visibleW, open, mode, rightChrome]);

  const onDown = (e: React.PointerEvent) => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    gesture.current = { id: e.pointerId, x0: e.clientX, offset0: visibleW, lastX: e.clientX, lastT: performance.now(), vx: 0, moved: false };
  };
  const onMove = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    const dx = g.x0 - e.clientX;
    if (!g.moved && Math.abs(dx) < 6) return;
    g.moved = true;
    const now = performance.now();
    const dt = Math.max(1, now - g.lastT);
    g.vx = (g.lastX - e.clientX) / dt;
    g.lastX = e.clientX; g.lastT = now;
    setDragOffset(Math.max(0, Math.min(drawerW, g.offset0 + dx)));
  };
  const onUp = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    gesture.current = null;
    if (!g.moved) {
      setDragOffset(null);
      useStore.setState({ drawerOpen: !open });
      return;
    }
    const cur = dragOffset ?? visibleW;
    setDragOffset(null);
    const shouldOpen = g.vx > 0.35 ? true : g.vx < -0.35 ? false : cur > drawerW * 0.42;
    useStore.setState({ drawerOpen: shouldOpen });
  };

  return (
    <aside
      className={"landscape-drawer" + (dragOffset !== null ? " dragging" : "") + (open ? " open" : "")}
      style={{ width: drawerW, transform: `translateX(${Math.round(drawerW - visibleW)}px)` }}
      aria-label={TITLES[mode]}
    >
      <button
        type="button"
        className="drawer-tab glass"
        aria-label={open ? "Hide tools drawer" : `Open ${TITLES[mode]} drawer`}
        aria-expanded={open}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            useStore.setState({ drawerOpen: !open });
          }
        }}
      >
        <span className="drawer-grip" aria-hidden="true" />
      </button>
      <div className="drawer-surface">
        <ModeBar />
        <div className="sheet-body">
          {children}
        </div>
      </div>
    </aside>
  );
}

export function App() {
  const mode = useStore((s) => s.mode);
  const battleMode = useStore((s) => s.battleMode);
  const townHall = useStore((s) => s.scan?.town_hall);
  useEffect(() => { void loadModeSpells(battleMode); }, [battleMode]);
  useEffect(() => { if (townHall) void loadInventory(townHall); }, [townHall]);
  const { vw, vh, layout, mobile } = useViewport();
  const hasDiscordSidebar = false;
  const mobileActivity = false;
  const isLandscape = layout === "mobile-landscape";
  const isActivityPortrait = !isLandscape && mobileActivity;
  const activityMap = useRef<HTMLDivElement>(null);
  const [exporting, setExporting] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const toggleShortcuts = useCallback(() => setShortcuts((s) => !s), []);
  const openExport = () => setExporting(true);

  useEffect(() => {
    const stopDraftSync = startLocalDraftSync();
    preloadSpriteIndex();
    void loadCatalogs();
    if (!restoreLocalDraft()) void loadDemo();
    return stopDraftSync;
  }, []);

  const panelContent = mobile ? (
    <>
      {mode === "scan" && <MobileScanPanel />}
      {mode === "edit" && <MobileEditPanel />}
      {mode === "plan" && <MobilePlanPanel onExport={openExport} />}
    </>
  ) : (
    <>
      {mode === "scan" && <ScanPanel />}
      {mode === "edit" && <EditPanel />}
      {mode === "plan" && <PlanPanel onExport={openExport} />}
    </>
  );

  const layoutClass: Record<LayoutMode, string> = {
    desktop: "layout-desktop",
    "mobile-portrait": "layout-portrait",
    "mobile-landscape": "layout-landscape",
  };

  return (
    <div className={`app ${layoutClass[layout]}${mobileActivity ? " mobile-activity" : ""}${hasDiscordSidebar ? " mobile-activity-sidebar" : ""}${mode === "scan" ? " mode-scan" : ""}`}>
      <MapCanvas onToggleShortcuts={toggleShortcuts} activityViewport={isActivityPortrait ? activityMap : undefined} />
      {isLandscape ? (
        <>
          <MapHud key={mode} landscapeActions={{ onExport: openExport }} />
          <CompareBar />
          <SelectionBar />
          <ToolRail />
          <LandscapeDrawer vw={vw} mode={mode} hasRightSidebar={hasDiscordSidebar}>
            {panelContent}
          </LandscapeDrawer>
        </>
      ) : isActivityPortrait ? (
        <div className="activity-workspace">
          <div className="activity-map-area">
            <MapHud key={mode} landscapeActions={{ onExport: openExport }} />
            <div className="activity-map-viewport" ref={activityMap} />
            <div className="activity-context">
              <CompareBar />
              <SelectionBar />
              <ToolRail />
            </div>
          </div>
          <Sheet title={TITLES[mode]} mobile activity vh={vh}>
            {panelContent}
          </Sheet>
          <ModeBar />
        </div>
      ) : (
        <>
          <TopBar onExport={openExport} />
          <MapHud />
          <CompareBar />
          <SelectionBar />
          <ToolRail />
          <DesktopStatus onShortcuts={() => setShortcuts(true)} />
          <Sheet title={TITLES[mode]} mobile={mobile} activity={false} vh={vh}>
            {panelContent}
          </Sheet>
          <ModeBar />
        </>
      )}
      <Toast />
      <ExportDialog open={exporting} onClose={() => setExporting(false)} />
      {mobile && <LabelDialog />}
      <ShortcutsDialog open={shortcuts} onClose={() => setShortcuts(false)} />
    </div>
  );
}
