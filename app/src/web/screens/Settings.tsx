import { useEffect, useState } from "react";
import { api } from "../api";
import { ConfirmButton, Field, Num, Switch, Tabs, useRun, useToast } from "../ui";
import { formatPhone } from "../../shared/phone";
import { PERMISSIONS } from "../../shared/permissions";
import type { Activation, AuditRow, EmailPreview, EventRow, HealthResponse, NumberRow, OptOutSummary, ServerFacts, SettingsShape, UserRow } from "../../shared/types";

type Tab = "sending" | "restrictions" | "workflow" | "users" | "roles" | "handoff" | "activity";

const csv = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

// One row of the Restrictions tab: the rule (who enforces it, how the platform covers it),
// and the setting that controls it, if any. "per campaign" = a campaign set to Custom may carry its own value.
function Rule({ id, title, by, how, perCampaign, wide, children }: { id: string; title: string; by: string; how: string; perCampaign?: boolean; wide?: boolean; children?: React.ReactNode }) {
  return (
    <div style={{ padding: "10px 0", borderTop: "1px solid rgba(0,0,0,0.08)" }}>
      <div>
        <span className="badge muted">{id}</span> <strong>{title}</strong> {perCampaign && <span className="badge">per campaign</span>}
      </div>
      <div className="muted small">
        {by} · {how}
      </div>
      {children && (
        <div className={wide ? "grid wide" : "grid"} style={{ marginTop: 8 }}>
          {children}
        </div>
      )}
    </div>
  );
}

// One choice, three values. The current one is highlighted; a value that cannot be chosen says why.
const ACTIVATIONS: { id: Activation; label: string; note: string; done: string }[] = [
  { id: "simulation", label: "Simulation", note: "nothing is sent", done: "Simulation on" },
  { id: "testing", label: "Testing", note: "test phones only", done: "Testing: test phones only" },
  { id: "live", label: "Live", note: "real numbers", done: "Live" },
];

const lines = (s: string) =>
  s
    .split("\n")
    .map((x) => x.trim())
    .filter(Boolean);

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

function Users() {
  const run = useRun();
  const [rows, setRows] = useState<UserRow[]>([]);
  const [draft, setDraft] = useState<{ email: string; password: string; firstName: string; lastName: string; role: string; shiftStart: number; shiftEnd: number } | null>(null);
  const [pw, setPw] = useState<{ id: number; value: string } | null>(null);
  const load = () => api.users().then(setRows).catch(() => {});
  useEffect(() => {
    load();
  }, []);

  const patch = async (u: UserRow, body: Record<string, unknown>, done?: string) => {
    if (await run(() => api.updateUser(u.id, body), done)) load();
  };

  return (
    <div className="card stack">
      <div className="row between">
        <h2>Logins</h2>
        <button className="btn small" disabled={Boolean(draft)} onClick={() => setDraft({ email: "", password: "", firstName: "", lastName: "", role: "agent", shiftStart: 9, shiftEnd: 17 })}>
          New login
        </button>
      </div>
      {draft && (
        <div className="stack">
          <div className="grid">
            <Field label="First name" value={draft.firstName} onChange={(v) => setDraft({ ...draft, firstName: v })} autoFocus />
            <Field label="Last name" value={draft.lastName} onChange={(v) => setDraft({ ...draft, lastName: v })} />
            <Field label="Email" type="email" value={draft.email} onChange={(v) => setDraft({ ...draft, email: v })} />
            <Field label="Password (10+ characters)" type="text" value={draft.password} onChange={(v) => setDraft({ ...draft, password: v })} />
            <label className="field">
              Role
              <select value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value })}>
                <option value="agent">VA</option>
                <option value="admin">Admin</option>
              </select>
            </label>
            <Num label="Shift starts (hour)" value={draft.shiftStart} min={0} max={23} onChange={(v) => setDraft({ ...draft, shiftStart: v })} />
            <Num label="Shift ends (hour)" value={draft.shiftEnd} min={1} max={24} onChange={(v) => setDraft({ ...draft, shiftEnd: v })} />
          </div>
          <div className="row">
            <button
              className="btn primary"
              disabled={!draft.email || !draft.firstName || draft.password.length < 10}
              onClick={async () => {
                if (await run(() => api.createUser(draft), "Login created")) {
                  setDraft(null);
                  load();
                }
              }}
            >
              Create login
            </button>
            <button className="btn" onClick={() => setDraft(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Email</th>
            <th>Role</th>
            <th>Shift</th>
            <th>Active</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((u) => (
            <tr key={u.id}>
              <td>{u.name}</td>
              <td className="muted">{u.email}</td>
              <td>
                <select value={u.role} onChange={(e) => patch(u, { role: e.target.value })}>
                  <option value="agent">VA</option>
                  <option value="admin">Admin</option>
                </select>
              </td>
              <td>
                <span className="row nowrap">
                  <input className="tiny" type="number" value={u.shiftStart} min={0} max={23} onChange={(e) => patch(u, { shiftStart: Number(e.target.value) })} />
                  <span className="muted">to</span>
                  <input className="tiny" type="number" value={u.shiftEnd} min={1} max={24} onChange={(e) => patch(u, { shiftEnd: Number(e.target.value) })} />
                </span>
              </td>
              <td>
                <Switch checked={u.active} onChange={(v) => patch(u, { active: v })} />
              </td>
              <td className="actions">
                {pw?.id === u.id ? (
                  <span className="row nowrap">
                    <input placeholder="New password" value={pw.value} onChange={(e) => setPw({ id: u.id, value: e.target.value })} />
                    <button className="btn small" disabled={pw.value.length < 10} onClick={() => patch(u, { password: pw.value }, "Password changed").then(() => setPw(null))}>
                      Set
                    </button>
                  </span>
                ) : (
                  <button className="btn small" onClick={() => setPw({ id: u.id, value: "" })}>
                    New password
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// One row per VA login, one switch per access. A switch saves on the click; an admin login has every access and is not listed.
function RoleControl() {
  const run = useRun();
  const [rows, setRows] = useState<UserRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const load = () =>
    api
      .users()
      .then((u) => setRows(u.filter((x) => x.role === "agent")))
      .catch(() => {})
      .finally(() => setLoaded(true));
  useEffect(() => {
    load();
  }, []);

  const set = async (u: UserRow, key: string, on: boolean) => {
    setSaving(`${u.id}.${key}`);
    await run(() => api.updateUser(u.id, { permissions: { [key]: on } }), "Saved");
    await load();
    setSaving(null);
  };

  return (
    <div className="card stack">
      <h2>Role control</h2>
      {loaded && rows.length === 0 ? (
        <span className="muted">No VA logins yet</span>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>VA</th>
                {PERMISSIONS.map((p) => (
                  <th key={p.key}>{p.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((u) => (
                <tr key={u.id}>
                  <td>
                    {u.name} {!u.active && <span className="badge muted">Login off</span>}
                  </td>
                  {PERMISSIONS.map((p) => (
                    <td key={p.key}>
                      <Switch checked={Boolean(u.permissions?.[p.key])} disabled={saving === `${u.id}.${p.key}`} onChange={(v) => set(u, p.key, v)} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function Settings() {
  const toast = useToast();
  const run = useRun();
  const [tab, setTab] = useState<Tab>("sending");
  const [d, setD] = useState<SettingsShape | null>(null);
  const [numbers, setNumbers] = useState<NumberRow[]>([]);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [server, setServer] = useState<ServerFacts | null>(null);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [optOuts, setOptOuts] = useState<OptOutSummary | null>(null);
  const [emails, setEmails] = useState<{ weekly: EmailPreview; daily: EmailPreview } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [sim, setSim] = useState({ from: "", text: "" });
  const [holiday, setHoliday] = useState({ date: "", name: "" });

  const reload = async () => {
    const [s, n, h, sv] = await Promise.all([api.settings(), api.numbers(), api.health(), api.server()]);
    setD(s);
    setNumbers(n);
    setHealth(h);
    setServer(sv);
  };
  useEffect(() => {
    reload().catch((e) => toast({ text: e.message, error: true }));
  }, []);
  useEffect(() => {
    if (tab === "activity") {
      api.events(30).then(setEvents).catch(() => {});
      api.audit(60).then(setAudit).catch(() => {});
      api.optOuts().then(setOptOuts).catch(() => {});
    }
    if (tab === "handoff") Promise.all([api.weeklyEmail(), api.dailyEmail()]).then(([weekly, daily]) => setEmails({ weekly, daily })).catch(() => {});
  }, [tab]);

  if (!d) return null;
  const set = <K extends keyof SettingsShape>(k: K, v: SettingsShape[K]) => setD({ ...d, [k]: v });

  const save = async () => {
    setBusy("save");
    const s = await run(() => api.saveSettings(d), "Saved");
    setBusy(null);
    if (s) {
      setD(s);
      setHealth(await api.health());
    }
  };

  // The mode switches take effect at once: a forgotten Save here would fake or block real texts.
  const saveNow = async (patch: Partial<SettingsShape>, done: string) => {
    const s = await run(() => api.saveSettings(patch), done);
    if (s) {
      setD({ ...d, ...patch });
      setHealth(await api.health());
    }
  };

  const sync = async () => {
    setBusy("sync");
    const r = await run(() => api.syncNumbers());
    setBusy(null);
    if (r) {
      setNumbers(await api.numbers());
      toast({ text: `${r.total} numbers, ${r.eligible} can send` });
    }
  };

  const on = numbers.filter((n) => n.enabled);

  return (
    <>
      <div className="page-head">
        <h1>Settings</h1>
        {tab !== "users" && tab !== "roles" && tab !== "activity" && (
          <button className="btn primary" onClick={save} disabled={busy === "save"}>
            Save
          </button>
        )}
      </div>
      <Tabs
        value={tab}
        onChange={setTab}
        options={[
          { id: "sending", label: "Sending" },
          { id: "restrictions", label: "Restrictions" },
          { id: "workflow", label: "Workflow" },
          { id: "users", label: "Logins" },
          { id: "roles", label: "Role control" },
          { id: "handoff", label: "Hand-off and email" },
          { id: "activity", label: "Activity" },
        ]}
      />

      {tab === "sending" && (
        <>
          <div className="card stack">
            <h2>Activation status</h2>
            <div className="row">
              {ACTIVATIONS.map((a) => {
                const why =
                  a.id !== "simulation" && health && !health.hasApiKey ? "no Telnyx key on the server" : a.id === "testing" && server && !server.testPhones ? "no test phones on the server" : null;
                const label = `${a.label} · ${why ?? a.note}`;
                if (d.activation === a.id)
                  return (
                    <button key={a.id} className="btn primary">
                      {label}
                    </button>
                  );
                if (why)
                  return (
                    <button key={a.id} className="btn" disabled>
                      {label}
                    </button>
                  );
                if (a.id === "live") return <ConfirmButton key={a.id} className="btn" label={label} confirm="Live for sure?" onConfirm={() => saveNow({ activation: "live" }, a.done)} />;
                return (
                  <button key={a.id} className="btn" onClick={() => saveNow({ activation: a.id }, a.done)}>
                    {label}
                  </button>
                );
              })}
            </div>
            {health && (
              <span className="muted">
                Telnyx {health.mode === "live" ? "live" : "simulated"} · {server?.testPhones ?? 0} test phone{server?.testPhones === 1 ? "" : "s"} · signature check {health.signatureCheck ? "on" : "off"} · logins via {health.auth}
              </span>
            )}
            {server?.webhooks.map((p) => (
              <span key={p.id} className="muted">
                Replies to {p.name}: {p.ok ? "arrive at this server" : p.webhookUrl ? `go to ${hostOf(p.webhookUrl)}` : "go nowhere"}
                {!p.ok && server.publicUrl ? " · set on the next switch to Testing or Live" : ""}
              </span>
            ))}
            {server && health?.hasApiKey && !server.publicUrl && <span className="muted">No public address for this server (PUBLIC_URL), so the webhook is not set from here</span>}
          </div>

          <div className="card">
            <div className="row between" style={{ marginBottom: 12 }}>
              <h2 style={{ margin: 0 }}>
                Numbers · {on.length} of {numbers.length} can send
              </h2>
              <button className="btn small" onClick={sync} disabled={busy === "sync"}>
                {busy === "sync" ? "Syncing…" : "Sync from Telnyx"}
              </button>
            </div>
            <div className="row" style={{ marginBottom: 12 }}>
              <Field label="Forward calls to (US number)" value={d.callForwardTo} onChange={(v) => set("callForwardTo", v)} placeholder="(555) 555-0100" />
              <button className="btn small" onClick={() => saveNow({ callForwardTo: d.callForwardTo }, d.callForwardTo.trim() ? "Calls forward" : "Call forwarding off")}>
                Apply to every number that can send
              </button>
            </div>
            {numbers.length === 0 ? (
              <div className="empty">No numbers yet</div>
            ) : (
              <div className="scroll-y">
                <table>
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Profile</th>
                      <th>Campaign</th>
                      <th>Today</th>
                      <th>Sending</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...numbers]
                      .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.phone.localeCompare(b.phone))
                      .map((n) => (
                        <tr key={n.id}>
                          <td className="mono">{formatPhone(n.phone)}</td>
                          <td>{n.profileName ?? <span className="muted">none</span>}</td>
                          <td>{n.campaignTcrId ? `${n.campaignTcrId} ${n.campaignStatus ?? ""}` : <span className="muted">none</span>}</td>
                          <td>
                            {n.sentToday} / {n.dailyCap}
                          </td>
                          <td>
                            {n.pausedReason?.startsWith("not eligible") ? (
                              <span className="badge muted">{n.pausedReason.replace("not eligible: ", "")}</span>
                            ) : (
                              <span className="row nowrap">
                                <Switch
                                  checked={n.enabled}
                                  onChange={async (v) => {
                                    if (await run(() => api.setNumberEnabled(n.id, v))) setNumbers(await api.numbers());
                                  }}
                                />
                                {!n.enabled && n.pausedReason && <span className="badge warn">{n.pausedReason}</span>}
                              </span>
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
      )}

      {tab === "restrictions" && (
        <>
          <div className="card stack">
            <h2>Content of every text</h2>
            <Rule id="C1" title="Tell people how to opt out" by="Carriers (10DLC registration)" how="A first text or no-response follow-up without one of these lines is refused, edited or not" perCampaign wide>
              <label className="field">
                Opt-out lines, one per line, used in turn
                <textarea value={d.optOutLines.join("\n")} onChange={(e) => set("optOutLines", lines(e.target.value))} />
              </label>
            </Rule>
            <Rule id="C2" title="No company name in any text" by="Company practice" how="Blocked in every text, VA replies included" perCampaign wide>
              <label className="field">
                Company names never allowed in a text
                <textarea value={d.companyNames.join("\n")} onChange={(e) => set("companyNames", lines(e.target.value))} />
              </label>
            </Rule>
            <Rule id="C5" title="No sales phrases" by="Carriers' content filters" how="A banned word blocks the template when saved and the text when clicked" perCampaign wide>
              <label className="field">
                Banned words, one per line
                <textarea value={d.bannedWords.join("\n")} onChange={(e) => set("bannedWords", lines(e.target.value))} />
              </label>
            </Rule>
            <Rule id="C8" title="Rotate several first texts" by="Carriers' spam filters" how="A campaign needs this many active first-text templates; they go out in turn, evenly" perCampaign>
              <Num label="Fewest per campaign" value={d.minTemplatesPerCampaign} min={1} onChange={(v) => set("minTemplatesPerCampaign", v)} />
              <Num label="Most per campaign" value={d.maxTemplatesPerCampaign} min={1} onChange={(v) => set("maxTemplatesPerCampaign", v)} />
            </Rule>
            <Rule id="C3" title="Texts match the registered 10DLC campaign" by="Carriers, through Telnyx" how="Not checked by the platform; the registration is accepted as it is" />
            <Rule id="C4" title="Nothing misleading" by="Law (FTC, Pennsylvania)" how="Wording is a human choice; no voicemail or letter openers unless one was sent" />
            <Rule id="C6" title="No links" by="Carriers (10DLC registration)" how="Any link or web address blocks the template and the click · always on" />
            <Rule id="C7" title="No phone numbers in the text" by="Carriers (10DLC registration)" how="Anything that reads as a phone number blocks the template and the click · always on" />
            <Rule id="C9" title="First texts say only the first name and the opt-out" by="Company practice" how="First-text and no-response templates accept {first_name} and {opt_out}, nothing else · always on" />
          </div>

          <div className="card stack">
            <h2>When texts may go out</h2>
            <Rule id="S1" title="Hours and days" by="Law (Pennsylvania Act 47): 9am–7pm Eastern, never Sundays or legal holidays" how="No text of any kind outside these hours, replies included; a campaign can be narrower, never wider" perCampaign>
              <Num label="Texts start (hour, 9 or later)" value={d.quietHoursStart} min={9} max={18} onChange={(v) => set("quietHoursStart", v)} />
              <Num label="Texts end (hour, 19 or earlier)" value={d.quietHoursEnd} min={10} max={19} onChange={(v) => set("quietHoursEnd", v)} />
            </Rule>
            <Rule id="S2" title="One click per text" by="Law (TCPA autodialer rule)" how="No send-all anywhere; every click is logged with the login · always on" />
            <Rule id="S3" title="Do Not Call lists" by="Law (FCC, Pennsylvania)" how="Not checked by the platform; lists arrive filtered; a do-not-call column in a file is honoured" />
            <Rule id="S8" title="Speed limits" by="Carriers (AT&T 240 a minute) · Telnyx (10 a second)" how="One click at a time cannot reach them; a slow-down from Telnyx waits and retries · always on" />
          </div>

          <div className="card stack">
            <h2>Opt-outs</h2>
            <Rule id="S4" title="Honour every opt-out, for good" by="Law (FCC) · carriers · Telnyx" how="STOP-type replies, AI-detected and VA-marked opt-outs, and anyone Telnyx refuses or blocks as opted out (found at the send and by the nightly check of Telnyx's records) all land on one permanent list, checked before every send, on every phone of the contact · always on" />
            <Rule id="S5" title="Every opt-out word" by="Law (FCC and Pennsylvania lists)" how="stop, quit, end, revoke, opt out, cancel, unsubscribe and STOPALL end texting the moment the reply arrives · always on" />
          </div>

          <div className="card stack">
            <h2>Numbers and volume · account-wide, the same for every campaign</h2>
            <Rule id="S6" title="Text only from registered numbers" by="Carriers · Telnyx" how="A number can send only if it is active, on one of the platform's profiles and on an approved 10DLC campaign">
              <Field label="Approved 10DLC campaigns, comma-separated" value={d.approvedCampaigns.join(", ")} onChange={(v) => set("approvedCampaigns", csv(v))} />
              <Field label="Platform messaging profile ids, comma-separated" value={d.platformProfileIds.join(", ")} onChange={(v) => set("platformProfileIds", csv(v))} />
            </Rule>
            <Rule id="S7" title="T-Mobile daily limit" by="Carrier (T-Mobile; 2,000 a day per campaign in Telnyx's data)" how="Sending stops for the day at the limit">
              <Num label="T-Mobile per day" value={d.tmobileDailyCap} onChange={(v) => set("tmobileDailyCap", v)} />
            </Rule>
            <Rule id="S9" title="Spread texts across numbers, never to dodge filters" by="Carriers" how="Least-used number first, with a cap per number; a blocked number is never replaced just to carry on">
              <Num label="Per number per day" value={d.perNumberDailyCap} onChange={(v) => set("perNumberDailyCap", v)} />
            </Rule>
            <Rule id="S12" title="Daily volume" by="Company target" how="Stops at the overall limit, each campaign's daily target and each number's cap">
              <Num label="All numbers per day" value={d.globalDailyCap} onChange={(v) => set("globalDailyCap", v)} />
              <Num label="First texts per day, per VA" value={d.targetFirstTextsPerDay} onChange={(v) => set("targetFirstTextsPerDay", v)} />
            </Rule>
            <Rule id="S11" title="Pace the sending" by="Company practice" how="A rolling window per VA, counted over the trailing minutes: a slow hour needs no break, and nobody catches up after a gap">
              <Num label="At most this many texts, per VA" value={d.burstSize} onChange={(v) => set("burstSize", v)} />
              <Num label="in any window of minutes" value={d.cooldownMinutes} onChange={(v) => set("cooldownMinutes", v)} />
            </Rule>
            <Rule id="S10" title="Watch delivery and complaints" by="Carriers · the team's 90% delivery target" how="A number is switched off when its recent delivery falls below the line; a template or number whose opt-out rate stands out from the average of the period is flagged in Analytics">
              <Num label="Pause a number below delivery %" value={Math.round(d.autoPauseMinDelivery * 100)} onChange={(v) => set("autoPauseMinDelivery", v / 100)} />
              <Num label="Over its last N texts" value={d.autoPauseWindow} min={1} onChange={(v) => set("autoPauseWindow", v)} />
              <Num label="Only after N texts" value={d.autoPauseMinSent} min={1} onChange={(v) => set("autoPauseMinSent", v)} />
              <Num label="Opt-out alert at this many times the average" value={d.stopAlertFactor} step={0.1} min={1} onChange={(v) => set("stopAlertFactor", v)} />
            </Rule>
          </div>

          <div className="card stack">
            <h2>Follow-ups and repeat campaigns</h2>
            <Rule id="S13" title="Do not keep texting the same person" by="Company practice" how="One first text per cycle, one no-response follow-up, two nudges after a reply, then a new first text only after the gap" perCampaign>
              <Num label="No-response follow-up after days" value={d.noResponseFollowupDays} min={1} onChange={(v) => set("noResponseFollowupDays", v)} />
              <Num label="Nudge 2, sending days after nudge 1" value={d.conversationFollowup2Days} min={1} onChange={(v) => set("conversationFollowup2Days", v)} />
              <Num label="Went quiet, days after nudge 2" value={d.quietAfterFollowup2Days} min={1} onChange={(v) => set("quietAfterFollowup2Days", v)} />
              <Num label="Answers needed for a Lead" value={d.leadCheckboxes} min={1} max={4} onChange={(v) => set("leadCheckboxes", v)} />
              <Num label="Repeat: No Response, days" value={d.rehashNoResponseDays} min={1} onChange={(v) => set("rehashNoResponseDays", v)} />
              <Num label="Repeat: went quiet, days" value={d.rehashQuietDays} min={1} onChange={(v) => set("rehashQuietDays", v)} />
              <Num label="Repeat: Not interested, days" value={d.rehashNotInterestedDays} min={1} onChange={(v) => set("rehashNotInterestedDays", v)} />
            </Rule>
          </div>

          <div className="card">
            <h2>Holidays · no texts on these days</h2>
            <div className="row" style={{ marginBottom: 12 }}>
              <input type="date" value={holiday.date} onChange={(e) => setHoliday({ ...holiday, date: e.target.value })} />
              <input placeholder="Name" value={holiday.name} onChange={(e) => setHoliday({ ...holiday, name: e.target.value })} />
              <button
                className="btn small"
                disabled={!holiday.date || !holiday.name.trim()}
                onClick={() => {
                  set("holidays", [...d.holidays.filter((h) => h.date !== holiday.date), { date: holiday.date, name: holiday.name.trim() }].sort((a, b) => a.date.localeCompare(b.date)));
                  setHoliday({ date: "", name: "" });
                }}
              >
                Add
              </button>
            </div>
            <div className="scroll-y">
              <table>
                <tbody>
                  {d.holidays
                    .filter((h) => h.date >= new Date().toISOString().slice(0, 10))
                    .map((h) => (
                      <tr key={h.date}>
                        <td className="mono">{h.date}</td>
                        <td>{h.name}</td>
                        <td className="actions">
                          <button className="btn small" onClick={() => set("holidays", d.holidays.filter((x) => x.date !== h.date))}>
                            Remove
                          </button>
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {tab === "workflow" && (
        <>
          <div className="card">
            <h2>Reply targets</h2>
            <div className="grid">
              <Num label="Reply within minutes, on shift" value={d.targetReplyMinutesOnShift} onChange={(v) => set("targetReplyMinutesOnShift", v)} />
              <Num label="Off-shift replies within minutes of next shift" value={d.targetReplyMinutesNextShift} onChange={(v) => set("targetReplyMinutesNextShift", v)} />
            </div>
          </div>
          <div className="card">
            <h2>Script steps</h2>
            <table>
              <tbody>
                {d.scriptSteps.map((s, i) => (
                  <tr key={s.id}>
                    <td className="muted small">{i + 1}</td>
                    <td>
                      <input value={s.label} onChange={(e) => set("scriptSteps", d.scriptSteps.map((x) => (x.id === s.id ? { ...x, label: e.target.value } : x)))} />
                    </td>
                    <td className="muted">{s.checkbox ? `ticks ${s.checkbox}` : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "users" && <Users />}
      {tab === "roles" && <RoleControl />}

      {tab === "handoff" && (
        <>
          <div className="card stack">
            <h2>the CRM</h2>
            <div className="row" style={{ gap: 28 }}>
              <Switch label="the CRM connected · leads the VAs send go out by themselves" checked={d.crmEnabled} onChange={(v) => set("crmEnabled", v)} />
              <button
                className="btn small"
                onClick={async () => {
                  const csv = await api.waitingLeadsCsv();
                  const rows = Math.max(0, csv.split("\r\n").length - 1);
                  try {
                    await navigator.clipboard.writeText(csv);
                    toast({ text: `${rows} waiting leads copied as CSV` });
                  } catch {
                    toast({ text: `${rows} waiting leads. Copy failed in this browser.`, error: true });
                  }
                }}
              >
                Copy leads the VAs sent (CSV)
              </button>
            </div>
            <Field label="Webhook address (the CRM or Zapier)" value={d.crmWebhookUrl} onChange={(v) => set("crmWebhookUrl", v)} placeholder="https://" />
          </div>
          <div className="card stack">
            <h2>Emails</h2>
            <div className="grid">
              <Field label="Monday summary to" value={d.weeklyEmailTo} onChange={(v) => set("weeklyEmailTo", v)} placeholder="owner@…" />
              <Field label="End-of-day summary to" value={d.dailyEmailTo} onChange={(v) => set("dailyEmailTo", v)} placeholder="lee@…" />
            </div>
            <span className="badge warn">No email sender connected · preview only</span>
            {emails &&
              [emails.weekly, emails.daily].map((e) => (
                <div key={e.subject}>
                  <div className="muted small">To {e.to}</div>
                  <strong>{e.subject}</strong>
                  <pre className="email">{e.text}</pre>
                </div>
              ))}
          </div>
        </>
      )}

      {tab === "activity" && (
        <>
          <div className="card">
            <div className="row between">
              <div className="row" style={{ gap: 28 }}>
                <div className="counter">
                  <span className="n">{optOuts?.total ?? 0}</span>
                  <span className="l">Opted-out numbers</span>
                </div>
                <div className="counter">
                  <span className="n">{optOuts?.last30Days ?? 0}</span>
                  <span className="l">Last 30 days</span>
                </div>
              </div>
              {optOuts?.lastImportAt && <span className="muted">Last imported {new Date(optOuts.lastImportAt).toLocaleDateString()}</span>}
            </div>
          </div>
          {d.activation !== "live" && (
            <div className="card stack">
              <h2>Practice</h2>
              <div className="row">
                {d.activation === "simulation" && (
                  <>
                <input className="mono" placeholder="From phone" value={sim.from} onChange={(e) => setSim({ ...sim, from: e.target.value })} />
                <input className="grow" placeholder="Their reply" value={sim.text} onChange={(e) => setSim({ ...sim, text: e.target.value })} />
                <button
                  className="btn small"
                  disabled={!sim.from || !sim.text}
                  onClick={async () => {
                    if (await run(() => api.simInbound(sim.from, sim.text), "Reply simulated")) {
                      setSim({ ...sim, text: "" });
                      setTimeout(() => api.events(30).then(setEvents), 300);
                    }
                  }}
                >
                  Simulate reply
                </button>
                  </>
                )}
                <ConfirmButton
                  label="Clear simulated history"
                  confirm="Clear for sure?"
                  onConfirm={async () => {
                    const r = await run(() => api.simClear());
                    if (r) toast({ text: `${r.messages} simulated texts cleared, ${r.contactsReset} contacts back to not texted` });
                  }}
                />
                <ConfirmButton
                  label="Reset test values"
                  confirm="Reset for sure?"
                  onConfirm={async () => {
                    const r = await run(() => api.simReset());
                    if (r) {
                      toast({ text: `${r.samples} sample contacts ready${r.contactsReset ? `, ${r.contactsReset} contacts back to not texted` : ""}` });
                      setTimeout(() => api.events(30).then(setEvents), 300);
                    }
                  }}
                />
              </div>
            </div>
          )}
          <div className="card">
            <h2>Who did what</h2>
            <div className="scroll-y">
              <table>
                <tbody>
                  {audit.map((a) => (
                    <tr key={a.id}>
                      <td className="muted small nowrap">{new Date(a.at).toLocaleString()}</td>
                      <td>{a.user}</td>
                      <td className="mono small">{a.action}</td>
                      <td className="muted small">{a.detail ? JSON.stringify(a.detail).slice(0, 120) : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <div className="card">
            <h2>Events from Telnyx</h2>
            {events.length === 0 ? (
              <div className="empty">None yet</div>
            ) : (
              <div className="scroll-y">
                <table>
                  <tbody>
                    {events.map((e) => (
                      <tr key={e.id}>
                        <td className="muted small nowrap">{new Date(e.receivedAt).toLocaleString()}</td>
                        <td className="mono small">{e.summary}</td>
                        <td>
                          {e.simulated && <span className="badge warn">sim</span>} {e.signatureValid === false && <span className="badge danger">bad signature</span>} {e.error && <span className="badge danger">{e.error}</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}
