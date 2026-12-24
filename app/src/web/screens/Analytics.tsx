import { useEffect, useState } from "react";
import { api } from "../api";
import { pct, rateClass, Tabs, useMe, useRun, waited, when } from "../ui";
import { formatPhone } from "../../shared/phone";
import { can } from "../../shared/permissions";
import type { Analytics as Data, Funnel, UndeliveredRow } from "../../shared/types";

type Tab = "overview" | "campaigns" | "templates" | "agents" | "numbers" | "ai";

const iso = (d: Date) => d.toISOString().slice(0, 10);
const mins = (v: number | null) => (v == null ? "—" : v < 1 ? "under 1 min" : `${Math.round(v)} min`);

const REPLIED = "Replied (Excluding Opt outs)";
const REPLIED_ALL = "Replied (Including Opt outs)";

function FunnelRow({ f }: { f: Funnel }) {
  // Each step with the figure it is a share of: both reply figures are shares of the owners reached.
  const steps: [string, number, number][] = [
    ["Owners texted", f.texted, 0],
    ["Delivered", f.delivered, f.texted],
    [REPLIED, f.repliedNoOptOut, f.delivered],
    [REPLIED_ALL, f.replied, f.delivered],
    ["Interested", f.interested, f.repliedNoOptOut],
    ["Leads", f.leads, f.interested],
    ["Sent to the CRM", f.sentToCrm, f.leads],
  ];
  return (
    <div className="row funnel">
      {steps.map(([label, n, of]) => (
        <div key={label} className="counter">
          <span className="n">{n}</span>
          <span className="l">
            {label}
            {of > 0 && <span className="muted"> · {pct(n / of)}</span>}
          </span>
        </div>
      ))}
    </div>
  );
}

export function Analytics() {
  const me = useMe();
  // The whole account's figures: admins, and a VA with "Full analytics" (Settings → Role control).
  const admin = can(me, "analyticsAll");
  const [tab, setTab] = useState<Tab>("overview");
  const [from, setFrom] = useState(iso(new Date(Date.now() - 29 * 86400000)));
  const [to, setTo] = useState(iso(new Date()));
  const [d, setD] = useState<Data | null>(null);
  const [undelivered, setUndelivered] = useState<UndeliveredRow[]>([]);
  const run = useRun();

  useEffect(() => {
    api.analytics(from, to).then(setD).catch(() => setD(null));
    if (admin) api.undelivered(from, to).then(setUndelivered).catch(() => setUndelivered([]));
  }, [from, to, admin]);
  // The switch can change while the screen is open: the tabs follow it.
  useEffect(() => setTab("overview"), [admin]);

  // The per-VA figures and the AI tab (phase 2) are for admins only: a VA with Full analytics gets the other four
  // tabs. The server sends her no VA's row either.
  const boss = me.role === "admin";
  const tabs: { id: Tab; label: string }[] = [
    { id: "overview", label: "Overview" },
    { id: "campaigns", label: "Campaigns" },
    { id: "templates", label: "Templates" },
    ...(boss ? [{ id: "agents" as Tab, label: "VAs" }] : []),
    { id: "numbers", label: "Numbers" },
    ...(boss ? [{ id: "ai" as Tab, label: "AI" }] : []),
  ];
  // What Telnyx charged in the range, from its own records where the nightly check has run.
  const cost = d?.charged?.total ?? d?.overview.cost ?? 0;
  // Without Full analytics a VA has no Analytics screen, and the menu does not offer it.
  if (!admin) return null;

  return (
    <>
      <div className="page-head">
        <h1>Analytics</h1>
        <div className="row">
          <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
          <span className="muted">to</span>
          <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
        </div>
      </div>
      <Tabs value={tab} onChange={setTab} options={tabs} />
      {!d ? null : (
        <>
          {tab === "overview" && (
            <>
              <div className="card">
                <FunnelRow f={d.overview} />
              </div>
              <div className="card">
                <div className="row funnel">
                  <div className="counter">
                    <span className={"n" + (d.overview.optOutRate != null && d.overview.optOutRate > 0.05 ? " danger" : "")}>{pct(d.overview.optOutRate)}</span>
                    <span className="l">Opted out ({d.overview.optedOut})</span>
                  </div>
                  <div className="counter">
                    <span className="n">${cost.toFixed(2)}</span>
                    <span className="l">
                      {d.charged ? "Charged by Telnyx" : "Telnyx cost"}
                      {d.charged && d.charged.unchecked > 0 && <span className="muted"> · ${d.charged.unchecked.toFixed(2)} not checked yet</span>}
                    </span>
                  </div>
                  <div className="counter">
                    <span className="n">{d.overview.leads ? `$${(cost / d.overview.leads).toFixed(2)}` : "—"}</span>
                    <span className="l">Cost per lead</span>
                  </div>
                </div>
              </div>
              {d.failures.length > 0 && (
                <div className="card">
                  <h2>Failed texts</h2>
                  <table>
                    <tbody>
                      {d.failures.map((f) => (
                        <tr key={f.code}>
                          <td>{f.count}</td>
                          <td className="mono">{f.code}</td>
                          <td>{f.meaning}</td>
                          <td>
                            <span className={"badge " + (f.category === "blocked" ? "danger" : f.category === "setup" ? "warn" : "muted")}>
                              {{ setup: "Setup", list: "List quality", blocked: "Carrier filtering", other: "Other" }[f.category]}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {admin && (
                <div className="card">
                  <div className="row between">
                    <h2>
                      Undelivered texts · {undelivered.length}
                      {undelivered.length >= 200 ? "+" : ""}
                    </h2>
                    {can(me, "export") && (
                      <button className="btn small" disabled={!undelivered.length} onClick={() => run(() => api.downloadCsv(`/export/undelivered.csv?from=${from}&to=${to}`, `undelivered-${from}-${to}.csv`))}>
                        CSV
                      </button>
                    )}
                  </div>
                  {undelivered.length === 0 ? (
                    <div className="muted small">None in this range</div>
                  ) : (
                    <div className="scroll-y">
                      <table>
                        <tbody>
                          {undelivered.map((u) => (
                            <tr key={u.id}>
                              <td className="muted nowrap">{when(u.at)}</td>
                              <td className="mono">{formatPhone(u.to)}</td>
                              <td>{u.contact ?? <span className="muted">unknown</span>}</td>
                              <td className="mono muted">{formatPhone(u.from)}</td>
                              <td>
                                {u.meaning} {u.code && <span className="muted mono">{u.code}</span>}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
              {admin && d.leadReasons.length > 0 && (
                <div className="card">
                  <h2>Why leads were sent or held</h2>
                  <table>
                    <tbody>
                      {d.leadReasons.map((r) => (
                        <tr key={r.decision + r.reason}>
                          <td>{r.count}</td>
                          <td>{r.decision === "send" ? "Sent" : "Held"}</td>
                          <td>{r.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}

          {tab === "campaigns" && (
            <div className="card scroll-x">
              {d.campaigns.length === 0 ? (
                <div className="empty">No campaigns</div>
              ) : (
                <table>
                  <thead>
                    <tr>
                      <th>Campaign</th>
                      <th>Texted</th>
                      <th>Delivered</th>
                      <th>{REPLIED}</th>
                      <th>{REPLIED_ALL}</th>
                      <th>Interested</th>
                      <th>Leads</th>
                      <th>To the CRM</th>
                      <th>Opted out</th>
                      <th>Cost per lead</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.campaigns.map((c) => (
                      <tr key={c.id}>
                        <td>
                          <strong>{c.name}</strong>
                        </td>
                        <td>{c.texted}</td>
                        <td>
                          {c.delivered} <span className="muted">{pct(c.texted ? c.delivered / c.texted : null)}</span>
                        </td>
                        <td>
                          {c.repliedNoOptOut} <span className="muted">{pct(c.texted ? c.repliedNoOptOut / c.texted : null)}</span>
                        </td>
                        <td>
                          {c.replied} <span className="muted">{pct(c.texted ? c.replied / c.texted : null)}</span>
                        </td>
                        <td>{c.interested}</td>
                        <td>{c.leads}</td>
                        <td>{c.sentToCrm}</td>
                        <td>
                          {c.optedOut} <span className="muted">{pct(c.optOutRate)}</span>
                        </td>
                        <td>{c.costPerLead == null ? "—" : `$${c.costPerLead.toFixed(2)}`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === "templates" && (
            <div className="card scroll-x">
              {d.templates.every((t) => t.sent === 0) ? (
                <div className="empty">Nothing sent in this range</div>
              ) : (
                <table>
                  <thead>
                    <tr>
                      <th>Template</th>
                      <th>Sent</th>
                      <th>Delivered</th>
                      <th>{REPLIED}</th>
                      <th>{REPLIED_ALL}</th>
                      <th>Opted out</th>
                      <th>Leads</th>
                      <th>Campaigns</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.templates
                      .filter((t) => t.sent > 0)
                      .map((t) => (
                        <tr key={t.id}>
                          <td>
                            {t.name} {t.kind === "no_response_followup" && <span className="badge muted">follow-up</span>} {!t.active && <span className="badge muted">off</span>}
                          </td>
                          <td>{t.sent}</td>
                          <td>
                            <span className={"badge " + rateClass(t.deliveryRate)}>{pct(t.deliveryRate)}</span>
                          </td>
                          <td>{pct(t.responseRate)}</td>
                          <td>{pct(t.responseRateAll)}</td>
                          <td>
                            {pct(t.optOutRate)} {t.stopAlert && <span className="badge danger">high</span>}
                          </td>
                          <td>{t.leads}</td>
                          <td className="muted">{t.campaigns.join(", ")}</td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === "agents" && (
            <div className="card scroll-x">
              {d.agents.length === 0 ? (
                <div className="empty">Nothing yet</div>
              ) : (
                <table>
                  <thead>
                    <tr>
                      <th>VA</th>
                      <th>First texts</th>
                      <th>Replies sent</th>
                      <th>Reply time on shift</th>
                      <th>Off shift</th>
                      <th>Within target</th>
                      <th>Unanswered now</th>
                      <th>Follow-ups due</th>
                      <th>No Status</th>
                      <th>Leads</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.agents.map((a) => (
                      <tr key={a.id}>
                        <td>
                          <strong>{a.name}</strong>
                        </td>
                        <td>
                          {a.firstTexts} <span className="muted">/ {a.firstTextsTarget}</span>
                        </td>
                        <td>{a.repliesSent}</td>
                        <td>{mins(a.medianReplyMinutesOnShift)}</td>
                        <td>{mins(a.medianReplyMinutesOffShift)}</td>
                        <td>
                          <span className={"badge " + rateClass(a.repliesWithinTarget)}>{pct(a.repliesWithinTarget)}</span>
                        </td>
                        <td>
                          {a.unansweredNow > 0 ? <span className="badge danger">{a.unansweredNow}</span> : 0}
                          {a.oldestUnansweredAt && <span className="muted"> · oldest {waited(a.oldestUnansweredAt)}</span>}
                        </td>
                        <td>
                          {a.followupsDue} <span className="muted">· {a.followupsSent} sent</span>
                        </td>
                        <td>{a.missingStatuses}</td>
                        <td>{a.leads}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === "numbers" && d.numbers && (
            <div className="card scroll-x">
              {d.numbers.length === 0 ? (
                <div className="empty">No numbers</div>
              ) : (
                <table>
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Sent</th>
                      <th>Delivered</th>
                      <th>Recent</th>
                      <th>Opted out</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.numbers.map((n) => (
                      <tr key={n.phone}>
                        <td className="mono">{formatPhone(n.phone)}</td>
                        <td>{n.sent}</td>
                        <td>
                          <span className={"badge " + rateClass(n.deliveryRate)}>{pct(n.deliveryRate)}</span>
                        </td>
                        <td>{n.recentCount ? `${pct(n.recentRate)} of ${n.recentCount}` : "—"}</td>
                        <td>
                          {n.optOuts} <span className="muted">{pct(n.optOutRate)}</span> {n.stopAlert && <span className="badge danger">high</span>}
                        </td>
                        <td>{n.enabled ? <span className="badge">On</span> : <span className="badge muted">{n.pausedReason ?? "Off"}</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === "ai" && boss && <div className="card empty">Phase 2</div>}
        </>
      )}
    </>
  );
}
