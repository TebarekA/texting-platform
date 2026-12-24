import { useEffect, useState } from "react";
import { api } from "../api";
import { Switch, Tabs, useRun, useToast, when } from "../ui";
import { countSegments } from "../../shared/sms";
import type { ScriptStep, TemplateCheck, TemplateRow, TemplateVersionRow } from "../../shared/types";

type Kind = "first_text" | "no_response_followup" | "quick_reply" | "conversation_followup";
const KINDS: { id: Kind; label: string }[] = [
  { id: "first_text", label: "First texts" },
  { id: "no_response_followup", label: "No-response follow-ups" },
  { id: "quick_reply", label: "Quick replies" },
  { id: "conversation_followup", label: "Nudges (went quiet)" },
];
const HINT: Record<Kind, string> = {
  first_text: "{first_name}  {opt_out}",
  no_response_followup: "{first_name}  {opt_out}",
  quick_reply: "{first_name}  {va_name}",
  conversation_followup: "{first_name}  {va_name}",
};

type Draft = { id: number | null; name: string; body: string; scriptStep: string; simOnly: boolean };

// The library every campaign draws from. Admins only. Every wording is kept as a version.
export function Templates() {
  const run = useRun();
  const [kind, setKind] = useState<Kind>("first_text");
  const [rows, setRows] = useState<TemplateRow[]>([]);
  const [steps, setSteps] = useState<ScriptStep[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [check, setCheck] = useState<TemplateCheck | null>(null);
  const [history, setHistory] = useState<TemplateVersionRow[]>([]);
  const [busy, setBusy] = useState(false);
  // Pasted wording (the previous tool's templates, or any), one per line or paragraph.
  const [paste, setPaste] = useState<string | null>(null);
  const toast = useToast();

  const reload = () => api.templates().then(setRows).catch(() => {});
  useEffect(() => {
    reload();
    api.publicSettings().then((s) => setSteps(s.scriptSteps ?? [])).catch(() => {});
  }, []);

  useEffect(() => {
    if (!draft) return;
    const t = setTimeout(() => api.templateCheck(draft.body, kind).then(setCheck).catch(() => setCheck(null)), 250);
    return () => clearTimeout(t);
  }, [draft?.body, kind]);

  const edit = (t: TemplateRow) => {
    setDraft({ id: t.id, name: t.name, body: t.body, scriptStep: t.scriptStep ?? "", simOnly: t.simOnly });
    api.templateHistory(t.id).then(setHistory).catch(() => setHistory([]));
  };

  const close = () => {
    setDraft(null);
    setCheck(null);
    setHistory([]);
  };

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    const body = { name: draft.name, body: draft.body, scriptStep: kind === "quick_reply" ? draft.scriptStep || null : null, simOnly: draft.simOnly };
    const r = await run(() => (draft.id == null ? api.createTemplate({ ...body, kind }) : api.updateTemplate(draft.id, body)), "Template saved");
    setBusy(false);
    if (r) {
      close();
      reload();
    }
  };

  const shown = rows.filter((r) => r.kind === kind);
  const usable = shown.filter((r) => r.active && !r.simOnly).length;

  return (
    <>
      <div className="page-head">
        <h1>Templates</h1>
        <div className="row">
          <button className="btn" onClick={() => setPaste("")} disabled={paste !== null || Boolean(draft)}>
            Paste templates
          </button>
          <button className="btn primary" onClick={() => setDraft({ id: null, name: "", body: "", scriptStep: steps[0]?.id ?? "", simOnly: false })} disabled={Boolean(draft)}>
            New template
          </button>
        </div>
      </div>
      {paste !== null && (
        <div className="card stack">
          <h2>Paste {KINDS.find((k) => k.id === kind)?.label.toLowerCase()} · one per line or paragraph · saved as real wording</h2>
          <textarea value={paste} onChange={(e) => setPaste(e.target.value)} rows={10} autoFocus />
          <div className="row">
            <button
              className="btn primary"
              disabled={!paste.trim() || busy}
              onClick={async () => {
                setBusy(true);
                const r = await run(() => api.importTemplates(kind, paste));
                setBusy(false);
                if (r) {
                  toast({ text: `${r.added} added${r.skipped.length ? `, ${r.skipped.length} skipped: ${r.skipped.map((s) => s.reason).join("; ")}` : ""}`, error: r.added === 0 });
                  if (r.added) {
                    setPaste(null);
                    reload();
                  }
                }
              }}
            >
              Import
            </button>
            <button className="btn" onClick={() => setPaste(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      <Tabs
        value={kind}
        onChange={(k) => {
          setKind(k);
          close();
        }}
        options={KINDS.map((k) => ({ id: k.id, label: `${k.label} (${rows.filter((r) => r.kind === k.id && r.active).length})` }))}
      />

      {draft && (
        <div className="card stack">
          <div className="row">
            <label className="field grow">
              Name
              <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus />
            </label>
            {kind === "quick_reply" && (
              <label className="field">
                Script step
                <select value={draft.scriptStep} onChange={(e) => setDraft({ ...draft, scriptStep: e.target.value })}>
                  {steps.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <label className="field">
            Text
            <textarea value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
          </label>
          <div className="row">
            <span className="muted mono small">{HINT[kind]}</span>
            {check && (
              <span className="muted">
                {check.chars} characters · {check.segments} segment{check.segments === 1 ? "" : "s"}
              </span>
            )}
            {check?.errors.map((e) => (
              <span key={e} className="badge danger">
                {e}
              </span>
            ))}
            {check?.warnings.map((w) => (
              <span key={w} className="badge warn">
                {w}
              </span>
            ))}
          </div>
          <div className="row between">
            <div className="row">
              <button className="btn primary" onClick={save} disabled={busy || !check?.ok || !draft.name.trim()}>
                {!draft.name.trim() ? "Name it" : check && !check.ok ? check.errors[0] : "Save template"}
              </button>
              <button className="btn" onClick={close}>
                Cancel
              </button>
            </div>
            {kind !== "quick_reply" && <Switch label="Practice wording (Simulation only)" checked={draft.simOnly} onChange={(v) => setDraft({ ...draft, simOnly: v })} />}
          </div>
          {history.length > 1 && (
            <div>
              <h2>Earlier versions</h2>
              <table>
                <tbody>
                  {history.slice(1).map((h) => (
                    <tr key={h.version}>
                      <td className="muted small">v{h.version}</td>
                      <td>{h.body}</td>
                      <td className="muted small">
                        {h.editedBy} · {when(h.at)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div className="card">
        {kind !== "quick_reply" && shown.length > 0 && usable === 0 && <div className="badge warn" style={{ marginBottom: 12 }}>Only practice wording here. Add real templates before live texts.</div>}
        {shown.length === 0 ? (
          <div className="empty">None yet</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                {kind === "quick_reply" && <th>Step</th>}
                <th>Text</th>
                <th>Segments</th>
                <th>Version</th>
                <th>Active</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((t) => (
                <tr key={t.id} className="click" onClick={() => edit(t)}>
                  <td>
                    {t.name} {t.simOnly && <span className="badge warn">practice</span>}
                  </td>
                  {kind === "quick_reply" && <td className="muted">{steps.find((s) => s.id === t.scriptStep)?.label ?? "—"}</td>}
                  <td>{t.body}</td>
                  <td>{countSegments(t.body).segments}</td>
                  <td className="muted">v{t.version}</td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <Switch
                      checked={t.active}
                      onChange={async (v) => {
                        if (await run(() => api.updateTemplate(t.id, { active: v }))) reload();
                      }}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
