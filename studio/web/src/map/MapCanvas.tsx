import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { refreshEditedStats } from "../actions";
import type { Vec } from "../api";
import {
  type Doc, type DocBuilding, checkDrop, checkMove, eraseAt, isGuardianHost, isHeroPost, itemAt, lineCells, moveSelection, paintWalls, wallRun, selectAllOfFamily, addBuilding,
  deleteSelection, duplicateSelection, rotateSelection, EMPTY_SEL, wkey,
} from "../edit";
import { isDestroyableBuilding, isDirectionalEquipment, isEquipmentSlug, itemsUpTo, usesDeployTileSnap, type PlanItem } from "../plan";
import { S, useStore, canEdit } from "../store";
import { isDeployableTile, snapToTileCenter } from "./deployment";
import { attachCanvas, cam, hitBuilding, hitPlanItem, hoverHook, labelPositionHook, playbackDuration, priorStepImpact, requestRender, transient } from "./view";


const uid = () => Math.random().toString(36).slice(2, 10);
type Pt = { x: number; y: number };
type Gesture =
  | { kind: "pending"; x: number; y: number; t: number; pointer: number; touch: boolean; alt: boolean }
  | { kind: "pan"; x: number; y: number }
  | { kind: "pinch"; dist: number; mid: Pt }
  | { kind: "move"; g0: Vec; duplicate: boolean }
  | { kind: "marquee"; x0: number; y0: number }
  | { kind: "paint"; last: Vec; base: Doc; cells: Map<string, Vec>; level: number | null }
  | { kind: "stroke"; pts: Vec[]; arrow: boolean }
  | { kind: "aim"; start: Vec; tile: { cell: Vec; blocked: boolean } | null; blocked: boolean }
  | { kind: "place" }
  | { kind: "placeBuilding" }
  | { kind: "erasePlan"; ids: Set<string> }
  | { kind: "destroySweep"; uids: Set<string> }
  | { kind: "dragItem"; item: PlanItem; g0: Vec };

function simplify(pts: Vec[], eps: number): Vec[] {
  if (pts.length < 3) return pts;
  const [a, b] = [pts[0], pts[pts.length - 1]];
  let idx = 0, max = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i];
    const d = Math.abs((b[1] - a[1]) * p[0] - (b[0] - a[0]) * p[1] + b[0] * a[1] - b[1] * a[0]) / (Math.hypot(b[1] - a[1], b[0] - a[0]) || 1);
    if (d > max) { max = d; idx = i; }
  }
  if (max <= eps) return [a, b];
  return [...simplify(pts.slice(0, idx + 1), eps).slice(0, -1), ...simplify(pts.slice(idx), eps)];
}

export function MapCanvas({ onToggleShortcuts, activityViewport }: {
  onToggleShortcuts?: () => void;
  activityViewport?: React.RefObject<HTMLDivElement | null>;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const cursorsRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [spaceDown, setSpaceDown] = useState(false);

  const activityViewportRef = useRef(activityViewport);
  activityViewportRef.current = activityViewport;

  useEffect(() => {
    const stage = stageRef.current;
    const viewport = activityViewport?.current;
    if (!stage || !viewport) return;
    let firstActivityFit = true;
    const syncViewport = () => {
      if (!viewport.isConnected) return;
      const r = stage.getBoundingClientRect();
      const map = viewport.getBoundingClientRect();
      cam.inset = { t: map.top - r.top, r: r.right - map.right, b: r.bottom - map.bottom, l: map.left - r.left };
      // Sheet movement changes the visible center. Keep the current zoom and the
      // grid point at that center once the Activity has established its first fit.
      if (firstActivityFit) cam.fit(); else cam.sync();
      firstActivityFit = false;
      requestRender();
    };
    const ro = new ResizeObserver(syncViewport);
    ro.observe(stage);
    ro.observe(viewport);
    syncViewport();
    return () => ro.disconnect();
  }, [activityViewport]);

  useEffect(() => {
    const el = ref.current!, stage = stageRef.current!;
    const cursors = cursorsRef.current!;
    attachCanvas(el, cursors);
    const resize = () => {
      const r = stage.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      const firstFit = cam.w <= 1;
      const resized = cam.w !== r.width || cam.h !== r.height || cam.dpr !== dpr;
      cam.w = r.width; cam.h = r.height; cam.dpr = dpr;
      if (resized) {
        el.width = cursors.width = Math.round(r.width * dpr);
        el.height = cursors.height = Math.round(r.height * dpr);
      }
      const viewport = activityViewportRef.current?.current;
      if (viewport?.isConnected) {
        const map = viewport.getBoundingClientRect();
        cam.inset = { t: map.top - r.top, r: r.right - map.right, b: r.bottom - map.bottom, l: map.left - r.left };
      }
      if (firstFit) cam.fit(); else cam.sync();
      requestRender();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(stage);
    resize();
    const unsub = useStore.subscribe((next, prev) => {
      if (next.turn !== prev.turn && g && g.kind !== "pan" && g.kind !== "pinch") {
        // A shared turn changes the grid under an in-progress gesture.
        cancelSingle();
        g = null;
      }
      if (next.placing !== prev.placing || next.mode !== prev.mode) {
        transient.placement = null;
        transient.deployTile = null;
      }
      if (next.mode !== prev.mode || next.editTool !== prev.editTool) {
        transient.buildingPointer = null;
        transient.brush = null;
      }
      if (Object.keys(next).some((key) => key !== "room" && next[key as keyof typeof next] !== prev[key as keyof typeof prev])) {
        requestRender();
      }
    });

    const pointers = new Map<number, Pt>();
    let g: Gesture | null = null;
    let lastTap = { t: 0, x: 0, y: 0 };
    let longPress = 0;
    let spaceHeld = false;
    let spaceUsedForPan = false;
    const local = (e: PointerEvent): Pt => { const r = el.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    const grid = (p: Pt) => cam.toGrid(p.x, p.y);
    const cell = (p: Pt): Vec => { const [x, y] = grid(p); return [Math.floor(x), Math.floor(y)]; };

    const cancelSingle = () => {
      transient.ghost = null; transient.marquee = null; transient.draftDoc = null; transient.draftItem = null; transient.dragItem = null;
      transient.placement = null;
      transient.deployTile = null;
      transient.buildingPointer = null;
      transient.erasedItems = null;
      transient.draftDestroyUids = null;
      clearTimeout(longPress);
    };

    const resolvePlanDrop = (pt: Vec, item: { kind: string; slug?: string }, altKey = false) => {
      const st = S();
      if (st.deploySnap && !altKey && usesDeployTileSnap(item)) {
        const at = snapToTileCenter(pt);
        const tx = Math.floor(pt[0]), ty = Math.floor(pt[1]);
        const blocked = st.doc ? !isDeployableTile(st.doc, tx, ty) : false;
        return { at, tile: { cell: [tx, ty] as Vec, blocked }, blocked };
      }
      return { at: pt, tile: null, blocked: false };
    };

    const onTap = (p: Pt, e: PointerEvent) => {
      const st = S();
      if (!st.doc) return;
      const now = performance.now();
      const additive = e.shiftKey || e.metaKey || e.ctrlKey;
      const dbl = !additive && now - lastTap.t < 320 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 26;
      lastTap = { t: additive ? 0 : now, x: p.x, y: p.y };
      const [gx, gy] = grid(p);
      if (st.mode === "edit" && canEdit(st)) {
        const tool = st.editTool;
        if (tool === "wall") { st.commit(paintWalls(st.doc, [cell(p)], st.wallLevel)); return; }
        if (tool === "erase") { st.commit(eraseAt(st.doc, [cell(p)], true)); return; }
        if (tool === "add" && st.addSpec) {
          transient.buildingPointer = null;
          const r = addBuilding(st.doc, st.addSpec.family, st.addSpec.level, st.addSpec.fp, [gx, gy]);
          if (r) {
            st.commit(r.doc, { b: [r.uid], w: [] });
            // Hydrate catalog stats (HP, DPS, attack range) immediately so clicking or selecting the new building shows its range.
            refreshEditedStats(true);
            // Switch straight to grab/select mode after placing so the user can immediately reposition it.
            useStore.setState({ editTool: "select", addSpec: null });
          } else st.flash("That spot is blocked", "error");
          return;
        }
        const hitB = hitBuilding(st.doc, p.x, p.y);
        const hit = hitB ? { kind: "b" as const, b: hitB } : itemAt(st.doc, gx, gy);
        if (!hit) { if (!additive) st.select(EMPTY_SEL); return; }
        if (hit.kind === "b") {
          if (dbl) { st.select(selectAllOfFamily(st.doc, hit.b.family)); st.flash(`Selected every ${label(hit.b)}`); return; }
          st.selectBuilding(hit.b.uid, additive);
        } else {
          if (dbl) { const run = wallRun(st.doc, hit.key); st.select({ b: additive ? st.sel.b : [], w: run }); st.flash(`Selected a run of ${run.length} walls`); return; }
          const has = st.sel.w.includes(hit.key);
          st.select(additive ? { b: st.sel.b, w: has ? st.sel.w.filter((k) => k !== hit.key) : [...st.sel.w, hit.key] } : { b: [], w: [hit.key] });
        }
        return;
      }
      if (st.mode === "plan" && canEdit(st)) {
        const items = itemsUpTo(st.plan, st.activeStep).filter((i) => i.step === st.activeStep);
        if (st.placing) {
          const drop = resolvePlanDrop([gx, gy], st.placing, e.altKey);
          transient.placement = null;
          transient.deployTile = null;
          if (drop.blocked) {
            st.flash("Can’t deploy inside the red zone", "error");
            return;
          }
          const [px, py] = drop.at;
          const id = uid();
          const base = { id, step: st.activeStep, by: st.room?.me.name };
          if (st.placing.kind === "spell") {
            const level = st.planLevels[st.placing.slug];
            st.setPlanItem({ ...base, kind: "spell", name: st.placing.name, slug: st.placing.slug, x: px, y: py, ...(level !== undefined ? { level } : {}) });
          } else st.setPlanItem({ ...base, kind: "unit", name: st.placing.name, art: st.placing.art, x: px, y: py, count: 1 });
          // Switch to grab/move mode with the placed item selected so the user can immediately fine-tune its position.
          useStore.setState({ placing: null, planTool: "move", selectedItem: id });
          navigator.vibrate?.(8);
          return;
        }
        const b = hitBuilding(st.doc, p.x, p.y);
        if (st.planTool === "destroy") {
          const prior = priorStepImpact(st);
          const priorDestroyed = prior?.destroyed;
          const priorDefenderDead = prior?.defenderDead;
          if (b && isHeroPost(b) && b.defender && !priorDefenderDead?.has(b.uid)) {
            st.toggleDestroyBuilding(b.uid, st.destroyUnitId, "defender");
            navigator.vibrate?.(8);
            return;
          }
          if (b && isGuardianHost(b) && b.defender && priorDestroyed?.has(b.uid) && !priorDefenderDead?.has(b.uid)) {
            // Shrine was already destroyed in an earlier step, so tapping the surviving Guardian marks it defeated.
            st.toggleDestroyBuilding(b.uid, st.destroyUnitId, "defender");
            navigator.vibrate?.(8);
            return;
          }
          if (b && isDestroyableBuilding(b) && !priorDestroyed?.has(b.uid)) {
            st.toggleDestroyBuilding(b.uid, st.destroyUnitId, "building");
            navigator.vibrate?.(8);
            return;
          }
          // Tapping a placed troop in the active step while in Destroy mode links/unlinks it.
          const hitUnit = hitPlanItem(items.filter((i) => i.kind === "unit"), p.x, p.y);
          if (hitUnit && hitUnit.kind === "unit") {
            useStore.setState({ destroyUnitId: st.destroyUnitId === hitUnit.id ? null : hitUnit.id });
          }
          return;
        }
        if (additive && st.planTool === "move" && b) {
          useStore.setState({ selectedItem: null });
          st.selectBuilding(b.uid, true);
          return;
        }
        const hitItem = hitPlanItem(items, p.x, p.y);
        if (st.planTool === "erase") {
          if (hitItem) st.removePlanItem(hitItem.id);
          else if (st.activeIdea !== null) useStore.setState({ activeIdea: null });
          return;
        }
        if (st.planTool === "text") { useStore.setState({ pendingLabel: [gx, gy] }); return; }
        if (hitItem && dbl && (hitItem.kind === "unit" || (hitItem.kind === "spell" && !isEquipmentSlug(hitItem.slug)))) {
          st.setPlanItem({ ...hitItem, count: Math.min(99, (hitItem.count || 1) + 1) });
          return;
        }
        useStore.setState({ selectedItem: hitItem?.id || null });
        if (!hitItem) {
          if (b && dbl) {
            st.select(selectAllOfFamily(st.doc, b.family));
            st.flash(`Selected every ${label(b)}`);
          } else {
            st.selectBuilding(b?.uid ?? null, additive);
          }
        }
        return;
      }
      const b = hitBuilding(st.doc, p.x, p.y);
      if (b && dbl) {
        st.select(selectAllOfFamily(st.doc, b.family));
        st.flash(`Selected every ${label(b)}`);
      } else {
        st.selectBuilding(b?.uid ?? null, additive);
      }
    };

    const placingAt = (at: Vec, aim?: Vec, altKey = false): PlanItem | null => {
      const st = S(), p = st.placing;
      if (!p) return null;
      const drop = resolvePlanDrop(at, p, altKey);
      transient.deployTile = drop.tile;
      const common = { id: "placement", step: st.activeStep, name: p.name, x: drop.at[0], y: drop.at[1] };
      if (p.kind === "spell") {
        const level = st.planLevels[p.slug];
        return { ...common, kind: "spell", slug: p.slug, aim, ...(level !== undefined ? { level } : {}) };
      }
      return { ...common, kind: "unit", art: p.art, count: 1 };
    };

    const startDrag = (start: Pt, touch: boolean, alt: boolean): Gesture => {
      if (spaceHeld) { spaceUsedForPan = true; return { kind: "pan", x: start.x, y: start.y }; }
      const st = S();
      if (!canEdit(st)) return { kind: "pan", x: start.x, y: start.y };
      const doc = st.doc!;
      if (st.mode === "edit") {
        const tool = st.editTool;
        if (tool === "marquee") return { kind: "marquee", x0: start.x, y0: start.y };
        if (tool === "wall" || tool === "erase") {
          const c = cell(start);
          const level = tool === "wall" ? st.wallLevel : null;
          transient.draftDoc = level === null ? eraseAt(doc, [c], true) : paintWalls(doc, [c], level);
          return { kind: "paint", last: c, base: doc, cells: new Map([[wkey(...c), c]]), level };
        }
        if (tool === "add" && st.addSpec) {
          // If the user drags the building they just placed (still selected), slide it
          // into the right spot instead of dropping a duplicate onto a blocked tile.
          const hitB = hitBuilding(doc, start.x, start.y);
          if (hitB && st.sel.b.includes(hitB.uid)) {
            transient.buildingPointer = null;
            transient.ghost = { dx: 0, dy: 0, bad: new Set() };
            return { kind: "move", g0: grid(start), duplicate: false };
          }
          return { kind: "placeBuilding" };
        }
        if (tool === "select") {
          const [gx, gy] = grid(start);
          const hitB = hitBuilding(doc, start.x, start.y);
          const hit = hitB ? { kind: "b" as const, b: hitB } : itemAt(doc, gx, gy);
          if (hit) {
            const inSel = hit.kind === "b" ? st.sel.b.includes(hit.b.uid) : st.sel.w.includes(hit.key);
            // On touch screens, dragging an unselected building always pans the camera so
            // panning or starting a pinch over a crowded base never moves buildings by mistake.
            // Tap first to select, then drag the selected piece to move it.
            if (touch && !inSel) return { kind: "pan", x: start.x, y: start.y };
            if (!inSel) st.select(hit.kind === "b" ? { b: [hit.b.uid], w: [] } : { b: [], w: [hit.key] });
            transient.ghost = { dx: 0, dy: 0, bad: new Set() };
            return { kind: "move", g0: [gx, gy], duplicate: !touch && alt && hit.kind === "b" };
          }
        }
      }
      if (st.mode === "plan") {
        if (st.placing) {
          // Allow dragging an existing placed troop/spell directly to fix a misclick
          // without having to cancel placement mode first.
          if (!(st.placing.kind === "spell" && isDirectionalEquipment(st.placing.slug))) {
            const items = itemsUpTo(st.plan, st.activeStep).filter((i) => i.step === st.activeStep);
            const hit = hitPlanItem(items, start.x, start.y);
            if (hit && (hit.kind === "unit" || hit.kind === "spell")) {
              transient.placement = null;
              useStore.setState({ selectedItem: hit.id });
              transient.dragItem = hit;
              return { kind: "dragItem", item: hit, g0: grid(start) };
            }
          }
          if (st.placing.kind === "spell" && isDirectionalEquipment(st.placing.slug)) {
            const drop = resolvePlanDrop(grid(start), st.placing, alt);
            transient.deployTile = drop.tile;
            return { kind: "aim", start: drop.at, tile: drop.tile, blocked: drop.blocked };
          }
          return { kind: "place" };
        }
        if (st.planTool === "erase") {
          const hit = hitPlanItem(Object.values(st.plan.items).filter((item) => item.step === st.activeStep), start.x, start.y);
          const ids = new Set(hit ? [hit.id] : []);
          transient.erasedItems = ids;
          return { kind: "erasePlan", ids };
        }
        if (st.planTool === "destroy") {
          const priorDestroyed = priorStepImpact(st)?.destroyed;
          const hitB = hitBuilding(doc, start.x, start.y);
          const uids = new Set<string>();
          if (hitB && isDestroyableBuilding(hitB) && !priorDestroyed?.has(hitB.uid)) uids.add(hitB.uid);
          transient.draftDestroyUids = uids;
          return { kind: "destroySweep", uids };
        }
        if (st.planTool === "arrow" || st.planTool === "draw") return { kind: "stroke", pts: [grid(start)], arrow: st.planTool === "arrow" };
        if (!st.placing) {
          const items = itemsUpTo(st.plan, st.activeStep).filter((i) => i.step === st.activeStep && i.kind !== "destroy");
          const hit = hitPlanItem(items, start.x, start.y);
          // Same touch safety: only drag an already-selected item on touch, or any item on mouse.
          if (hit && (!touch || st.selectedItem === hit.id)) {
            useStore.setState({ selectedItem: hit.id });
            transient.dragItem = hit;
            return { kind: "dragItem", item: hit, g0: grid(start) };
          }
        }
      }
      return { kind: "pan", x: start.x, y: start.y };
    };

    const onDown = (e: PointerEvent) => {
      // Some browsers report macOS Ctrl-click as a secondary button.
      if (e.button !== 0 && e.pointerType === "mouse" && !(e.button === 2 && e.ctrlKey)) {
        if (e.button === 1 || e.button === 2) { g = { kind: "pan", ...local(e) }; el.setPointerCapture(e.pointerId); pointers.set(e.pointerId, local(e)); }
        return;
      }
      el.setPointerCapture(e.pointerId);
      const p = local(e);
      pointers.set(e.pointerId, p);
      if (pointers.size === 2) {
        // Cancel any in-progress 1-finger drag cleanly (without committing) as soon as a 2nd finger lands.
        cancelSingle();
        const [a, b] = [...pointers.values()];
        g = { kind: "pinch", dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
        requestRender();
        return;
      }
      if (pointers.size > 2) return;
      g = { kind: "pending", x: p.x, y: p.y, t: performance.now(), pointer: e.pointerId, touch: e.pointerType !== "mouse", alt: e.altKey };
      const st = S();
      if (st.doc && st.mode === "plan" && st.placing && canEdit(st) && !spaceHeld) {
        transient.placement = placingAt(grid(p), undefined, e.altKey);
        requestRender();
      }
      if (st.mode === "edit" && st.editTool === "add" && st.addSpec && canEdit(st) && !spaceHeld) {
        transient.buildingPointer = grid(p);
        requestRender();
      }
      if (st.mode === "edit" && st.editTool === "select" && e.pointerType !== "mouse") {
        longPress = window.setTimeout(() => {
          if (g?.kind !== "pending" || pointers.size !== 1) return;
          const s2 = S();
          const hitB = hitBuilding(s2.doc!, p.x, p.y);
          const [gx, gy] = grid(p);
          const hit = hitB ? { kind: "b" as const, b: hitB } : itemAt(s2.doc!, gx, gy);
          if (!hit) return;
          navigator.vibrate?.(12);
          if (hit.kind === "b") s2.select({ b: [...new Set([...s2.sel.b, hit.b.uid])], w: s2.sel.w });
          else s2.select({ b: s2.sel.b, w: [...new Set([...s2.sel.w, hit.key])] });
          g = null;
        }, 460);
      }
    };

    const onMove = (e: PointerEvent) => {
      const p = local(e);
      const st = S();
      if (!pointers.has(e.pointerId)) {
        if (st.mode === "plan" && st.placing && canEdit(st)) {
          transient.placement = placingAt(grid(p), undefined, e.altKey);
          requestRender();
        } else if (transient.deployTile) {
          transient.deployTile = null;
          requestRender();
        }
        // Desktop hover feedback: tile coordinates + building readout, plus edit brush preview.
        if (e.pointerType === "mouse" && st.doc) {
          const [gx, gy] = grid(p);
          const tx = Math.floor(gx), ty = Math.floor(gy);
          if (tx >= 0 && ty >= 0 && tx < 44 && ty < 44) {
            const hitB = hitBuilding(st.doc, p.x, p.y);
            const hitW = !hitB && st.doc.walls[wkey(tx, ty)];
            const bInfo = hitB
              ? (isHeroPost(hitB)
                ? label(hitB)
                : isGuardianHost(hitB) && hitB.defender
                  ? `${hitB.family.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())} · ${hitB.defender.name}`
                  : `${label(hitB)} Lv ${hitB.level}`)
              : "";
            hoverHook.fn(`Tile ${tx + 1}, ${ty + 1}` + (hitB ? ` · ${bInfo}` : hitW ? ` · Wall Lv ${hitW}` : ""));
          } else hoverHook.fn("");
        }
        if (st.mode === "edit" && st.editTool === "add" && st.addSpec && canEdit(st)) {
          transient.buildingPointer = grid(p);
          requestRender();
        }
        if (st.mode === "edit" && (st.editTool === "wall" || st.editTool === "erase")) {
          transient.brush = cell(p);
          transient.brushColor = st.editTool === "erase" ? "rgba(227,93,79,.45)" : "rgba(232,165,36,.45)";
          requestRender();
        } else if (transient.brush) { transient.brush = null; requestRender(); }
        return;
      }
      const prev = pointers.get(e.pointerId)!;
      pointers.set(e.pointerId, p);
      if (!g) return;
      if (g.kind === "pinch") {
        const [a, b] = [...pointers.values()];
        if (!a || !b) return;
        const dist = Math.hypot(a.x - b.x, a.y - b.y), mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        cam.pan(mid.x - g.mid.x, mid.y - g.mid.y);
        if (g.dist > 0) cam.zoomAt(dist / g.dist, mid.x, mid.y);
        g = { kind: "pinch", dist, mid };
        requestRender();
        return;
      }
      if (g.kind === "pending") {
        const slop = g.touch ? 12 : 4;
        if (Math.hypot(p.x - g.x, p.y - g.y) < slop) {
          if (transient.buildingPointer) {
            transient.buildingPointer = grid(p);
            requestRender();
          }
          return;
        }
        clearTimeout(longPress);
        g = startDrag({ x: g.x, y: g.y }, g.touch, g.alt);
      }
      switch (g.kind) {
        case "pan": transient.buildingPointer = null; cam.pan(p.x - prev.x, p.y - prev.y); break;
        case "placeBuilding": transient.buildingPointer = grid(p); break;
        case "move": {
          const [gx, gy] = grid(p);
          const dx = Math.round(gx - g.g0[0]), dy = Math.round(gy - g.g0[1]);
          if (!transient.ghost || transient.ghost.dx !== dx || transient.ghost.dy !== dy) {
            const check = g.duplicate ? checkMove(st.doc!, st.sel, dx, dy) : checkDrop(st.doc!, st.sel, dx, dy);
            transient.ghost = { dx, dy, ...check };
          }
          break;
        }
        case "marquee": transient.marquee = [g.x0, g.y0, p.x, p.y]; break;
        case "paint": {
          const c = cell(p);
          if (c[0] !== g.last[0] || c[1] !== g.last[1]) {
            const cells = lineCells(g.last, c);
            for (const cell of cells) g.cells.set(wkey(...cell), cell);
            const draft = transient.draftDoc || g.base;
            transient.draftDoc = g.level === null ? eraseAt(draft, cells, true) : paintWalls(draft, cells, g.level);
            g.last = c;
          }
          transient.brush = c;
          break;
        }
        case "stroke": {
          const gp = grid(p), last = g.pts[g.pts.length - 1];
          if (g.pts.length < 2048 && Math.hypot(gp[0] - last[0], gp[1] - last[1]) > 0.35) g.pts.push(gp);
          transient.draftItem = { id: "draft", step: st.activeStep, kind: g.arrow ? "arrow" : "path", pts: g.pts, color: st.planColor };
          break;
        }
        case "place":
          transient.placement = placingAt(grid(p), undefined, e.altKey);
          break;
        case "aim":
          transient.placement = placingAt(g.start, grid(p), true);
          transient.deployTile = g.tile;
          break;
        case "erasePlan": {
          const hit = hitPlanItem(Object.values(st.plan.items).filter((item) => item.step === st.activeStep && !transient.erasedItems?.has(item.id)), p.x, p.y);
          if (hit) g.ids.add(hit.id);
          break;
        }
        case "destroySweep": {
          const doc = st.doc;
          if (!doc) break;
          const hitB = hitBuilding(doc, p.x, p.y);
          const priorDestroyed = priorStepImpact(st)?.destroyed;
          if (hitB && isDestroyableBuilding(hitB) && !priorDestroyed?.has(hitB.uid)) g.uids.add(hitB.uid);
          break;
        }
        case "dragItem": {
          const [gx, gy] = grid(p);
          const dx = gx - g.g0[0], dy = gy - g.g0[1];
          const it = g.item;
          if (it.kind === "destroy") break;
          if (it.kind === "arrow" || it.kind === "path") {
            transient.deployTile = null;
            transient.dragItem = { ...it, pts: it.pts.map(([x, y]) => [x + dx, y + dy] as Vec) };
          } else {
            const drop = resolvePlanDrop([it.x + dx, it.y + dy], it, e.altKey);
            transient.deployTile = drop.tile;
            const [nx, ny] = drop.at;
            const sdx = nx - it.x, sdy = ny - it.y;
            transient.dragItem = it.kind === "spell" && it.aim
              ? { ...it, x: nx, y: ny, aim: [it.aim[0] + sdx, it.aim[1] + sdy] }
              : { ...it, x: nx, y: ny };
          }
          break;
        }
      }
      requestRender();
    };

    const onUp = (e: PointerEvent) => {
      const p = local(e);
      const had = pointers.delete(e.pointerId);
      clearTimeout(longPress);
      if (!had || !g) return;
      const st = S();
      if (g.kind === "pinch") {
        // Lifting one finger of a pinch continues as a pan (never starts a tap or move).
        const rest = [...pointers.values()][0];
        g = rest ? { kind: "pan", x: rest.x, y: rest.y } : null;
        return;
      }
      if (pointers.size) return;
      switch (g.kind) {
        case "pending": onTap(p, e); break;
        case "placeBuilding":
          if (st.mode === "edit" && st.editTool === "add") onTap(p, e);
          break;
        case "move": {
          transient.ghost = null;
          const doc = st.doc;
          const [gx, gy] = grid(p);
          const dx = Math.round(gx - g.g0[0]), dy = Math.round(gy - g.g0[1]);
          if (doc && (dx || dy)) {
            if (g.duplicate) {
              const dup = duplicateSelection(doc, st.sel);
              if (dup) {
                const moved = checkMove(dup.doc, dup.sel, dx, dy);
                if (moved.ok) { const r = moveSelection(dup.doc, dup.sel, dx, dy); st.commit(r.doc, r.sel); }
                else st.commit(dup.doc, dup.sel);
              }
            } else {
              const check = checkDrop(doc, st.sel, dx, dy);
              if (check.ok) {
                const r = moveSelection(doc, st.sel, dx, dy, check.swap);
                st.commit(r.doc, r.sel);
                navigator.vibrate?.(6);
              } else st.flash("That spot is blocked", "error");
            }
          }
          break;
        }
        case "marquee": {
          const [x0, y0, x1, y1] = transient.marquee || [0, 0, 0, 0];
          transient.marquee = null;
          const inBox = (px: number, py: number) => px >= Math.min(x0, x1) && px <= Math.max(x0, x1) && py >= Math.min(y0, y1) && py <= Math.max(y0, y1);
          const doc = st.doc!;
          const b = doc.buildings.filter((bb) => inBox(...cam.toScreen(bb.x + bb.fp / 2, bb.y + bb.fp / 2))).map((bb) => bb.uid);
          const w = Object.keys(doc.walls).filter((k) => { const [x, y] = k.split(",").map(Number); return inBox(...cam.toScreen(x + 0.5, y + 0.5)); });
          const add = e.shiftKey ? st.sel : EMPTY_SEL;
          st.select({ b: [...new Set([...add.b, ...b])], w: [...new Set([...add.w, ...w])] });
          break;
        }
        case "paint": {
          const draft = transient.draftDoc;
          transient.draftDoc = null; transient.brush = null;
          if (!draft || !st.doc) break;
          if (g.base === st.doc) st.commit(draft);
          else {
            // A peer may have edited the layout during the stroke. Only apply
            // the touched tiles to the new document so those edits survive.
            const cells = [...g.cells.values()];
            st.commit(g.level === null ? eraseAt(st.doc, cells, true) : paintWalls(st.doc, cells, g.level));
          }
          break;
        }
        case "stroke": {
          const d = transient.draftItem;
          transient.draftItem = null;
          if (d && (d.kind === "arrow" || d.kind === "path")) {
            const len = d.pts.reduce((s, q, i) => (i ? s + Math.hypot(q[0] - d.pts[i - 1][0], q[1] - d.pts[i - 1][1]) : 0), 0);
            if (len > 1.2) { const item = { ...d, pts: simplify(d.pts, g.arrow ? 0.6 : 0.15), id: uid(), by: st.room?.me.name }; st.setPlanItem(item); useStore.setState({ selectedItem: item.id }); }
          }
          break;
        }
        case "place":
        case "aim": {
          const drop = st.placing
            ? (g.kind === "aim" ? { at: g.start, blocked: g.blocked } : resolvePlanDrop(grid(p), st.placing, e.altKey))
            : null;
          const item = drop && !drop.blocked
            ? (g.kind === "aim" ? placingAt(g.start, grid(p), true) : placingAt(grid(p), undefined, e.altKey))
            : null;
          transient.placement = null;
          transient.deployTile = null;
          if (drop?.blocked) {
            st.flash("Can’t deploy inside the red zone", "error");
          } else if (item) {
            const id = uid();
            st.setPlanItem({ ...item, id, by: st.room?.me.name });
            // Switch to grab/move mode with the placed item selected so the user can immediately fine-tune its position.
            useStore.setState({ placing: null, planTool: "move", selectedItem: id });
          }
          break;
        }
        case "erasePlan":
          transient.erasedItems = null;
          st.erasePlanItems(g.ids);
          break;
        case "destroySweep":
          transient.draftDestroyUids = null;
          if (g.uids.size) {
            st.markDestroyedBuildings(g.uids, st.destroyUnitId);
            navigator.vibrate?.(8);
          }
          break;
        case "dragItem": {
          const moved = transient.dragItem;
          const blocked = Boolean(transient.deployTile?.blocked);
          transient.dragItem = null;
          transient.deployTile = null;
          if (blocked) {
            st.flash("Can’t deploy inside the red zone", "error");
          } else if (moved) {
            st.setPlanItem(moved);
          }
          break;
        }
      }
      g = null;
      if (e.pointerType !== "mouse") transient.buildingPointer = null;
      requestRender();
    };
    const onCancel = (e: PointerEvent) => { pointers.delete(e.pointerId); cancelSingle(); g = null; requestRender(); };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      if (e.ctrlKey || Math.abs(e.deltaY) > Math.abs(e.deltaX)) cam.zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
      else cam.pan(-e.deltaX, -e.deltaY);
      requestRender();
    };
    const onLeave = () => { hoverHook.fn(""); if (!pointers.size) { transient.placement = null; transient.deployTile = null; transient.buildingPointer = null; } transient.brush = null; requestRender(); };

    const onKeyDown = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const st = S();
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      if (e.key === " " && !e.repeat) {
        e.preventDefault();
        spaceHeld = true; spaceUsedForPan = false; setSpaceDown(true);
        return;
      }
      if (e.key === "?") { e.preventDefault(); onToggleShortcuts?.(); return; }
      if (mod && k === "z") {
        e.preventDefault();
        if (st.mode === "plan") { e.shiftKey ? st.redoPlan() : st.undoPlan(); }
        else { e.shiftKey ? st.redo() : st.undo(); }
        return;
      }
      if (mod && k === "y") {
        e.preventDefault();
        if (st.mode === "plan") st.redoPlan();
        else st.redo();
        return;
      }
      if (mod && k === "a" && st.mode === "edit" && st.doc) {
        e.preventDefault();
        const chosen = st.doc.buildings.filter((b) => st.sel.b.includes(b.uid));
        const fams = [...new Set(chosen.map((b) => b.family))];
        if (fams.length === 1 && !st.sel.w.length) st.select(selectAllOfFamily(st.doc, fams[0]));
        else st.select({ b: st.doc.buildings.map((b) => b.uid), w: Object.keys(st.doc.walls) });
        return;
      }
      if (e.key === "Escape") {
        st.select(EMPTY_SEL);
        useStore.setState({
          placing: null, selectedItem: null, pendingLabel: null, activeIdea: null, destroyUnitId: null,
          ...(st.planTool === "destroy" ? { planTool: "move" } : {}),
        });
        requestRender();
        return;
      }
      if (!mod && !e.altKey) {
        if (e.key === "1") { st.setMode("scan"); return; }
        if (e.key === "2") { st.setMode("edit"); return; }
        if (e.key === "3") { st.setMode("plan"); return; }
        if (e.key === "[" || e.key === "]") { st.rotateView(e.key === "]" ? 1 : -1); return; }
        if (e.key === "=" || e.key === "+") { cam.zoomAt(1.2, cam.w / 2, cam.h / 2); requestRender(); return; }
        if (e.key === "-") { cam.zoomAt(0.83, cam.w / 2, cam.h / 2); requestRender(); return; }
        if (e.key === "0") { cam.fit(); requestRender(); return; }
      }
      if (st.mode === "edit" && st.doc) {
        if (!mod && !e.altKey) {
          if (k === "v") { useStore.setState({ editTool: "select" }); return; }
          if (k === "m") { useStore.setState({ editTool: "marquee" }); return; }
          if (k === "w") { useStore.setState({ editTool: "wall", sel: EMPTY_SEL }); return; }
          if (k === "e") { useStore.setState({ editTool: "erase", sel: EMPTY_SEL }); return; }
        }
        if (st.sel.b.length || st.sel.w.length) {
          if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); st.commit(deleteSelection(st.doc, st.sel), EMPTY_SEL); return; }
          if (k === "r" && !mod) { const r = rotateSelection(st.doc, st.sel); if (r) st.commit(r.doc, r.sel); else st.flash("No room to rotate here", "error"); return; }
          if (k === "d" && !mod && st.sel.b.length) { const r = duplicateSelection(st.doc, st.sel); if (r) st.commit(r.doc, r.sel); else st.flash("No free space nearby", "error"); return; }
          const nudge: Record<string, Vec> = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
          if (nudge[e.key]) {
            e.preventDefault();
            const [sx, sy] = nudge[e.key];
            const c = cam.toScreen(22, 22), g2 = cam.toGrid(c[0] + sx * 30, c[1] + sy * 30);
            const dx = Math.round(g2[0] - 22) || 0, dy = Math.round(g2[1] - 22) || 0;
            if (checkMove(st.doc, st.sel, dx, dy).ok) { const r = moveSelection(st.doc, st.sel, dx, dy); st.commit(r.doc, r.sel); }
            return;
          }
        }
      }
      if (st.mode === "plan") {
        if (!mod && !e.altKey) {
          if (k === "v") { useStore.setState({ planTool: "move", placing: null, destroyUnitId: null }); return; }
          if (k === "a") { useStore.setState({ planTool: "arrow", placing: null, destroyUnitId: null }); return; }
          if (k === "p") { useStore.setState({ planTool: "draw", placing: null, destroyUnitId: null }); return; }
          if (k === "t") { useStore.setState({ planTool: "text", placing: null, destroyUnitId: null }); return; }
          if (k === "x") { useStore.setState({ planTool: "destroy", placing: null, selectedItem: null, destroyUnitId: null }); return; }
          if (k === "e") { useStore.setState({ planTool: "erase", placing: null, destroyUnitId: null }); return; }
        }
        if (st.selectedItem && (e.key === "Delete" || e.key === "Backspace")) { e.preventDefault(); st.removePlanItem(st.selectedItem); return; }
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " " && spaceHeld) {
        const wasUsed = spaceUsedForPan;
        spaceHeld = false; spaceUsedForPan = false; setSpaceDown(false);
        const st = S();
        if (!wasUsed && st.mode === "plan" && Object.keys(st.plan.items).length) {
          if (st.playback) useStore.setState({ playback: null });
          else { useStore.setState({ playback: { started: performance.now(), duration: playbackDuration() } }); requestRender(); }
        }
      }
    };

    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onCancel);
    el.addEventListener("pointerleave", onLeave);
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      ro.disconnect(); unsub();
      el.removeEventListener("pointerdown", onDown); el.removeEventListener("pointermove", onMove); el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onCancel);
      el.removeEventListener("pointerleave", onLeave); el.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKeyDown); window.removeEventListener("keyup", onKeyUp);
      attachCanvas(null);
    };
  }, [activityViewport, onToggleShortcuts]);

  const mode = useStore((s) => s.mode), tool = useStore((s) => s.editTool), planTool = useStore((s) => s.planTool), placing = useStore((s) => s.placing);
  const mobile = useStore((s) => s.mobile);
  const pendingLabel = useStore((s) => s.pendingLabel);
  const cursor = spaceDown ? "grab" : mode === "edit" ? (tool === "select" ? "grab" : tool === "marquee" ? "crosshair" : "cell")
    : mode === "plan" ? (placing || planTool !== "move" ? "crosshair" : "grab") : "grab";
  return (
    <div className="stage" ref={stageRef} data-cursor={cursor}>
      <canvas ref={ref} aria-label="Base map. Drag to pan, pinch or scroll to zoom." tabIndex={0} />
      <canvas ref={cursorsRef} className="peer-cursors" aria-hidden="true" />
      {!mobile && mode === "plan" && pendingLabel && <MapLabelInput
        key={pendingLabel.join(",")} point={pendingLabel} focusMap={() => ref.current?.focus({ preventScroll: true })}
      />}
    </div>
  );
}

function MapLabelInput({ point, focusMap }: { point: Vec; focusMap: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const color = useStore((s) => s.planColor);
  useLayoutEffect(() => {
    const el = input.current!;
    const halfWidth = el.offsetWidth / 2, halfHeight = el.offsetHeight / 2;
    const position = () => {
      const [x, y] = cam.toScreen(...point);
      const left = Math.max(cam.inset.l + halfWidth + 8, Math.min(x, cam.w - cam.inset.r - halfWidth - 8)) + "px";
      const top = Math.max(cam.inset.t + halfHeight + 8, Math.min(y, cam.h - cam.inset.b - halfHeight - 8)) + "px";
      if (el.style.left !== left) el.style.left = left;
      if (el.style.top !== top) el.style.top = top;
    };
    labelPositionHook.fn = position;
    position();
    el.focus({ preventScroll: true });
    return () => { if (labelPositionHook.fn === position) labelPositionHook.fn = () => {}; };
  }, [point]);

  return <input ref={input} type="text" className="map-label-input" style={{ borderColor: color }}
    aria-label="Map label. Enter to place, Escape to cancel." placeholder="Add label…" maxLength={60}
    onBlur={(event) => S().saveLabel(event.currentTarget.value)}
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        S().saveLabel(event.currentTarget.value);
        focusMap();
      } else if (event.key === "Escape") {
        event.preventDefault();
        useStore.setState({ pendingLabel: null });
        focusMap();
      }
    }} />;
}

function label(b: DocBuilding) { return (b.defender?.name || b.family.replace(/_/g, " ")).replace(/\b\w/g, (c) => c.toUpperCase()); }
export { wkey };
