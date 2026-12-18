import { buildingArtwork } from "../map/kit";
import {
  BoxSelect, Check, ChevronDown, CircleX, Copy, Eraser, Expand, Grid3x3, Hand, Keyboard, Layers, Minus, MousePointer2, MoveUpRight, Pencil, Plus, Redo2, RotateCcw, RotateCw,
  ScanLine, Share2, Target, Trash2, Type, Undo2, Wand2, X, Zap, ZoomIn, ZoomOut,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SpellLevelOption } from "../api";
import { changeSelectedLevels } from "../actions";
import { ART, ART_ROOT, display, iconFor, slugify, townHallIcon } from "../assets";
import { deleteSelection, duplicateSelection, isGuardianHost, isHeroPost, rotateSelection, selectAllOfFamily, selectionLevelEdit, wallGroup, EMPTY_SEL, type DocBuilding } from "../edit";
import { isEquipmentSlug, PLAN_COLORS, resolveSpellLevel } from "../plan";
import { S, useStore, canEdit, type Mode } from "../store";
import { cam, currentImpact, priorStepImpact, requestRender } from "../map/view";
import { spellIconUrl } from "../map/render";
import { applyIdea } from "../panels/PlanPanel";
import { Art } from "./common";


export function TopBar({ onExport }: { onExport: () => void }) {
  const scan = useStore((s) => s.scan);
  const doc = useStore((s) => s.doc);
  const dirty = useStore((s) => s.past.length > 0);
  const th = doc?.buildings.find((b) => b.family === "town_hall")?.level || scan?.town_hall || 19;


  return (
    <header className="topbar">
      <div className="brand glass">
        <img className="crown" src={ART.scan} alt="" />
        {scan && (
          <div className="titles">
            <small className="brand-stats">
              <img src={townHallIcon(th)} alt="" />
              <span>TH{th} · {doc?.buildings.length ?? 0} pieces · {Object.keys(doc?.walls || {}).length} walls</span>
              {dirty ? <span title="Edited" style={{ color: "var(--gold)" }}>•</span> : null}
            </small>
          </div>
        )}
      </div>
      <div className="spacer" />
      <div className="top-actions glass">
        <button className="icon-btn" onClick={onExport} aria-label="Share or export"><Share2 size={18} /></button>
      </div>
    </header>
  );
}

function sourceLabel(scan: NonNullable<ReturnType<typeof S>["scan"]>) {
  if (scan.source?.kind === "screenshots" || scan.media?.duration_s === 0) return "Screenshots";
  return scan.source?.kind === "video" ? "Video" : "Photo";
}

export function MapHud({
  activityActions,
  landscapeActions,
}: {
  activityActions?: { onExport: () => void };
  landscapeActions?: { onExport: () => void };
}) {
  const canRotate = useStore(canEdit);
  const turn = useStore((s) => s.turn);
  const layers = useStore((s) => s.layers);
  const scan = useStore((s) => s.scan);
  const mobile = useStore((s) => s.mobile);
  const mode = useStore((s) => s.mode);
  const editable = useStore(canEdit);
  const canUndo = useStore((s) => s.past.length > 0);
  const planning = mode === "plan";
  const itemImpact = useStore((s) => s.newItemImpact);
  const deploySnap = useStore((s) => s.deploySnap);
  const deploymentMode = useStore((s) => s.mapView === "deployment");
  const [popup, setPopup] = useState<"layers" | "tools" | null>(null);
  const layersOpen = popup === "layers";
  const setLayersOpen = (open: boolean) => setPopup(open ? "layers" : null);
  const layersRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!popup) return;
    const onDown = (e: PointerEvent) => {
      if (layersRef.current && !layersRef.current.contains(e.target as Node)) setPopup(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPopup(null); };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [popup]);

  const toggle = (k: keyof typeof layers) => {
    const next = { ...layers, [k]: !layers[k] };
    if (k === "ground" && next.ground) next.air = false;
    if (k === "air" && next.air) next.ground = false;
    useStore.setState({ layers: next });
  };
  // Highlight the Layers button only for active map overlays, not default-on placement helpers.
  const anyLayer = Object.values(layers).some(Boolean) || deploymentMode;
  const rotate = (direction: 1 | -1) => S().rotateView(direction);
  const menuActions = activityActions || landscapeActions;

  const layersMenu = layersOpen && (
    <div className="layers-pop glass" role="menu" aria-label="Map layers">
      {activityActions && (
        <>
          <button className="layer-btn" role="menuitem" disabled={!canRotate} onClick={() => rotate(1)}>
            <RotateCw size={18} /><span>Rotate 90°</span>
          </button>
          <div className="layers-sep" role="separator" />
        </>
      )}
      {scan && (
        <>
          <div className="layers-section" role="group" aria-label="Deployment and placement">
            <button className="layer-btn" role="menuitemcheckbox" aria-checked={deploymentMode} aria-pressed={deploymentMode}
              onClick={() => useStore.setState({ mapView: deploymentMode ? "standard" : "deployment" })}>
              <ScanLine size={18} /><span>Deployment</span>
            </button>
            {planning && (
              <>
                <button className="layer-btn" role="menuitemcheckbox" aria-checked={deploySnap} aria-pressed={deploySnap}
                  title="Snap troops & deploy-edge equipment to valid deployment tile centers (hold Alt to place freely)"
                  onClick={() => useStore.setState({ deploySnap: !deploySnap })}>
                  <Grid3x3 size={18} /><span>Tile snap</span>
                </button>
                <button className="layer-btn" role="menuitemcheckbox" aria-checked={itemImpact} aria-pressed={itemImpact}
                  onClick={() => useStore.setState({ newItemImpact: !itemImpact })}>
                  <Target size={18} /><span>Item impact</span>
                </button>
              </>
            )}
          </div>
          <div className="layers-sep" role="separator" />
        </>
      )}
      <div className="layers-section" role="group" aria-label="Map overlays">
        <button className="layer-btn" role="menuitemcheckbox" aria-checked={layers.ground} aria-pressed={layers.ground} onClick={() => toggle("ground")}>
          <Art src={ART.cannon} size={22} /><span className="label">Ground DPS</span>
        </button>
        <button className="layer-btn" role="menuitemcheckbox" aria-checked={layers.air} aria-pressed={layers.air} onClick={() => toggle("air")}>
          <Art src={ART.airDefense} size={22} /><span className="label">Air DPS</span>
        </button>
        {scan?.source?.alignment && (
          <button className="layer-btn" role="menuitemcheckbox" aria-checked={layers.compare} aria-pressed={layers.compare} onClick={() => toggle("compare")}>
            <Art src={townHallIcon(scan.town_hall)} size={22} /><span className="label">Your {sourceLabel(scan).toLowerCase()}</span>
          </button>
        )}
      </div>
      {menuActions && (
        <>
          <div className="layers-sep" role="separator" />
          <button className="layer-btn" role="menuitem" onClick={() => { setPopup(null); menuActions.onExport(); }}>
            <Share2 size={18} /><span>Share or export</span>
          </button>
        </>
      )}
    </div>
  );

  // Clash-style mobile landscape HUD: single compact top-right strip that shifts left
  // when the right pull-out drawer opens, leaving the entire top-left quadrant clear
  // for Discord's floating voice tile.
  if (landscapeActions) {
    return (
      <div className="landscape-hud" ref={layersRef}>
        <div className="landscape-hud-bar glass" role="toolbar" aria-label="Map controls">
          <button className="icon-btn" disabled={!canRotate} onClick={() => rotate(1)} aria-label="Rotate 90°" title="Rotate 90°">
            <RotateCw size={16} />
            {turn !== 0 && <span className="mini-deg">{turn * 90}°</span>}
          </button>
          <button className="icon-btn" onClick={() => { setPopup(null); cam.fit(); requestRender(); }} aria-label="Fit base" title="Fit base">
            <Expand size={16} />
          </button>
          <button className="icon-btn" aria-label="Map layers" aria-expanded={layersOpen} aria-pressed={layersOpen || anyLayer} onClick={() => setLayersOpen(!layersOpen)}>
            <Layers size={16} />
          </button>
          <span className="hud-sep" aria-hidden="true" />
        </div>
        {layersMenu}
      </div>
    );
  }

  if (activityActions) {
    return (
      <div className="activity-dock" ref={layersRef}>
        <div className="activity-toolbar glass" role="group" aria-label="Map controls">
          <ActivityToolButton open={popup === "tools"} onClick={() => setPopup(popup === "tools" ? null : "tools")} />
          {mode === "edit" && editable && (
            <button className="activity-control activity-icon-only" aria-label="Undo" disabled={!canUndo} onClick={() => S().undo()}>
              <Undo2 size={17} />
            </button>
          )}
          <button className="activity-control" aria-label="Fit base" onClick={() => { setPopup(null); cam.fit(); requestRender(); }}>
            <Expand size={17} /><span>Fit</span>
          </button>
          <button className="activity-control" aria-expanded={layersOpen} aria-pressed={layersOpen || anyLayer} onClick={() => setLayersOpen(!layersOpen)}>
            <Layers size={17} /><span>Layers</span>
          </button>
        </div>
        {layersMenu}
        {popup === "tools" && <div className="activity-tool-pop glass"><ToolRail docked onPick={() => setPopup(null)} /></div>}
      </div>
    );
  }

  return (
    <>
      <div className="map-hud hud-right" ref={layersRef}>
        {mobile ? (
          <div className="camera compact glass">
            <button className="icon-btn" disabled={!canRotate} onClick={() => rotate(1)} aria-label="Rotate 90°" title="Rotate 90°">
              <RotateCw size={17} />
              {turn !== 0 && <span className="mini-deg">{turn * 90}°</span>}
            </button>
            <button className="icon-btn" onClick={() => { cam.fit(); requestRender(); }} aria-label="Fit base" title="Fit base"><Expand size={17} /></button>
            <button className="icon-btn" aria-label="Map layers" aria-expanded={layersOpen} aria-pressed={layersOpen || anyLayer} onClick={() => setLayersOpen(!layersOpen)}>
              <Layers size={17} />
            </button>
          </div>
        ) : (
          <>
            <div className="camera glass">
              <button className="icon-btn" disabled={!canRotate} onClick={() => rotate(-1)} aria-label="Rotate left" title="Rotate left ([)"><RotateCcw size={18} /></button>
              <span className="bearing">{String(turn * 90).padStart(3, "0")}°</span>
              <button className="icon-btn" disabled={!canRotate} onClick={() => rotate(1)} aria-label="Rotate right" title="Rotate right (])"><RotateCw size={18} /></button>
              <button className="icon-btn" onClick={() => { cam.zoomAt(1.25, cam.w / 2, cam.h / 2); requestRender(); }} aria-label="Zoom in" title="Zoom in (+)"><ZoomIn size={18} /></button>
              <button className="icon-btn" onClick={() => { cam.zoomAt(0.8, cam.w / 2, cam.h / 2); requestRender(); }} aria-label="Zoom out" title="Zoom out (-)"><ZoomOut size={18} /></button>
              <button className="icon-btn" onClick={() => { cam.fit(); requestRender(); }} aria-label="Fit base" title="Fit base (0)"><Expand size={18} /></button>
            </div>
            <div className="layers glass">
              <button className="icon-btn" aria-label="Map layers" aria-expanded={layersOpen} aria-pressed={layersOpen || anyLayer} onClick={() => setLayersOpen(!layersOpen)}><Layers size={18} /></button>
            </div>
          </>
        )}
        {layersMenu}
      </div>
    </>
  );
}

export function DesktopStatus({ onShortcuts }: { onShortcuts: () => void }) {
  const mobile = useStore((s) => s.mobile);
  if (mobile) return null;
  return (
    <div className="desktop-status glass">
      <button className="btn ghost small" style={{ minHeight: 28, padding: "0 9px" }} onClick={onShortcuts} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)"><Keyboard size={15} />?</button>
    </div>
  );
}

export function CompareBar() {
  const on = useStore((s) => s.layers.compare);
  const opacity = useStore((s) => s.compareOpacity);
  const scan = useStore((s) => s.scan);
  if (!on || !scan?.source?.alignment) return null;
  return (
    <div className="compare-bar glass">
      <span>Rebuilt</span>
      <input type="range" min={0} max={1} step={0.01} value={opacity} aria-label="Photo opacity" onChange={(e) => useStore.setState({ compareOpacity: Number(e.target.value) })} />
      <span>{sourceLabel(scan)}</span>
      <button className="icon-btn" aria-label="Close compare" onClick={() => useStore.setState({ layers: { ...S().layers, compare: false } })}><X size={16} /></button>
    </div>
  );
}

function LevelDropdown({
  label,
  levels,
  value,
  disabled,
  onChange,
}: {
  label: string;
  levels: SpellLevelOption[];
  value: number;
  disabled?: boolean;
  onChange: (level: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; minWidth: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const place = () => {
      const el = triggerRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const spaceBelow = window.innerHeight - r.bottom;
      const flipUp = spaceBelow < 220 && r.top > spaceBelow;
      const minWidth = Math.max(96, Math.round(r.width));
      const left = Math.max(8, Math.min(window.innerWidth - minWidth - 8, Math.round(r.left)));
      setPos(flipUp
        ? { left, bottom: Math.round(window.innerHeight - r.top + 6), minWidth }
        : { left, top: Math.round(r.bottom + 6), minWidth });
    };
    place();
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  // Show highest level first so common upper breakpoints sit immediately under the cursor.
  const ordered = [...levels].reverse();

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="sel-level-trigger"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <span>Lv {value}</span>
        <ChevronDown size={13} aria-hidden="true" className={open ? "rot" : undefined} />
      </button>
      {open && pos && createPortal(
        <div
          ref={menuRef}
          className="sel-level-menu glass"
          role="listbox"
          aria-label={label}
          style={{ left: pos.left, top: pos.top, bottom: pos.bottom, minWidth: pos.minWidth }}
        >
          {ordered.map((opt) => {
            const active = opt.level === value;
            return (
              <button
                key={opt.level}
                type="button"
                role="option"
                aria-selected={active}
                className={"sel-level-opt" + (active ? " active" : "")}
                onClick={() => { onChange(opt.level); setOpen(false); }}
              >
                <span>Lv {opt.level}</span>
                {active && <Check size={13} aria-hidden="true" />}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </>
  );
}

function defenderIconUrl(b: DocBuilding): string | null {
  if (!b.defender) return null;
  return b.defender.damage_kind === "guardian"
    ? `${ART_ROOT}/guardians/${slugify(b.defender.name)}/icon.webp`
    : iconFor(b.defender.name, "hero");
}

export function SelectionBar() {
  const inventory = useStore((s) => s.inventory);
  const spells = useStore((s) => s.spells);
  const mode = useStore((s) => s.mode);
  const sel = useStore((s) => s.sel);
  const doc = useStore((s) => s.doc);
  const planTool = useStore((s) => s.planTool);
  const placing = useStore((s) => s.placing);
  const destroyUnitId = useStore((s) => s.destroyUnitId);
  const activeStep = useStore((s) => s.activeStep);
  const planItems = useStore((s) => s.plan.items);
  useStore((s) => s.plan.steps);
  useStore((s) => s.battleMode);
  const selectedItem = useStore((s) => s.selectedItem);
  const item = selectedItem ? planItems[selectedItem] : null;
  const activeIdea = useStore((s) => s.activeIdea);
  const ideas = useStore((s) => s.ideas);
  const st = S();

  if (mode === "plan" && planTool === "destroy" && !placing) {
    const linkedUnit = destroyUnitId ? planItems[destroyUnitId] : null;
    const isLinkedUnit = linkedUnit && linkedUnit.kind === "unit" && linkedUnit.step === activeStep;
    const stepDestroys = Object.values(planItems).filter(
      (it) => it.kind === "destroy" && it.step === activeStep && (!isLinkedUnit || it.byUnitId === linkedUnit.id),
    );
    const guardianHost = doc?.buildings.find((b) => isGuardianHost(b) && b.defender);
    const priorGuardianDead = Boolean(guardianHost && priorStepImpact(st)?.defenderDead.has(guardianHost.uid));
    const guardianDeadInStep = Boolean(guardianHost && Object.values(planItems).some(
      (it) => it.kind === "destroy" && it.step === activeStep && it.uid === guardianHost.uid && it.target === "defender",
    ));
    return (
      <div className="selection-bar glass" role="toolbar" aria-label="Mark destroyed buildings">
        <span className="count">
          {isLinkedUnit ? <Art src={linkedUnit.art} size={22} /> : <CircleX size={18} style={{ color: "#ff7a70" }} />}
          {isLinkedUnit
            ? `${linkedUnit.name} clears · ${stepDestroys.length} marked`
            : `Mark destroyed${stepDestroys.length ? ` · ${stepDestroys.length}` : ""}`}
        </span>
        <span className="muted small hide-xs">Tap or drag buildings</span>
        {guardianHost?.defender && (
          <button
            className="chip"
            type="button"
            aria-pressed={guardianDeadInStep}
            disabled={priorGuardianDead}
            title={priorGuardianDead
              ? `${guardianHost.defender.name} was defeated in an earlier step`
              : `Mark ${guardianHost.defender.name} defeated separately from the ${guardianHost.family === "guardian_shrine" ? "shrine" : "Town Hall"}`}
            onClick={() => st.toggleDestroyBuilding(guardianHost.uid, isLinkedUnit ? linkedUnit.id : null, "defender")}
          >
            <Art src={defenderIconUrl(guardianHost)} size={16} />
            {guardianHost.defender.name} dead
          </button>
        )}
        {isLinkedUnit && (
          <button className="btn small ghost" type="button" onClick={() => useStore.setState({ destroyUnitId: null })}>
            Unlink
          </button>
        )}
        <button className="btn small" type="button" onClick={() => useStore.setState({
          planTool: "move",
          destroyUnitId: null,
          ...(isLinkedUnit ? { selectedItem: linkedUnit.id } : {}),
        })}>
          Done
        </button>
      </div>
    );
  }

  if (mode === "plan" && !selectedItem && activeIdea !== null && ideas?.[activeIdea]) {
    const idea = ideas[activeIdea];
    return (
      <div className="selection-bar glass" role="toolbar" aria-label="Approach preview">
        <span className="count">{idea.name}{idea.side ? ` · ${idea.side}` : ""}</span>
        <button className="btn small gold" onClick={() => applyIdea(idea)}><Wand2 size={14} />Add step</button>
        <button className="icon-btn" aria-label="Hide preview" onClick={() => useStore.setState({ activeIdea: null })}><X size={18} /></button>
      </div>
    );
  }

  if (mode === "plan" && selectedItem && item) {
    const countableSpell = item.kind === "spell" && !isEquipmentSlug(item.slug);
    const spellInfo = item.kind === "spell" ? spells.find((s) => s.slug === item.slug) : undefined;
    const spellLevels = spellInfo?.levels && spellInfo.levels.length > 1 ? spellInfo.levels : null;
    const activeLevelOpt = item.kind === "spell" && spellInfo && spellLevels ? resolveSpellLevel(spellInfo, item.level) : null;
    const activeLevelIdx = spellLevels && activeLevelOpt ? spellLevels.findIndex((l) => l.level === activeLevelOpt.level) : -1;
    const setSpellLevel = (nextLevel: number) => {
      if (item.kind !== "spell") return;
      st.setPlanItem({ ...item, level: nextLevel });
    };
    const linkedUnit = item.kind === "destroy" && item.byUnitId ? planItems[item.byUnitId] : null;
    const targetBuilding = item.kind === "destroy" ? doc?.buildings.find((b) => b.uid === item.uid) : null;
    const isDefenderDestroy = item.kind === "destroy" && item.target === "defender";
    const guardianTarget = targetBuilding && isGuardianHost(targetBuilding) && targetBuilding.defender ? targetBuilding : null;
    const guardianPrior = guardianTarget ? priorStepImpact(st) : null;
    const otherTarget: "building" | "defender" = isDefenderDestroy ? "building" : "defender";
    const otherManual = Boolean(guardianTarget && Object.values(planItems).some(
      (it) => it.kind === "destroy" && it.step === activeStep && it.uid === guardianTarget.uid && (it.target || "building") === otherTarget,
    ));
    const otherPriorDone = Boolean(guardianTarget && (otherTarget === "defender"
      ? guardianPrior?.defenderDead.has(guardianTarget.uid)
      : guardianPrior?.destroyed.has(guardianTarget.uid)));
    const clearedByUnit = item.kind === "unit"
      ? Object.values(planItems).filter((it) => it.kind === "destroy" && it.step === item.step && it.byUnitId === item.id).length
      : 0;
    return (
      <div className="selection-bar glass" role="toolbar" aria-label="Selected plan item">
        <span className="count">
          {item.kind === "spell" && <Art src={spellIconUrl(item.slug)} size={22} />}
          {item.kind === "unit" && <Art src={item.art} size={22} />}
          {item.kind === "destroy" && (isDefenderDestroy && targetBuilding?.defender
            ? <Art src={defenderIconUrl(targetBuilding)} size={22} />
            : targetBuilding
              ? <Art src={buildingArtwork(targetBuilding.family, targetBuilding.level, targetBuilding.attributes.mode?.value)} size={22} />
              : <CircleX size={18} style={{ color: "#ff7a70" }} />)}
          {item.kind === "unit"
            ? `${item.name} ×${item.count}`
            : item.kind === "spell"
              ? `${item.name}${countableSpell ? ` ×${item.count || 1}` : ""}`
              : item.kind === "destroy"
                ? (isDefenderDestroy && targetBuilding?.defender
                  ? `${targetBuilding.defender.name} dead`
                  : `${targetBuilding ? display(targetBuilding.family) : "Building"} destroyed`)
                : item.kind === "text" ? item.text : item.kind === "arrow" ? "Arrow" : "Drawing"}
        </span>
        {guardianTarget?.defender && canEdit(st) && (
          <button
            className="chip"
            type="button"
            aria-pressed={otherManual}
            disabled={otherPriorDone}
            onClick={() => st.toggleDestroyBuilding(guardianTarget.uid, item.kind === "destroy" ? item.byUnitId : null, otherTarget)}
          >
            {otherTarget === "defender"
              ? `${guardianTarget.defender.name} dead`
              : `${guardianTarget.family === "guardian_shrine" ? "Shrine" : "Town Hall"} destroyed`}
          </button>
        )}
        {(item.kind === "unit" || countableSpell) && <>
          <button className="icon-btn" aria-label="Decrease count" onClick={() => st.setPlanItem({ ...item, count: Math.max(1, (item.count || 1) - 1) })}><Minus size={16} /></button>
          <button className="icon-btn" aria-label="Increase count" onClick={() => st.setPlanItem({ ...item, count: Math.min(99, (item.count || 1) + 1) })}><Plus size={16} /></button>
        </>}
        {item.kind === "spell" && spellInfo && spellLevels && activeLevelOpt && (
          <>
            {!countableSpell && (
              <button className="icon-btn" aria-label="Lower level" title="Lower level"
                disabled={!canEdit(st) || activeLevelIdx <= 0}
                onClick={() => setSpellLevel(spellLevels[Math.max(0, activeLevelIdx - 1)].level)}>
                <Minus size={16} />
              </button>
            )}
            <LevelDropdown
              label={`${item.name} level`}
              levels={spellLevels}
              value={activeLevelOpt.level}
              disabled={!canEdit(st)}
              onChange={setSpellLevel}
            />
            {!countableSpell && (
              <button className="icon-btn" aria-label="Raise level" title="Raise level"
                disabled={!canEdit(st) || activeLevelIdx >= spellLevels.length - 1}
                onClick={() => setSpellLevel(spellLevels[Math.min(spellLevels.length - 1, activeLevelIdx + 1)].level)}>
                <Plus size={16} />
              </button>
            )}
          </>
        )}
        {item.kind === "unit" && (
          <button className="chip" type="button" aria-label="Mark buildings cleared by this unit"
            disabled={!canEdit(st)} onClick={() => useStore.setState({ planTool: "destroy", destroyUnitId: item.id, selectedItem: null, placing: null })}>
            <CircleX size={15} />Clears{clearedByUnit ? ` (${clearedByUnit})` : ""}
          </button>
        )}
        {item.kind === "destroy" && linkedUnit && linkedUnit.kind === "unit" && (
          <button className="chip" type="button" onClick={() => useStore.setState({ selectedItem: linkedUnit.id })}>
            <Art src={linkedUnit.art} size={16} />{linkedUnit.name}
          </button>
        )}
        {(item.kind === "spell" || item.kind === "unit") && (
          <button className="chip" type="button" aria-label="Show item impact" aria-pressed={item.showImpact !== false}
            disabled={!canEdit(st)} onClick={() => st.setPlanItem({ ...item, showImpact: item.showImpact === false })}>
            <Target size={16} />Impact
          </button>
        )}
        {(item.kind === "arrow" || item.kind === "path" || item.kind === "text") && (
          PLAN_COLORS.slice(0, 4).map((c) => (
            <button key={c} className="icon-btn" style={{ width: 32, height: 32 }} aria-label={`Color ${c}`} onClick={() => st.setPlanItem({ ...item, color: c })}>
              <span style={{ width: 16, height: 16, borderRadius: 999, background: c, boxShadow: item.color === c ? "0 0 0 2px #0b0b0c, 0 0 0 4px " + c : "none" }} />
            </button>
          ))
        )}
        <button className="icon-btn" aria-label={item.kind === "destroy" ? (isDefenderDestroy ? "Restore defender" : "Restore building") : "Delete item"} title={item.kind === "destroy" ? (isDefenderDestroy ? "Restore defender" : "Restore building") : "Delete item"} style={{ color: "#ff9b90" }} onClick={() => st.removePlanItem(item.id)}><Trash2 size={18} /></button>
        <button className="icon-btn" aria-label="Done" onClick={() => useStore.setState({ selectedItem: null })}><X size={18} /></button>
      </div>
    );
  }

  // In Plan mode, selecting a Guardian host or Hero Flag shows its engage range and lets you
  // toggle Shrine/Town Hall destruction separately from the Guardian or Hero being defeated.
  if (mode === "plan" && !selectedItem && !placing && planTool === "move" && doc && sel.b.length === 1 && !sel.w.length && canEdit(st)) {
    const picked = doc.buildings.find((b) => b.uid === sel.b[0]);
    if (picked?.defender && (isGuardianHost(picked) || isHeroPost(picked))) {
      const guardianHost = isGuardianHost(picked);
      const impact = currentImpact(st);
      const prior = priorStepImpact(st);
      const buildingPrior = Boolean(prior?.destroyed.has(picked.uid));
      const buildingManual = Object.values(planItems).some(
        (it) => it.kind === "destroy" && it.step === activeStep && it.uid === picked.uid && (it.target || "building") === "building",
      );
      const buildingSpellDestroyed = !buildingPrior && !buildingManual && Boolean(impact?.destroyed.has(picked.uid));
      const defenderPrior = Boolean(prior?.defenderDead.has(picked.uid));
      const defenderManual = Object.values(planItems).some(
        (it) => it.kind === "destroy" && it.step === activeStep && it.uid === picked.uid && it.target === "defender",
      );
      const defenderSpellDead = !defenderPrior && !defenderManual && Boolean(impact?.defenderDead.has(picked.uid));
      return (
        <div className="selection-bar glass" role="toolbar" aria-label={`${picked.defender.name} status`}>
          <span className="count">
            <Art src={defenderIconUrl(picked)} size={22} />
            {guardianHost ? `${picked.family === "guardian_shrine" ? "Shrine" : "Town Hall"} · ${picked.defender.name}` : picked.defender.name}
          </span>
          {guardianHost && (
            <button
              className="chip"
              type="button"
              aria-pressed={buildingManual || buildingSpellDestroyed}
              disabled={buildingPrior || buildingSpellDestroyed}
              onClick={() => st.toggleDestroyBuilding(picked.uid, null, "building")}
            >
              <CircleX size={15} />
              {picked.family === "guardian_shrine" ? "Shrine" : "TH"} {buildingPrior || buildingSpellDestroyed ? "down" : "destroyed"}
            </button>
          )}
          <button
            className="chip"
            type="button"
            aria-pressed={defenderManual || defenderSpellDead}
            disabled={defenderPrior || defenderSpellDead}
            onClick={() => st.toggleDestroyBuilding(picked.uid, null, "defender")}
          >
            <CircleX size={15} />
            {picked.defender.name} {defenderPrior || defenderSpellDead ? "down" : "dead"}
          </button>
          <button className="icon-btn" aria-label="Clear selection" onClick={() => st.select(EMPTY_SEL)}><X size={18} /></button>
        </div>
      );
    }
  }

  if (mode !== "edit" || !doc || (!sel.b.length && !sel.w.length)) return null;
  const chosen = doc.buildings.filter((b) => sel.b.includes(b.uid));
  const families = [...new Set(chosen.map((b) => b.family))];
  const one = families.length === 1 && !sel.w.length ? families[0] : null;
  const total = doc.buildings.filter((b) => b.family === one).length;
  const levels = selectionLevelEdit(doc, sel, inventory);
  const lower = levels.canChange("lower"), raise = levels.canChange("raise");
  return (
    <div className="selection-bar glass" role="toolbar" aria-label="Selection actions">
      <span className="count">
        {one ? <Art src={buildingArtwork(one, chosen[0].level, chosen[0].attributes.mode?.value)} size={24} /> : sel.w.length && !sel.b.length ? <Art src={ART.wall} size={24} /> : null}
        {sel.b.length + sel.w.length === 1 ? (one ? display(one) : "1 wall") : `${sel.b.length + sel.w.length} selected`}
      </span>
      {(lower || raise) && <>
        <button className="icon-btn" title="Lower selected levels" aria-label="Lower selected levels" disabled={!lower} onClick={() => changeSelectedLevels("lower")}><Minus size={16} /></button>
        <span className="pill">{levels.current === undefined ? "Mixed" : `Lv ${levels.current}`}</span>
        <button className="icon-btn" title="Raise selected levels" aria-label="Raise selected levels" disabled={!raise} onClick={() => changeSelectedLevels("raise")}><Plus size={16} /></button>
      </>}
      {one && total > chosen.length && <button className="btn small" onClick={() => st.select(selectAllOfFamily(doc, one))}>All {total}</button>}
      {sel.w.length > 0 && <button className="btn small" onClick={() => { const g = wallGroup(doc, sel.w[0]); st.select({ b: sel.b, w: [...new Set([...sel.w, ...g])] }); }}>Whole wall</button>}
      <button className="icon-btn" aria-label="Rotate selection" title="Rotate (R)" onClick={() => { const r = rotateSelection(doc, sel); if (r) st.commit(r.doc, r.sel); else st.flash("No room to rotate here", "error"); }}><RotateCw size={18} /></button>
      <button className="icon-btn" aria-label="Duplicate" title="Duplicate (D)" disabled={!sel.b.length} onClick={() => { const r = duplicateSelection(doc, sel); if (r) st.commit(r.doc, r.sel); else st.flash("No free space nearby", "error"); }}><Copy size={18} /></button>
      <button className="icon-btn" aria-label="Delete" title="Delete" style={{ color: "#ff9b90" }} onClick={() => st.commit(deleteSelection(doc, sel), EMPTY_SEL)}><Trash2 size={18} /></button>
      <button className="icon-btn" aria-label="Clear selection" onClick={() => st.select(EMPTY_SEL)}><X size={18} /></button>
    </div>
  );
}

function ActivityToolButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  const mode = useStore((s) => s.mode);
  const editable = useStore(canEdit);
  const editTool = useStore((s) => s.editTool);
  const planTool = useStore((s) => s.planTool);
  const placing = useStore((s) => s.placing);
  const addSpec = useStore((s) => s.addSpec);
  const playing = useStore((s) => !!s.playback && s.playback.pausedAt === undefined);
  if (mode === "scan" || !editable) return null;

  const editIcons = { select: MousePointer2, marquee: BoxSelect, wall: Pencil, erase: Eraser, add: Plus };
  const planIcons = { move: Hand, arrow: MoveUpRight, draw: Pencil, spell: Zap, unit: Target, text: Type, destroy: CircleX, erase: Eraser };
  const Icon = mode === "edit" ? editIcons[editTool] : planIcons[planTool];
  const label = mode === "edit"
    ? (editTool === "marquee" ? "Box select" : editTool === "add" ? "Place" : editTool === "wall" ? "Walls" : display(editTool))
    : (placing ? "Place" : planTool === "text" ? "Label" : planTool === "destroy" ? "Destroyed" : display(planTool));
  const art = mode === "edit"
    ? (editTool === "wall" ? ART.wall : editTool === "add" && addSpec ? buildingArtwork(addSpec.family, addSpec.level) : null)
    : (placing?.kind === "spell" ? spellIconUrl(placing.slug) : placing?.art);
  return (
    <button className="activity-control activity-current-tool" aria-label={`Tools, current tool: ${label}`} aria-expanded={open} disabled={playing} onClick={onClick}>
      {art ? <Art src={art} size={20} /> : <Icon size={17} />}<span>{label}</span>
    </button>
  );
}

export function ToolRail({ docked = false, onPick }: { docked?: boolean; onPick?: () => void } = {}) {
  const editable = useStore(canEdit);
  const mode = useStore((s) => s.mode);
  const editTool = useStore((s) => s.editTool);
  const planTool = useStore((s) => s.planTool);
  const placing = useStore((s) => s.placing);
  const addSpec = useStore((s) => s.addSpec);
  const color = useStore((s) => s.planColor);
  const canUndo = useStore((s) => s.past.length > 0);
  const canRedo = useStore((s) => s.future.length > 0);
  const canUndoPlan = useStore((s) => s.planPast.length > 0);
  const canRedoPlan = useStore((s) => s.planFuture.length > 0);
  const playing = useStore((s) => !!s.playback && s.playback.pausedAt === undefined);
  const mobile = useStore((s) => s.mobile);
  const layout = useStore((s) => s.layout);
  const sheet = useStore((s) => s.sheet);
  const [colorsOpen, setColorsOpen] = useState(false);
  const railRef = useRef<HTMLDivElement>(null);
  const hiddenMobile = layout === "mobile-portrait" && sheet === "full";
  const railClass = docked ? "toolrail docked-tools" : "toolrail glass" + (hiddenMobile ? " rail-hidden" : "");

  useEffect(() => {
    if (!colorsOpen) return;
    const onDown = (e: PointerEvent) => {
      if (railRef.current && !railRef.current.contains(e.target as Node)) setColorsOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [colorsOpen]);

  if (mode === "edit" && editable) {
    const tool = (id: typeof editTool, label: string, node: React.ReactNode) => (
      <button className="tool" aria-pressed={editTool === id} aria-label={label} title={label} onClick={() => {
        useStore.setState({ editTool: id, sel: id === "select" || id === "marquee" ? S().sel : EMPTY_SEL });
        onPick?.();
      }}>{node}</button>
    );
    return (
      <div className={railClass} role="toolbar" aria-label="Edit tools">
        {tool("select", "Select and move (V)", <MousePointer2 size={20} />)}
        {tool("marquee", "Box select (M)", <BoxSelect size={20} />)}
        {tool("wall", "Draw walls (W)", <img src={ART.wall} alt="" />)}
        {tool("erase", "Erase (E)", <Eraser size={20} />)}
        {addSpec && (
          <button
            className="tool tool-placing"
            aria-pressed={editTool === "add"}
            aria-label={editTool === "add" ? `Placing ${addSpec.name}. Tap to stop.` : `Place ${addSpec.name}`}
            title={editTool === "add" ? `Placing ${addSpec.name}. Tap to stop.` : `Place ${addSpec.name}`}
            onClick={() => {
              if (editTool === "add") {
                useStore.setState({ editTool: "select" });
              } else {
                useStore.setState({ editTool: "add", sel: EMPTY_SEL });
              }
              onPick?.();
            }}
          >
            <img src={buildingArtwork(addSpec.family, addSpec.level)} alt="" />
            {editTool === "add" && <span className="badge">✕</span>}
          </button>
        )}
        <span className="sep" />
        <button className="tool" aria-label="Undo" title="Undo (Cmd+Z)" disabled={!canUndo} onClick={() => S().undo()}><Undo2 size={20} /></button>
        <button className="tool" aria-label="Redo" title="Redo (Cmd+Shift+Z)" disabled={!canRedo} onClick={() => S().redo()}><Redo2 size={20} /></button>
      </div>
    );
  }
  if (mode === "plan") {
    const tool = (id: typeof planTool, label: string, node: React.ReactNode, extraClass = "") => (
      <button className={"tool" + (extraClass ? " " + extraClass : "")} aria-pressed={!placing && planTool === id} aria-label={label} title={label} onClick={() => {
        useStore.setState({ planTool: id, placing: null, selectedItem: null, destroyUnitId: null });
        setColorsOpen(false);
        onPick?.();
      }}>{node}</button>
    );
    return (
      <div ref={railRef} className={railClass} role="toolbar" aria-label="Plan tools" style={playing ? { opacity: 0.4, pointerEvents: "none" } : undefined}>
        {tool("move", "Pan and move items (V)", <Hand size={20} />)}
        {editable && tool("arrow", "Draw an arrow (A)", <MoveUpRight size={20} />)}
        {editable && tool("draw", "Freehand (P)", <Pencil size={20} />)}
        {editable && tool("text", "Label (T)", <Type size={20} />)}
        {editable && tool("destroy", "Mark buildings destroyed (X)", <CircleX size={20} />, "tool-destroy")}
        {editable && tool("erase", "Erase items (E)", <Eraser size={20} />)}
        {placing && (
          <button className="tool tool-placing" aria-pressed aria-label={`Placing ${placing.name}. Tap to stop.`} onClick={() => { useStore.setState({ placing: null }); onPick?.(); }}>
            <img src={placing.kind === "spell" ? spellIconUrl(placing.slug) : placing.art} alt="" />
            <span className="badge">✕</span>
          </button>
        )}
        {editable && (
          mobile && !docked ? (
            <>
              <span className="sep" />
              <div className="color-pop-anchor">
                <button
                  type="button"
                  className="tool"
                  aria-label="Annotation color"
                  aria-expanded={colorsOpen}
                  onClick={() => setColorsOpen((v) => !v)}
                >
                  <span style={{ width: 18, height: 18, borderRadius: 999, background: color, boxShadow: "0 0 0 2px rgba(255,255,255,.22)" }} />
                </button>
                {colorsOpen && (
                  <div className="color-popover glass" role="group" aria-label="Choose annotation color">
                    {PLAN_COLORS.slice(0, 4).map((c) => (
                      <button key={c} type="button" className="tool" aria-label={`Color ${c}`} aria-pressed={color === c} onClick={() => { useStore.setState({ planColor: c }); setColorsOpen(false); }}>
                        <span style={{ width: 18, height: 18, borderRadius: 999, background: c, boxShadow: color === c ? "0 0 0 2px #0b0b0c, 0 0 0 4px " + c : "none" }} />
                      </button>
                    ))}
                    <label className="tool color-picker" title="Custom annotation color">
                      <input type="color" aria-label="Custom annotation color" value={color} onChange={(e) => useStore.setState({ planColor: e.target.value })} />
                    </label>
                  </div>
                )}
              </div>
              <button type="button" className="tool" aria-label="Undo" title="Undo" disabled={!canUndoPlan} onClick={() => S().undoPlan()}>
                <Undo2 size={19} />
              </button>
            </>
          ) : (
            <>
              <span className="sep" />
              {PLAN_COLORS.slice(0, 4).map((c) => (
                <button key={c} className="tool" aria-label={`Color ${c}`} aria-pressed={color === c} onClick={() => useStore.setState({ planColor: c })}>
                  <span style={{ width: mobile ? 18 : 20, height: mobile ? 18 : 20, borderRadius: 999, background: c, boxShadow: color === c ? "0 0 0 3px #0b0b0c, 0 0 0 5px " + c : "none" }} />
                </button>
              ))}
              <label className="tool color-picker" title="Custom annotation color">
                <input type="color" aria-label="Custom annotation color" value={color} onChange={(e) => useStore.setState({ planColor: e.target.value })} />
              </label>
              <span className="sep" />
              <button className="tool" aria-label="Undo" title="Undo (Cmd+Z)" disabled={!canUndoPlan} onClick={() => S().undoPlan()}><Undo2 size={20} /></button>
              <button className="tool" aria-label="Redo" title="Redo (Cmd+Shift+Z)" disabled={!canRedoPlan} onClick={() => S().redoPlan()}><Redo2 size={20} /></button>
            </>
          )
        )}
      </div>
    );
  }
  return null;
}

const MODES: { id: Mode; label: string; art: string }[] = [
  { id: "scan", label: "Scan", art: ART.scan },
  { id: "edit", label: "Edit", art: ART.edit },
  { id: "plan", label: "Plan", art: ART.plan },
];
export function ModeBar() {
  const mode = useStore((s) => s.mode);
  return (
    <nav className="modebar" role="tablist" aria-label="Studio modes">
      {MODES.map((m) => (
        <button key={m.id} className="mode-tab" role="tab" aria-selected={mode === m.id} onClick={() => S().setMode(m.id)}>
          <span className="mode-icon">
            <img src={m.art} alt="" />
          </span>
          {m.label}
        </button>
      ))}
    </nav>
  );
}
