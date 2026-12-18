import { buildingArtwork } from "../map/kit";
import { superchargeLevels } from "virtual:studio-defense-catalog";
import { changeSelectedLevels, refreshEditedStats } from "../actions";
import { ChevronDown, Copy, Minus, Plus, RotateCw, Search, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import type { InventoryItem } from "../api";
import { ART, display, isTrapFamily } from "../assets";
import { type Doc, type DocBuilding, availableSpellTowerModes, buildingSlots, deleteSelection, duplicateSelection, EMPTY_SEL, selectAllOfFamily, selectionLevelEdit } from "../edit";
import { S, useStore, canEdit } from "../store";
import { Art, Section } from "../ui/common";

const fmt = (n: number) => Number(n).toLocaleString(undefined, { maximumFractionDigits: 1 });

export function expectedCounts(inventory: InventoryItem[], have: Map<string, number>): Map<string, number> {
  const exp = new Map<string, number>();
  for (const item of inventory) exp.set(item.family, item.max_count);
  const mergedItems = inventory.filter((i) => i.merges?.length);
  for (const item of mergedItems) {
    const mMax = exp.get(item.family) || 0;
    for (const [parent, need] of item.merges!) {
      if (exp.has(parent)) exp.set(parent, Math.max(0, (exp.get(parent) || 0) - mMax * need));
    }
  }
  for (const item of mergedItems) {
    const missingMerged = Math.max(0, (exp.get(item.family) || 0) - (have.get(item.family) || 0));
    for (let k = 0; k < missingMerged; k++) {
      const surplus = item.merges!.some(([parent]) => (have.get(parent) || 0) > (exp.get(parent) || 0));
      if (!surplus) break;
      exp.set(item.family, (exp.get(item.family) || 0) - 1);
      for (const [parent, need] of item.merges!) {
        if (exp.has(parent)) exp.set(parent, (exp.get(parent) || 0) + need);
      }
    }
  }
  return exp;
}

export function LevelControls() {
  const doc = useStore((s) => s.doc);
  const sel = useStore((s) => s.sel);
  const inventory = useStore((s) => s.inventory);
  if (!doc) return null;
  const { levels, current, canChange } = selectionLevelEdit(doc, sel, inventory);
  const lower = canChange("lower"), raise = canChange("raise");
  if (!lower && !raise && levels.length <= 1) return current === undefined ? null : <span className="pill gold">Lv {current}</span>;
  return <div className="level-controls" role="group" aria-label="Selected levels">
    <button className="icon-btn" aria-label="Lower selected levels" disabled={!lower} onClick={() => changeSelectedLevels("lower")}><Minus size={16} /></button>
    {levels.length > 1 ? (
      <div className="level-picker">
        <select className="input" aria-label="Set selected level" value={current ?? ""} onChange={(event) => changeSelectedLevels(Number(event.target.value))}>
          <option disabled value="">Mixed levels</option>
          {levels.map((level) => <option key={level} value={level}>Level {level}</option>)}
        </select>
        <ChevronDown size={14} aria-hidden="true" />
      </div>
    ) : <span className="pill">{current === undefined ? "Mixed levels" : `Lv ${current}`}</span>}
    <button className="icon-btn" aria-label="Raise selected levels" disabled={!raise} onClick={() => changeSelectedLevels("raise")}><Plus size={16} /></button>
    <button className="chip" disabled={!canChange("max")} onClick={() => changeSelectedLevels("max")}>Max</button>
  </div>;
}

export function Inspector({ b, doc }: { b: DocBuilding; doc: Doc }) {
  const inv = useStore((s) => s.inventory.find((i) => i.family === b.family));
  const townHall = useStore((s) => s.scan?.town_hall);
  const charge = superchargeLevels[b.family + "/" + b.level];
  const maxCharge = charge && (townHall ?? 0) >= charge.townHall ? charge.max : 0;
  const chargeLevel = Math.min(maxCharge, b.superchargeLevel ?? (b.supercharged ? maxCharge : 0));
  const s = b.stats, d = b.defender;
  const trap = isTrapFamily(b.family);
  const patch = (fn: (x: DocBuilding) => DocBuilding, immediate = false) => {
    S().commit({ ...doc, buildings: doc.buildings.map((x) => (x.uid === b.uid ? fn(x) : x)) });
    if (S().doc !== doc) refreshEditedStats(immediate);
  };
  const setAttr = (key: string, value: unknown) => {
    const immediate = key === "hero" || key === "guardian" || key === "mode" || key === "crafted_defense";
    patch((x) => {
      const attributes = { ...x.attributes, [key]: { value } };
      if (key === "crafted_defense") delete attributes.visual_tier;
      return { ...x, attributes, spriteEdited: true,
        stats: key === "heading_bin" && x.stats ? { ...x.stats, heading: Number(value) * Math.PI / 4 } : x.stats };
    }, immediate);
  };
  const rotateHeading = () => {
    const cur = Number(b.attributes?.heading_bin?.value ?? 0);
    setAttr("heading_bin", (cur + 1) % 8);
  };
  const rows: [string, string][] = [];
  const guardianHost = b.family === "guardian_shrine" || (b.family === "town_hall" && b.level === 18);
  if (trap) {
    if (s?.dps) rows.push(["Damage", fmt(s.dps)]);
    if (s?.range) rows.push(["Trigger radius", fmt(s.range) + " tiles"]);
    rows.push(["Triggers on", s?.air && s?.ground ? "Air and ground" : s?.air ? "Air" : "Ground"]);
  } else {
    if (s?.hp) rows.push([guardianHost && d ? (b.family === "guardian_shrine" ? "Shrine HP" : "Town Hall HP") : "Hitpoints", fmt(s.hp)]);
    if (d) {
      if (d.hp) rows.push([guardianHost ? "Guardian HP" : "Hitpoints", fmt(d.hp)]);
      rows.push(["DPS", fmt(d.dps)], ["Engage radius", fmt(d.engage_range) + " tiles"], ["Targets", d.air ? "Air and ground" : "Ground"]);
    } else if (s?.dps) rows.push(["DPS", fmt(s.dps)], ["Range", s.range ? fmt(s.range) + " tiles" : "—"], ["Targets", s.air && s.ground ? "Air and ground" : s.air ? "Air" : s.ground ? "Ground" : "—"]);
  }
  if (b.score !== undefined && b.score < 0.999) rows.push(["Detection", Math.round(b.score * 100) + "%"]);

  const modeOpts = b.family === "spell_tower" ? availableSpellTowerModes(b.level) : inv?.options?.mode;
  const savedMode = String(b.attributes?.mode?.value || "");
  const currentMode = modeOpts?.includes(savedMode) ? savedMode : modeOpts?.[0];
  const canAim = b.family === "air_sweeper" || b.family === "firespitter";
  const sameCount = doc.buildings.filter((x) => x.family === b.family).length;

  return (
    <Section>
      <div className="row" style={{ gridTemplateColumns: "auto 1fr" }}>
        <Art className="art" src={buildingArtwork(b.family, b.level, b.attributes.mode?.value)} size={52} />
        <div>
          <strong>{d?.name || display(b.family)}</strong>
          <span className="sub">{trap ? "Trap · " : ""}{b.fp}×{b.fp} · tile {b.x + 1}, {b.y + 1}</span>
        </div>
      </div>
      <LevelControls />

      {modeOpts && modeOpts.length > 1 && (
        <div className="segmented" role="group" aria-label={trap ? "Trap mode" : "Defense mode"}>
          {modeOpts.map((m) => (
            <button key={m} aria-pressed={currentMode === m} onClick={() => setAttr("mode", m)}>{display(m)}</button>
          ))}
        </div>
      )}

      {Object.entries(inv?.options || {}).filter(([key]) => key !== "mode" && (key !== "guardian" || guardianHost) && (key !== "th_variant" || b.level === 19)).map(([key, choices]) => (
        <label key={key} className="field">{display(key)}
          <select className="input" value={key === "th_variant" && (!b.attributes[key]?.value || b.attributes[key]?.value === "none") ? "original" : String(b.attributes[key]?.value || "")} onChange={(event) => setAttr(key, event.target.value)}>
            <option disabled value="">Choose {display(key).toLowerCase()}</option>
            {(key === "th_variant" ? ["original", ...choices] : choices).map((choice) => <option key={choice} value={choice}>{display(choice)}</option>)}
          </select>
        </label>
      ))}
      {b.family === "crafting_station" && !!b.attributes.crafted_defense?.value && <>
        {typeof b.attributes.visual_tier?.value === "number" && (
          <p className="muted small">Appearance tier {b.attributes.visual_tier.value}</p>
        )}
        <div className="grid-2">
          {["health", "attack", "effect"].map((module) => <label key={module} className="field">{display(module)} module
            <select className="input" value={Number(b.attributes[`module_${module}`]?.value || 10)} onChange={(e) => setAttr(`module_${module}`, Number(e.target.value))}>
              {Array.from({ length: 10 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
            </select>
          </label>)}
        </div>
      </>}
      {maxCharge > 0 && <label className="field">Supercharge
        <select className="input" aria-label="Supercharge level" value={chargeLevel} onChange={(event) => {
          const level = Number(event.target.value);
          patch((x) => ({ ...x, superchargeLevel: level, supercharged: level > 0 }));
        }}>
          <option value={0}>Off</option>
          {Array.from({ length: maxCharge }, (_, i) => <option key={i + 1} value={i + 1}>Level {i + 1}</option>)}
        </select>
      </label>}
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {canAim && <button className="chip" onClick={rotateHeading}><RotateCw size={14} />Aim 45°</button>}
        {sameCount > 1 && <button className="chip" onClick={() => S().select(selectAllOfFamily(doc, b.family))}>Select all {sameCount}</button>}
        <button className="chip" onClick={() => { const r = duplicateSelection(doc, { b: [b.uid], w: [] }); if (r) S().commit(r.doc, r.sel); else S().flash("No free space nearby", "error"); }}><Copy size={14} />Duplicate</button>
        <button className="chip" style={{ color: "#ff9b90" }} onClick={() => S().commit(deleteSelection(doc, { b: [b.uid], w: [] }), EMPTY_SEL)}><Trash2 size={14} />Delete</button>
      </div>

      {rows.length > 0 && <div className="grid-2">{rows.map(([k, v]) => <div key={k} className="stat"><small>{k}</small><b>{v}</b></div>)}</div>}
      <p className="muted small">Tap to select, then drag to move · double-tap selects every {display(b.family)}.</p>
    </Section>
  );
}

export function EditPanel() {
  const editable = useStore(canEdit);
  const doc = useStore((s) => s.doc);
  const sel = useStore((s) => s.sel);
  const inventory = useStore((s) => s.inventory);
  const wallLevel = useStore((s) => s.wallLevel);
  const addSpec = useStore((s) => s.addSpec);
  const [query, setQuery] = useState("");
  const [showAdd, setShowAdd] = useState(false);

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

  const slots = useMemo(() => doc ? buildingSlots(doc, inventory) : new Map<string, number>(), [doc, inventory]);

  if (!doc) return null;
  if (!editable) return <Section title="Watching live"><p className="muted">Ask the room owner for editor access to change the layout.</p></Section>;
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
    // Hidden Teslas are hidden from scout screenshots like traps, so expose them in the
    // Traps placement strip without marking them as traps in the defense inspector/sprites.
    const inTrapSection = isTrap || f === "hidden_tesla";
    return {
      f, name: inv?.name || display(f), isTrap, inTrapSection, have: counts.get(f)?.n || 0, max: effMax, remaining: slots.get(f) ?? 0,
      hidden: !!inv?.hidden, level: counts.get(f)?.level || inv?.max_level || 1, fp: inv?.footprint || (isTrap ? 1 : 3),
    };
  }).sort((a, b) => (b.have ? 1 : 0) - (a.have ? 1 : 0) || (b.max - b.have) - (a.max - a.have) || a.name.localeCompare(b.name));

  const buildingRows = allRows.filter((r) => !r.inTrapSection);
  const trapRows = allRows.filter((r) => r.inTrapSection).sort((a, b) => a.name.localeCompare(b.name));
  const trapsPlaced = trapRows.reduce((sum, r) => sum + r.have, 0);
  const trapsMax = trapRows.reduce((sum, r) => sum + r.max, 0);

  const missing = buildingRows.filter((r) => !r.hidden && r.remaining > 0 && r.have < r.max);
  const q = query.trim().toLowerCase();
  const filteredOnMap = buildingRows.filter((r) => r.have > 0 && (!q || r.name.toLowerCase().includes(q)));
  const canAdd = buildingRows.some((r) => r.remaining > 0);
  const adding = canAdd && showAdd;
  const placeable = buildingRows.filter((r) => r.remaining > 0 && (!q || r.name.toLowerCase().includes(q)));

  const startPlace = (r: { f: string; level: number; fp: number; name: string }) => {
    useStore.setState({ addSpec: { family: r.f, level: r.level, fp: r.fp, name: r.name }, editTool: "add" });
    S().collapseMobilePanel();
    S().flash(`Tap the map to place ${r.name}`);
  };

  return (
    <div>
      {single && <Inspector b={single} doc={doc} />}
      {!single && (sel.b.length > 0 || sel.w.length > 0) && (
        <Section title={sel.b.length ? `${sel.b.length + sel.w.length} selected` : `${sel.w.length} ${sel.w.length === 1 ? "wall" : "walls"} selected`}>
          <LevelControls />
        </Section>
      )}
      <Section title="Walls" action={<span className={"pill " + (wallCount < wallMax ? "gold" : "green")}>{wallCount} / {wallMax}</span>}>
        <div className="row" style={{ gridTemplateColumns: "auto 1fr auto" }}>
          <Art className="art" src={buildingArtwork("wall", wallLevel)} size={40} />
          <div><strong>Wall brush level</strong><span className="sub">Drag to draw or relevel walls</span></div>
          <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
            <button className="icon-btn" aria-label="Lower wall brush level" disabled={previousWallLevel === undefined} onClick={() => previousWallLevel !== undefined && useStore.setState({ wallLevel: previousWallLevel })}><Minus size={16} /></button>
            <span className="pill">{wallLevel}</span>
            <button className="icon-btn" aria-label="Raise wall brush level" disabled={nextWallLevel === undefined} onClick={() => nextWallLevel !== undefined && useStore.setState({ wallLevel: nextWallLevel })}><Plus size={16} /></button>
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button className="chip" onClick={() => { useStore.setState({ editTool: "wall" }); S().collapseMobilePanel(); }}><img src={ART.wall} alt="" />Draw walls</button>
          <button className="chip" onClick={() => { S().select({ b: [], w: Object.keys(doc.walls) }); useStore.setState({ editTool: "select" }); S().collapseMobilePanel(); }}>Select all walls</button>
        </div>
      </Section>

      {trapRows.length > 0 && (
        <Section title="Traps" action={<span className={"pill " + (trapsPlaced > 0 ? "gold" : "")}>{trapsPlaced} / {trapsMax}</span>}>
          <div className="icon-strip">
            {trapRows.map((r) => (
              <button
                key={r.f}
                className="unit"
                disabled={r.remaining <= 0}
                aria-pressed={addSpec?.family === r.f}
                title={r.remaining > 0 ? `Place ${r.name} (${r.remaining} left)` : `${r.name} limit reached`}
                onClick={() => startPlace(r)}
              >
                <img src={buildingArtwork(r.f, r.level)} alt={r.name} />
                <span className="n">{r.remaining > 0 ? `+${r.remaining}` : "Max"}</span>
              </button>
            ))}
          </div>
          {trapsPlaced > 0 && (
            <div className="row-list">
              {trapRows.filter((r) => r.have > 0).map((r) => (
                <button key={r.f} className="row" onClick={() => { S().select(selectAllOfFamily(doc, r.f)); useStore.setState({ editTool: "select" }); S().collapseMobilePanel(); }}>
                  <Art className="art" src={buildingArtwork(r.f, r.level)} size={36} />
                  <div><strong>{r.name}</strong><span className="sub">{r.fp}×{r.fp} {r.isTrap ? "trap" : "hidden defense"} · tap to select all</span></div>
                  <span className="pill">{r.have} / {r.max}</span>
                </button>
              ))}
            </div>
          )}
          <p className="muted small">Tap a trap, then tap any free tile on the map to place it.</p>
        </Section>
      )}

      {missing.length > 0 && (
        <Section title="Missing for this Town Hall">
          <div className="icon-strip">
            {missing.map((r) => (
              <button key={r.f} className="unit" aria-pressed={addSpec?.family === r.f} title={`Add ${r.name}`} onClick={() => startPlace(r)}>
                <img src={buildingArtwork(r.f, r.level)} alt={r.name} /><span className="n">{Math.min(r.max - r.have, r.remaining)}</span>
              </button>
            ))}
          </div>
          <p className="muted small">Tap one, then tap the map where it goes.</p>
        </Section>
      )}

      <Section title="Buildings" action={canAdd && (
        <button className="chip" aria-pressed={adding} onClick={() => setShowAdd(!adding)}><Plus size={14} />{adding ? "Done" : "Add building"}</button>
      )}>
        <div className="search-field">
          <Search size={15} />
          <input className="input" placeholder="Search buildings…" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        {adding ? (
          <div className="icon-strip">
            {placeable.map((r) => (
              <button key={r.f} className="unit" aria-pressed={addSpec?.family === r.f} title={`Add ${r.name} (${r.remaining} available)`} onClick={() => startPlace(r)}>
                <img src={buildingArtwork(r.f, r.level)} alt={r.name} />
                <span className="n">+{r.remaining}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="row-list">
            {filteredOnMap.map((r) => (
              <button key={r.f} className="row" onClick={() => { S().select(selectAllOfFamily(doc, r.f)); useStore.setState({ editTool: "select" }); S().collapseMobilePanel(); }}>
                <Art className="art" src={buildingArtwork(r.f, r.level)} size={40} />
                <div><strong>{r.name}</strong><span className="sub">Tap to select all</span></div>
                <span className={"pill " + (r.max && r.have < r.max ? "gold" : r.max && r.have > r.max ? "red" : "")}>{r.have}{r.max ? ` / ${r.max}` : ""}</span>
              </button>
            ))}
            {filteredOnMap.length === 0 && <div className="inset muted">No matching buildings on the map.</div>}
          </div>
        )}
      </Section>
    </div>
  );
}
