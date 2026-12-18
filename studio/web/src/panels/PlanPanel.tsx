import { buildingArtwork } from "../map/kit";
import catalog, { type ArmyGroup, type TroopSection } from "virtual:studio-army-catalog";
import { useShallow } from "zustand/react/shallow";
import { CircleX, Eraser, EyeOff, Film, Link2, Pause, Pencil, Play, Plus, Sparkles, Trash2, Wand2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Approach, ArmyRecipe, SavedArmy } from "../api";
import { deleteArmy, importArmyLink, loadIdeas, presetArmies } from "../actions";
import { ART, ART_ROOT, display, iconFor, slugify } from "../assets";
import { hasStandaloneEquipmentPreview, isDirectionalEquipment, orderedSteps, type Plan, type PlanItem } from "../plan";
import { ideaItems } from "../idea";
import { S, useStore, canEdit } from "../store";
import { currentImpact, playbackDuration, requestRender, transient } from "../map/view";
import { spellIconUrl } from "../map/render";
import { Art, Section, Spinner } from "../ui/common";

const uid = () => Math.random().toString(36).slice(2, 10);

export type HeroRow = { name: string; pet?: string; equipment: string[] };
export function heroes(r: ArmyRecipe): HeroRow[] {
  return (r.heroes as unknown[]).map((h) => Array.isArray(h) ? { name: h[0], pet: h[1], equipment: (h[2] || []).filter(Boolean) } : { name: (h as HeroRow).name, pet: (h as HeroRow).pet, equipment: ((h as HeroRow).equipment || []).filter(Boolean) });
}
const placementsByKey = new Map(catalog.map((entry) => [entry.group + "/" + entry.slug, entry]));
export function planningPiece(group: ArmyGroup, name: string) {
  const key = group + "/" + slugify(name);
  return placementsByKey.get(key) || (group === "spells" ? placementsByKey.get(key + "_spell") : undefined);
}

/** Count placed units, spells, heroes, sieges, and equipment across all steps in the current plan. */
export function countPlacedArmyItems(plan: Plan): Map<string, number> {
  const used = new Map<string, number>();
  for (const item of Object.values(plan.items)) {
    if (item.kind === "unit") {
      const key = "unit:" + slugify(item.name);
      used.set(key, (used.get(key) || 0) + (item.count || 1));
    } else if (item.kind === "spell") {
      const qty = item.count || 1;
      const slugKey = "spell:" + item.slug;
      const nameKey = "spell:" + slugify(item.name);
      used.set(slugKey, (used.get(slugKey) || 0) + qty);
      if (nameKey !== slugKey) used.set(nameKey, (used.get(nameKey) || 0) + qty);
    }
  }
  return used;
}

export function placedCountForEntry(used: Map<string, number>, entry: { group: ArmyGroup; slug: string; name: string }): number {
  if (entry.group === "spells" || entry.group === "equipment") {
    return used.get("spell:" + entry.slug) ?? used.get("spell:" + slugify(entry.name)) ?? 0;
  }
  return used.get("unit:" + slugify(entry.name)) ?? 0;
}

function ArmyStrip({ army }: { army: SavedArmy }) {
  const placing = useStore((s) => s.placing);
  const spells = useStore((s) => s.spells);
  const plan = useStore((s) => s.plan);
  const used = useMemo(() => countPlacedArmyItems(plan), [plan]);
  const r = army.recipe;
  const place = (p: NonNullable<typeof placing>) => {
    const next = placing && placing.name === p.name ? null : p;
    useStore.setState({ placing: next, selectedItem: null, planTool: "move" });
    if (next) S().collapseMobilePanel();
  };
  const pieces = [
    ...heroes(r).map((h) => ({ entry: planningPiece("heroes", h.name), total: 1 })),
    ...r.sieges.map((name) => ({ entry: planningPiece("troops", name), total: 1 })),
    ...Object.entries(r.troops).map(([name, count]) => ({ entry: planningPiece("troops", name), total: count })),
    ...Object.entries(r.spells).map(([name, count]) => ({ entry: planningPiece("spells", name), total: count })),
    ...heroes(r).flatMap((h) => h.equipment).map((name) => ({ entry: planningPiece("equipment", name), total: 1 })).filter(({ entry }) =>
      entry && (hasStandaloneEquipmentPreview(entry.slug) || spells.some((spell) => spell.slug === entry.slug && spell.damage.type !== "none"))),
  ];
  return (
    <div className="icon-strip">
      {pieces.map(({ entry, total }) => {
        if (!entry) return null;
        const art = ART_ROOT + "/" + entry.art;
        const { name, slug, group } = entry;
        const placed = placedCountForEntry(used, entry);
        const remaining = Math.max(0, total - placed);
        const depleted = remaining === 0;
        return (
          <button key={group + slug} className={"unit" + (depleted ? " is-used" : "")} aria-pressed={placing?.name === name}
            title={placed > 0 ? `${name} (${remaining} of ${total} left)` : name}
            onClick={() => place(group === "spells" || group === "equipment" ? { kind: "spell", name, slug } : { kind: "unit", name, art })}>
            <img src={art} alt={name} />
            {(total > 1 || depleted) && <span className="n">{depleted && total === 1 ? "✓" : remaining}</span>}
          </button>
        );
      })}
    </div>
  );
}

export const QUICK = ["fireball", "freeze_spell", "overgrowth_spell", "invisibility_spell", "earthquake_spell", "lightning_spell", "giant_arrow", "rocket_backpack", "spiky_ball", "seeking_shield", "flame_blower", "revenge_deck"];
export const entryArt = (item: PlanItem) => item.kind === "spell" ? spellIconUrl(item.slug) : item.kind === "unit" ? item.art : null;

export const TROOP_SECTIONS: { id: TroopSection; label: string }[] = [
  { id: "normal", label: "Normal" }, { id: "squads", label: "Squads" },
  { id: "sieges", label: "Sieges" }, { id: "super", label: "Super" },
];

function PlanningPalette() {
  const [group, setGroup] = useState("quick");
  const [troopSection, setTroopSection] = useState<TroopSection>("normal");
  const [query, setQuery] = useState("");
  const placing = useStore((s) => s.placing);
  const spells = useStore((s) => s.spells);
  const shown = group === "quick" && !query
    ? QUICK.flatMap((slug) => planningPiece("spells", slug) || planningPiece("equipment", slug) || [])
    : catalog.filter((entry) => (group === "quick" || entry.group === group)
      && (group !== "troops" || entry.troopSection === troopSection)
      && entry.name.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <Section title="Place on the map">
      <div className="grid-2">
        <input className="input" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search planning pieces" placeholder="Search army items…" />
        <select className="input" value={group} onChange={(e) => setGroup(e.target.value)} aria-label="Army item type">
          <option value="quick">Quick picks</option><option value="troops">Troops</option><option value="spells">Spells</option>
          <option value="heroes">Heroes</option><option value="pets">Pets</option><option value="equipment">Equipment</option>
        </select>
      </div>
      {group === "troops" && <div className="segmented" role="group" aria-label="Troop section">
        {TROOP_SECTIONS.map(({ id, label }) => (
          <button key={id} type="button" aria-pressed={troopSection === id} onClick={() => setTroopSection(id)}>{label}</button>
        ))}
      </div>}
      <div className="icon-strip palette-items">
        {shown.map((entry) => {
          const art = ART_ROOT + "/" + entry.art;
          const active = placing?.name === entry.name;
          const area = entry.group === "spells" || hasStandaloneEquipmentPreview(entry.slug) || spells.some((spell) => spell.slug === entry.slug && spell.kind === "equipment");
          return <button type="button" key={entry.group + entry.slug} className="unit" title={entry.name} aria-pressed={active}
            onClick={() => {
              useStore.setState({ placing: active ? null : area ? { kind: "spell", slug: entry.slug, name: entry.name } : { kind: "unit", name: entry.name, art },
                selectedItem: null, planTool: "move" });
              if (!active) S().collapseMobilePanel();
            }}>
            <img src={art} alt={entry.name} loading="lazy" />
          </button>;
        })}
      </div>
      {!shown.length && <p className="muted small">No matching pieces in this section.</p>}
      {placing?.kind === "spell" && placing.slug === "giant_arrow"
        ? <p className="muted small">Place the Queen within attack range. Drag toward a building to line up the shot.</p>
        : placing?.kind === "spell" && isDirectionalEquipment(placing.slug)
        ? <p className="muted small">Drag from the activation point to aim. Release to place.</p>
        : placing?.kind === "spell" && placing.slug === "seeking_shield"
          ? <p className="muted small">Move the pointer or drag on the map to preview the shield’s bounces.</p>
          : placing?.kind === "spell" && placing.slug === "revenge_deck"
            ? <p className="muted small">Place the Duke to see which defenses can hit him and receive a counter.</p>
            : placing && <p className="muted small">Tap the map to place {placing.name}.</p>}
    </Section>
  );
}

export function PlanPanel({ onExport }: { onExport: () => void }) {
  const plan = useStore((s) => s.plan);
  const activeStep = useStore((s) => s.activeStep);
  const armies = useStore((s) => s.armies);
  const armyId = useStore((s) => s.armyId);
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
  const defeatedDefenders = useMemo(() => doc?.buildings.filter((b) => b.defender && impact?.defenderDead.has(b.uid)) || [], [doc, impact]);
  const damaged = impact ? impact.damage.size - impact.destroyed.size : 0;
  const damagedDefenders = impact ? impact.defenderDamage.size - impact.defenderDead.size : 0;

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

  return (
    <div>
      <Section title="Attack sections" action={
        <div style={{ display: "flex", gap: 6 }}>
          <button className="btn small" onClick={play} disabled={!totalItems}>{playback && playback.pausedAt === undefined ? <Pause size={15} /> : <Play size={15} />}{playback && playback.pausedAt === undefined ? "Stop" : "Play"}</button>
          <button className="btn small" onClick={onExport} disabled={!totalItems}><Film size={15} />Export</button>
        </div>
      }>
        <div className="phase-list">
          {steps.map((section) => {
            const contents = phases.get(section.id) || [];
            const icons = [...new Set(contents.map(entryArt).filter(Boolean))].slice(0, 6) as string[];
            const destroyCount = contents.filter((item) => item.kind === "destroy").length;
            return <button key={section.id} className="phase-row" aria-pressed={section.id === activeStep}
              onClick={() => useStore.setState({ activeStep: section.id, playback: null })}>
              <span><strong>{section.title}</strong><small>{contents.length ? contents.length + " placements and marks" : "Empty section"}</small></span>
              <span className="phase-icons">{icons.map((src) => <img key={src} src={src} alt="" />)}
                {destroyCount > 0 && <span className="phase-destroy-pill" title={`${destroyCount} marked destroyed`}><CircleX size={12} />{destroyCount}</span>}
                {contents.some((item) => item.kind === "arrow" || item.kind === "path") && <Art src={ART.plan} size={23} />}
              </span>
            </button>;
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
        {editable && <div className="grid-2">
          <button className="btn small" onClick={addStep}><Plus size={15} />Add attack section</button>
          {(steps.length > 1 || totalItems > 0) && (
            // Use inline two-tap confirmation instead of window.confirm, which Discord
            // Activity's sandboxed iframe silently blocks and evaluates as false.
            <button
              className={confirmClear ? "btn small primary" : "btn small ghost"}
              onClick={() => {
                if (!confirmClear) { setConfirmClear(true); return; }
                setConfirmClear(false);
                S().clearPlan();
                S().flash("Plan cleared");
              }}
            >
              <Eraser size={15} />{confirmClear ? "Confirm clear" : "Clear plan"}
            </button>
          )}
        </div>}
        {editable && (renaming && currentStep ? (
          <form style={{ display: "flex", gap: 6 }} onSubmit={(e) => { e.preventDefault(); commitRename(); }}>
            <input className="input" autoFocus maxLength={30} value={stepDraft} onChange={(e) => setStepDraft(e.target.value)} placeholder="Step name" />
            <button className="btn small primary" type="submit">Save</button>
          </form>
        ) : (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <span className="muted small">{stepItems.length ? `${stepItems.length} item${stepItems.length === 1 ? "" : "s"} in this section` : "Draw arrows or drop troops and spells."}</span>
            <div style={{ display: "flex", gap: 2 }}>
              <button className="icon-btn" aria-label="Rename step" title="Rename step" onClick={() => { if (currentStep) { setStepDraft(currentStep.title); setRenaming(true); } }}><Pencil size={15} /></button>
              {stepItems.length > 0 && <button className="icon-btn" aria-label="Clear step" title="Clear items in this step" onClick={() => S().clearStep(activeStep)}><Eraser size={15} /></button>}
              {steps.length > 1 && <button className="icon-btn" aria-label="Delete step" title="Delete step" onClick={() => S().removeStep(activeStep)}><Trash2 size={15} /></button>}
            </div>
          </div>
        ))}
        {totalItems > 0 && (
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span className="muted small" style={{ whiteSpace: "nowrap" }}>Timeline</span>
            <input type="range" style={{ flex: 1 }} min={0} max={playbackDuration()} step={0.05}
              value={playback ? (playback.pausedAt ?? Math.min(playback.duration, (performance.now() - playback.started) / 1000)) : playbackDuration()}
              aria-label="Scrub plan timeline" onChange={(e) => scrub(Number(e.target.value))} />
            {playback && <button className="btn small ghost" onClick={() => useStore.setState({ playback: null })}>Live</button>}
          </div>
        )}
      </Section>

      {impact && (impact.damage.size > 0 || impact.defenderDamage.size > 0 || impact.destroyedWalls.size > 0 || impact.statuses.size > 0 || impact.defenderStatuses.size > 0) && (
        <Section title="Spell impact">
          <div className="inset">
            {destroyed.length ? (
              <>
                <strong style={{ color: "#ff9b90" }}>Takes out {destroyed.length}</strong>
                <div className="icon-strip" style={{ marginTop: 8 }}>{destroyed.slice(0, 10).map((b) => <span key={b.uid} className="unit" title={display(b.family)}><img src={buildingArtwork(b.family, b.level, b.attributes.mode?.value)} alt={display(b.family)} /></span>)}</div>
              </>
            ) : defeatedDefenders.length ? null : <strong>Nothing destroyed yet</strong>}
            {defeatedDefenders.length > 0 && (
              <p className="small" style={{ color: "#ff9b90", marginTop: destroyed.length ? 8 : 0 }}>
                Defeats {defeatedDefenders.map((b) => b.defender!.name).join(", ")}
              </p>
            )}
            {impact.destroyedWalls.size > 0 && <p className="small">{impact.destroyedWalls.size} wall tiles destroyed</p>}
            {(impact.statuses.size > 0 || impact.defenderStatuses.size > 0) && <p className="small">{new Set([...impact.statuses.keys(), ...impact.defenderStatuses.keys()]).size} targets frozen, hidden or overgrown</p>}
            {(damaged > 0 || damagedDefenders > 0) && (
              <p className="muted small" style={{ marginTop: 6 }}>
                {[
                  damaged > 0 ? `${damaged} ${damaged === 1 ? "building" : "buildings"} damaged` : "",
                  damagedDefenders > 0 ? `${damagedDefenders} ${damagedDefenders === 1 ? "defender" : "defenders"} damaged` : "",
                ].filter(Boolean).join(" · ")}. Bars show remaining health.
              </p>
            )}
          </div>
          <p className="muted small">Estimate from spell damage, building hitpoints, and defender hitpoints.</p>
        </Section>
      )}

      {editable && <PlanningPalette />}
      <Section title="Army">
        <div className="steps">
          {allArmies.map((a) => (
            <button key={a.id} className="step-chip" aria-pressed={a.id === armyId} onClick={() => useStore.setState({ armyId: a.id === armyId ? null : a.id, ideas: null, activeIdea: null })}>
              {heroes(a.recipe)[0] ? <Art src={iconFor(heroes(a.recipe)[0].name, "hero")} size={20} /> : null}{a.name}
            </button>
          ))}
        </div>
        {army && editable && (
          <>
            <ArmyStrip army={army} />
            {army.link && <button className="btn small ghost" onClick={() => deleteArmy(army.id)}><Trash2 size={14} />Remove saved army</button>}
          </>
        )}
        <div style={{ display: "flex", gap: 6 }}>
          <input className="input" placeholder="Paste a Clash army link" value={link} onChange={(e) => setLink(e.target.value)} inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          <button className="btn" onClick={doImport} disabled={!link.trim() || linkBusy}>{linkBusy ? <Spinner /> : <Link2 size={16} />}Save</button>
        </div>
        {linkErr && <p className="small" style={{ color: "#ffb4ab" }}>{linkErr}</p>}
      </Section>

      <Section title="Suggested approaches" action={
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {scan?.battle_modes?.length ? (
            <span className="pill">{scan.battle_modes.find((m) => m.id === battleMode)?.label.split(" · ")[0] || "Normal"}</span>
          ) : null}
          <button className="btn small gold" onClick={() => loadIdeas()} disabled={ideasState === "loading"}>{ideasState === "loading" ? <Spinner /> : <Sparkles size={15} />}{ideas ? "Refresh" : "Find"}</button>
        </div>
      }>
        {ideasState === "loading" && <div className="inset muted">Testing openings against this base{army ? ` with ${army.name}` : ""}…</div>}
        {ideasState === "error" && <div className="inset" style={{ color: "#ffb4ab" }}>{ideasError}</div>}
        {!ideas && ideasState === "idle" && <p className="muted small">{army ? `Finds openings ${army.name} can actually run on this base.` : "Pick an army to get approaches it can execute, or find general weak spots."}</p>}
        {ideas && ideas.length === 0 && <div className="empty">No distinct openings found for this army.</div>}
        {ideas?.map((idea, i) => (
          <IdeaCard key={i} idea={idea} active={activeIdea === i}
            onHover={(on) => { transient.hoverIdea = on ? i : null; requestRender(); }}
            onPick={() => useStore.setState({ activeIdea: activeIdea === i ? null : i })} />
        ))}
      </Section>
    </div>
  );
}

export function IdeaCard({ idea, active, onPick, onHover }: { idea: Approach; active: boolean; onPick: () => void; onHover: (on: boolean) => void }) {
  const icons = (idea.requires || []).slice(0, 4).map((r) => iconFor(r)).filter(Boolean) as string[];
  return (
    <div className="idea" aria-pressed={active} role="button" tabIndex={0}
      onClick={onPick} onMouseEnter={() => onHover(true)} onMouseLeave={() => onHover(false)}
      onKeyDown={(e) => e.key === "Enter" && onPick()}>
      <div className="idea-top">
        <span className="icons">{icons.map((s, i) => <img key={i} src={s} alt="" />)}</span>
        <strong>{idea.name}</strong>
        {idea.side && <span className="pill">{idea.side}</span>}
      </div>
      {idea.score !== undefined && <div className="meter"><i style={{ width: `${Math.min(100, Math.max(4, idea.score * 100))}%` }} /></div>}
      <span className="small" style={{ color: "var(--fg-2)" }}>{idea.why || idea.value}</span>
      {active && (
        <>
          <span className="small muted">{idea.detail}</span>
          <button className="btn small gold" onClick={(e) => { e.stopPropagation(); applyIdea(idea); }}><Wand2 size={14} />Add to plan as a step</button>
        </>
      )}
    </div>
  );
}

export function applyIdea(idea: Approach) {
  const st = S();
  if (!canEdit(st)) return;
  const steps = orderedSteps(st.plan);
  const stepId = uid();
  st.setStep({ id: stepId, title: idea.name.slice(0, 30), order: Math.max(...steps.map((s) => s.order)) + 1 });
  for (const item of ideaItems(idea, stepId, uid)) st.setPlanItem(item);
  useStore.setState({ activeStep: stepId, activeIdea: null });
  st.collapseMobilePanel();
  st.flash(`Added “${idea.name}” as step ${steps.length + 1}`, "ok");
}
