import { useEffect, useState } from "react";
import { api } from "../api";
import { ConfirmButton, Switch, useMe, useRun } from "../ui";
import { RestrictionsFields, type RestrictionsValue } from "../components/RestrictionsFields";
import { restrictionsFrom } from "../../shared/restrictions";
import type { CampaignRow, ListRow, SettingsShape, TeamMember, TemplateRow } from "../../shared/types";

interface Draft {
  name: string;
  listIds: number[];
  templateIds: number[];
  agentIds: number[];
  dailyTarget: number;
  areaCode: string;
  // Evergreen: re-text No Response, went quiet and Not interested by itself when their gap has passed.
  repeat: boolean;
}

function Picker<T extends { id: number }>({ items, selected, onChange, label }: { items: T[]; selected: number[]; onChange: (ids: number[]) => void; label: (t: T) => React.ReactNode }) {
  return (
    <div className="row">
      {items.map((t) => (
        <label key={t.id} className={"check" + (selected.includes(t.id) ? " on" : "")}>
          <input type="checkbox" checked={selected.includes(t.id)} onChange={(e) => onChange(e.target.checked ? [...selected, t.id] : selected.filter((x) => x !== t.id))} />
          {label(t)}
        </label>
      ))}
    </div>
  );
}

export function Campaigns() {
  const run = useRun();
  // A VA with the Campaigns switch runs campaigns; restrictions and deleting stay with admins.
  const admin = useMe().role === "admin";
  const [rows, setRows] = useState<CampaignRow[]>([]);
  const [lists, setLists] = useState<ListRow[]>([]);
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [users, setUsers] = useState<TeamMember[]>([]);
  const [cfg, setCfg] = useState<Partial<SettingsShape> | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  // Restrictions editor: Default follows Settings → Restrictions; Custom is this campaign's own copy.
  const [editing, setEditing] = useState<{ id: number; custom: boolean; form: RestrictionsValue } | null>(null);

  const reload = () => api.campaigns().then(setRows).catch(() => {});
  useEffect(() => {
    reload();
    api.lists().then(setLists).catch(() => {});
    api.templates("first_text").then((t) => setTemplates(t.filter((x) => x.active))).catch(() => {});
    api.team().then((u) => setUsers(u.filter((x) => x.active))).catch(() => {});
    (admin ? api.settings() : api.publicSettings()).then(setCfg).catch(() => {});
  }, []);

  const min = cfg?.minTemplatesPerCampaign ?? 5;
  const max = cfg?.maxTemplatesPerCampaign ?? 10;
  const agents = users.filter((u) => u.role === "agent");
  const free = lists.filter((l) => l.newContacts > 0 && !l.inCampaign);

  const start = () =>
    setDraft({
      name: "",
      listIds: [],
      templateIds: templates.slice(0, max).map((t) => t.id),
      agentIds: agents.map((a) => a.id),
      dailyTarget: cfg?.targetFirstTextsPerDay ?? 500,
      areaCode: "555",
      repeat: false,
    });

  const blocker = !draft
    ? null
    : !draft.name.trim()
      ? "Name it"
      : !draft.listIds.length
        ? "Choose a list"
        : draft.templateIds.length < min || draft.templateIds.length > max
          ? `Choose ${min} to ${max} templates`
          : !draft.agentIds.length
            ? "Choose a VA"
            : busy
              ? "Creating…"
              : null;

  const create = async () => {
    if (!draft) return;
    setBusy(true);
    const c = await run(() => api.createCampaign(draft));
    setBusy(false);
    if (c) {
      setDraft(null);
      reload();
      api.lists().then(setLists).catch(() => {});
    }
  };

  const patch = async (c: CampaignRow, body: Record<string, unknown>) => {
    if (await run(() => api.updateCampaign(c.id, body))) reload();
  };

  const openRules = (c: CampaignRow) => {
    if (!cfg || !admin) return;
    // An admin's cfg is the full settings.
    setEditing({ id: c.id, custom: Boolean(c.restrictions), form: { ...restrictionsFrom(cfg as SettingsShape), ...(c.restrictions ?? {}) } as RestrictionsValue });
  };

  const saveRules = async () => {
    if (!editing) return;
    const c = rows.find((r) => r.id === editing.id);
    if (!c) return;
    if (await run(() => api.updateCampaign(c.id, { restrictions: editing.custom ? editing.form : null }), editing.custom ? "Custom restrictions saved" : "Back to the default restrictions")) {
      setEditing(null);
      reload();
    }
  };

  return (
    <>
      <div className="page-head">
        <h1>Campaigns</h1>
        {draft ? (
          <div className="row">
            <button className="btn" onClick={() => setDraft(null)}>
              Cancel
            </button>
            <button className="btn primary" onClick={create} disabled={Boolean(blocker)}>
              {blocker ?? "Create campaign"}
            </button>
          </div>
        ) : (
          <button className="btn primary" onClick={start} disabled={lists.length === 0}>
            {lists.length === 0 ? "Import a list first" : "New campaign"}
          </button>
        )}
      </div>

      {draft && (
        <div className="card stack">
          <div className="grid">
            <label className="field" style={{ gridColumn: "span 2" }}>
              Name
              <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus />
            </label>
            <label className="field">
              First texts per day
              <input type="number" value={draft.dailyTarget} onChange={(e) => setDraft({ ...draft, dailyTarget: Number(e.target.value) })} />
            </label>
            <label className="field">
              Area code
              <input value={draft.areaCode} onChange={(e) => setDraft({ ...draft, areaCode: e.target.value })} />
            </label>
            <label className={"check" + (draft.repeat ? " on" : "")}>
              <input type="checkbox" checked={draft.repeat} onChange={(e) => setDraft({ ...draft, repeat: e.target.checked })} />
              Repeat automatically · re-text No Response, went quiet and Not interested when their gap has passed
            </label>
          </div>
          <div>
            <h2>Lists</h2>
            <Picker
              items={lists}
              selected={draft.listIds}
              onChange={(listIds) => setDraft({ ...draft, listIds })}
              label={(l) => (
                <>
                  {l.name} <span className="muted">({l.newContacts} new{l.inCampaign ? `, in ${l.inCampaign}` : ""})</span>
                </>
              )}
            />
            {free.length === 0 && <div className="muted small">Every list is already in a campaign</div>}
          </div>
          <div>
            <h2>
              First-text templates · {draft.templateIds.length} of {min}–{max}
            </h2>
            <Picker
              items={templates}
              selected={draft.templateIds}
              onChange={(templateIds) => setDraft({ ...draft, templateIds })}
              label={(t) => (
                <>
                  {t.name} {t.simOnly && <span className="badge warn">practice</span>}
                </>
              )}
            />
          </div>
          <div>
            <h2>VAs</h2>
            <Picker items={users} selected={draft.agentIds} onChange={(agentIds) => setDraft({ ...draft, agentIds })} label={(u) => u.firstName || u.name} />
          </div>
        </div>
      )}

      {editing && (
        <div className="card stack">
          <div className="row between">
            <h2>Restrictions · {rows.find((r) => r.id === editing.id)?.name}</h2>
            <div className="row">
              <button className={"btn" + (!editing.custom ? " primary" : "")} onClick={() => setEditing({ ...editing, custom: false })}>
                Default · as in Settings
              </button>
              <button className={"btn" + (editing.custom ? " primary" : "")} onClick={() => setEditing({ ...editing, custom: true })}>
                Custom · this campaign only
              </button>
            </div>
          </div>
          {editing.custom && <RestrictionsFields value={editing.form} onChange={(form) => setEditing({ ...editing, form })} />}
          <div className="row">
            <button className="btn primary" onClick={saveRules}>
              Save
            </button>
            <button className="btn" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="card">
        {rows.length === 0 ? (
          <div className="empty">No campaigns</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Lists</th>
                  <th>VAs</th>
                  <th>Sent</th>
                  <th>Left</th>
                  <th>Today</th>
                  <th>Days left</th>
                  <th>Status</th>
                  <th>Repeat</th>
                  <th>Restrictions</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <strong>{c.name}</strong> {c.practice && <span className="badge muted">practice</span>}
                      {c.problems.map((p) => (
                        <div key={p}>
                          <span className="badge danger">{p}</span>
                        </div>
                      ))}
                    </td>
                    <td className="muted">
                      {c.lists.join(", ")}
                      {lists.some((l) => !c.lists.includes(l.name)) && (
                        <select
                          value=""
                          onChange={async (e) => {
                            if (e.target.value && (await run(() => api.addCampaignLists(c.id, [Number(e.target.value)]), "List added"))) reload();
                          }}
                        >
                          <option value="">+ list</option>
                          {lists
                            .filter((l) => !c.lists.includes(l.name))
                            .map((l) => (
                              <option key={l.id} value={l.id}>
                                {l.name}
                              </option>
                            ))}
                        </select>
                      )}
                    </td>
                    <td className="muted">{c.agents.join(", ") || "—"}</td>
                    <td>
                      {c.sent} / {c.total}
                      {c.waiting > 0 && <span className="muted"> · {c.waiting} waiting for the repeat gap</span>}
                      {c.suppressed + c.skipped > 0 && <span className="muted"> · {c.suppressed + c.skipped} not textable</span>}
                    </td>
                    <td>{c.pending}</td>
                    <td>
                      {c.sentToday} / {c.dailyTarget}
                    </td>
                    <td>{c.daysLeft ?? "—"}</td>
                    <td>
                      <span className={"badge " + (c.status === "active" ? "" : "muted")}>{c.status}</span>
                    </td>
                    <td>
                      <Switch checked={c.repeat} onChange={(v) => patch(c, { repeat: v })} />
                    </td>
                    <td>
                      <span className="row nowrap">
                        {c.restrictions ? <span className="badge warn">Custom</span> : <span className="badge muted">Default</span>}
                        {admin && (
                          <button className="btn small" onClick={() => openRules(c)} disabled={!cfg || editing?.id === c.id}>
                            Edit
                          </button>
                        )}
                      </span>
                    </td>
                    <td className="actions">
                      {c.status === "active" ? (
                        <button className="btn small" onClick={() => patch(c, { status: "paused" })}>
                          Pause
                        </button>
                      ) : (
                        <button className="btn small" onClick={() => patch(c, { status: "active" })}>
                          Resume
                        </button>
                      )}{" "}
                      {admin && (
                        <ConfirmButton
                          label="Delete"
                          confirm="Delete for sure?"
                          onConfirm={async () => {
                            if (await run(() => api.deleteCampaign(c.id), `${c.name} deleted`)) reload();
                          }}
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
