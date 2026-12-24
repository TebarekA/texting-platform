import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { usePulse } from "../pulse";
import { ConfirmButton, StatusBadge, useMe, useRun, useToast, when } from "../ui";
import { formatPhone } from "../../shared/phone";
import { can } from "../../shared/permissions";
import { CHECKBOXES, EXCLUDE_REASONS, LEAD_REASONS, statusLabel } from "../../shared/statuses";

const reasonLabel = (id: string) => LEAD_REASONS.find((r) => r.id === id)?.label ?? id;
import type { ContactDetail, ScriptStep, TeamMember, TemplateCheck, TemplateRow } from "../../shared/types";

const AGENT_STATUSES = ["interested", "followup", "not_interested", "sold", "listed"];

// The conversation with one contact: the thread, the reply box with the script beside it,
// and the contact panel (answers collected, status, phones, properties, history).
export function Conversation({ contactId, onChanged, onClose }: { contactId: number; onChanged?: () => void; onClose?: () => void }) {
  const me = useMe();
  const admin = me.role === "admin";
  // An admin, or a VA with "Move contacts" (Settings → Role control).
  const mover = can(me, "reassign");
  const run = useRun();
  const toast = useToast();
  const [c, setC] = useState<ContactDetail | null>(null);
  // Sending to the CRM is the VA's act, with a reason.
  const [leadReason, setLeadReason] = useState("");
  const [leadNote, setLeadNote] = useState("");
  const [steps, setSteps] = useState<ScriptStep[]>([]);
  const [quick, setQuick] = useState<TemplateRow[]>([]);
  const [nudges, setNudges] = useState<TemplateRow[]>([]);
  const [users, setUsers] = useState<TeamMember[]>([]);
  const [text, setText] = useState("");
  const [templateId, setTemplateId] = useState<number | null>(null);
  const [check, setCheck] = useState<TemplateCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [snoozeDate, setSnoozeDate] = useState("");
  const [reverseReason, setReverseReason] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const thread = useRef<HTMLDivElement>(null);
  // One send at a time: set before the request leaves, so a second click or Enter in the same instant does nothing.
  const lock = useRef(false);
  // Actions on the contact go to the server one after another; the same one is never waiting twice.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const waiting = useRef(new Set<string>());
  const { pulse } = usePulse();
  const seenPulse = useRef(0);

  const scroll = () => setTimeout(() => thread.current?.scrollTo({ top: thread.current.scrollHeight }), 0);

  const load = useCallback(
    async (peek = false) => {
      const d = await run(() => api.contact(contactId, peek));
      if (d) setC(d);
    },
    [contactId],
  );

  useEffect(() => {
    setC(null);
    setText("");
    setTemplateId(null);
    setCheck(null);
    setLeadReason("");
    setLeadNote("");
    load().then(scroll);
    // A delivery report changes a text's status without a signal from the server, so the thread is also re-read on a timer.
    const t = setInterval(() => {
      if (!document.hidden) api.contact(contactId, true).then(setC).catch(() => {});
    }, 10000);
    return () => clearInterval(t);
  }, [contactId, load]);

  // An owner's text, or something done to this contact on another screen: the server's signal shows it within seconds.
  useEffect(() => {
    if (seenPulse.current !== 0 && pulse !== 0 && pulse !== seenPulse.current) api.contact(contactId, true).then(setC).catch(() => {});
    if (pulse !== 0) seenPulse.current = pulse;
  }, [pulse]);

  useEffect(() => {
    api.publicSettings().then((s) => setSteps(s.scriptSteps ?? [])).catch(() => {});
    api.templates("quick_reply").then((t) => setQuick(t.filter((x) => x.active))).catch(() => {});
    api.templates("conversation_followup").then((t) => setNudges(t.filter((x) => x.active))).catch(() => {});
    if (mover) api.team().then(setUsers).catch(() => {});
  }, [mover]);

  const due = c?.followups.find((f) => f.kind === "conversation" && !f.sentAt && !f.cancelledAt && new Date(f.dueAt).getTime() <= Date.now() && !c.unanswered);
  const kind = due ? "conversation_followup" : "reply";

  useEffect(() => {
    if (!text.trim()) return setCheck(null);
    const t = setTimeout(() => api.checkText(text, kind, contactId).then(setCheck).catch(() => {}), 250);
    return () => clearTimeout(t);
  }, [text, kind, contactId]);

  if (!c) return <div className="card empty">Loading…</div>;

  const act = (action: string, body: unknown, done?: string) => {
    // A second click on the same button while the first is on its way does nothing; different actions wait their turn.
    const key = action + JSON.stringify(body);
    if (waiting.current.has(key)) return Promise.resolve(undefined);
    waiting.current.add(key);
    const job = queue.current.then(async () => {
      try {
        const r = await run(() => api.contactAction(c.id, action, body), done);
        if (r) {
          setC(r.contact);
          onChanged?.();
        }
        return r;
      } finally {
        waiting.current.delete(key);
      }
    });
    queue.current = job.catch(() => undefined);
    return job;
  };

  const send = async () => {
    if (lock.current || !text.trim() || !c.canText.ok || (check && !check.ok)) return;
    lock.current = true;
    setBusy(true);
    try {
      const r = await run(() => api.send({ ownerId: c.id, kind, text, templateId, followupId: due?.id ?? null }));
      if (!r) return;
      if (r.status === "failed") toast({ text: `Not sent: ${r.errorText ?? r.errorCode}`, error: true });
      else if (r.status === "unconfirmed") toast({ text: "Not confirmed by Telnyx yet. It is not sent again.", error: true });
      setText("");
      setTemplateId(null);
      await load(true);
      onChanged?.();
      scroll();
    } finally {
      // Released together with the thread: Send comes back only with the text on screen.
      lock.current = false;
      setBusy(false);
    }
  };

  const fill = (body: string) =>
    body
      .replace(/\{first_name\}/g, c.firstName ?? "")
      .replace(/\{(?:va|agent)_name\}/g, me.firstName ?? me.name)
      .replace(/\s{2,}/g, " ")
      .trim();

  const useStep = (step: ScriptStep) => {
    const options = quick.filter((q) => q.scriptStep === step.id);
    if (!options.length) return;
    const i = options.findIndex((o) => o.id === templateId);
    const pick = options[(i + 1) % options.length];
    setTemplateId(pick.id);
    setText(fill(pick.body));
  };

  const useNudge = (t: TemplateRow) => {
    setTemplateId(t.id);
    setText(fill(t.body));
  };

  const blocker = busy ? "Sending…" : !c.canText.ok ? c.canText.reason : check && !check.ok ? check.errors[0] : !text.trim() ? "Write a reply" : null;
  const optedOut = c.status === "opted_out";
  const excluded = c.status.startsWith("excluded_");
  const visibleSteps = steps.filter((s) => s.id !== "which_property" || c.properties.length > 1);
  const activePhone = c.phones.find((p) => p.status === "active");
  const reason = leadReason || (c.status === "lead" ? "three_of_four" : "phone_call");

  return (
    <div className="convo">
      <div className="card convo-main">
        <div className="row between convo-head">
          <div>
            <div className="title">{c.fullName}</div>
            <div className="muted">
              #{c.id} · {activePhone ? formatPhone(activePhone.phone) : "No usable phone"}
              {c.ourNumber ? ` · from ${formatPhone(c.ourNumber)}` : ""}
            </div>
          </div>
          <div className="row">
            <StatusBadge status={c.status} />
            {onClose && (
              <button className="btn small" onClick={onClose}>
                Close
              </button>
            )}
          </div>
        </div>

        <div className="thread" ref={thread}>
          {c.messages.length === 0 && <div className="empty">No texts yet</div>}
          {c.messages.map((m) => (
            <div key={m.id} className={"bubble " + (m.direction === "outbound" ? "out" : "in")}>
              <div>{m.text}</div>
              <div className="meta">
                {when(m.at)}
                {m.direction === "outbound" && ` · ${m.sentBy ?? ""} · ${m.status === "unconfirmed" ? "not confirmed" : m.status}${m.errorCode ? ` ${m.errorCode}` : ""}`}
                {c.phones.length > 1 && ` · ${formatPhone(m.phone)}`}
              </div>
            </div>
          ))}
        </div>

        {c.canText.ok ? (
          <div className="composer">
            {due && <span className="badge warn">Follow-up {due.number} due</span>}
            {due && nudges.length > 0 && (
              <div className="row steps">
                {nudges.map((t) => (
                  <button key={t.id} className={"chip" + (templateId === t.id ? " next" : "")} onClick={() => useNudge(t)}>
                    {t.name}
                  </button>
                ))}
              </div>
            )}
            {visibleSteps.length > 0 && (
              <div className="row steps">
                {visibleSteps.map((s) => {
                  const done = s.checkbox ? Boolean(c.checkboxes[s.checkbox]) : false;
                  return (
                    <button key={s.id} className={"chip" + (c.nextStep === s.id ? " next" : "") + (done ? " done" : "")} onClick={() => useStep(s)} disabled={!quick.some((q) => q.scriptStep === s.id)}>
                      {s.label}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="row">
              <textarea
                value={text}
                readOnly={busy}
                placeholder={due ? "Write the follow-up" : "Reply"}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.repeat) {
                    e.preventDefault();
                    send();
                  }
                }}
              />
              <button className="btn primary" onClick={send} disabled={Boolean(blocker)}>
                {blocker && blocker !== "Write a reply" ? blocker : "Send"}
              </button>
            </div>
            {check && (check.errors.length > 0 || check.warnings.length > 0) && (
              <div className="row">
                {check.errors.map((e) => (
                  <span key={e} className="badge danger">
                    {e}
                  </span>
                ))}
                {check.warnings.map((e) => (
                  <span key={e} className="badge warn">
                    {e}
                  </span>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="muted composer">{c.canText.reason}</div>
        )}
      </div>

      <div className="card convo-side">
        <h2>Answers</h2>
        <div className="row">
          {CHECKBOXES.map((b) => (
            <label key={b.id} className={"check" + (c.checkboxes[b.id] ? " on" : "")}>
              <input type="checkbox" checked={Boolean(c.checkboxes[b.id])} disabled={optedOut} onChange={(e) => act("checkbox", { box: b.id, ticked: e.target.checked })} />
              {b.label}
            </label>
          ))}
        </div>

        <h2>Status</h2>
        {!optedOut && (
          <div className="row">
            {AGENT_STATUSES.map((s) => (
              <button key={s} className={"btn small" + (c.status === s ? " primary" : "")} onClick={() => act("status", { status: s }, statusLabel(s))}>
                {statusLabel(s)}
              </button>
            ))}
          </div>
        )}
        {!optedOut && (
          <div className="row" style={{ marginTop: 8 }}>
            <ConfirmButton label="They asked to stop" confirm="A written request to stop? Opt out for good" onConfirm={() => act("opt-out", {}, "Opted out")} />
            {!excluded &&
              EXCLUDE_REASONS.map((r) => <ConfirmButton key={r.id} label={r.label} confirm={`Exclude: ${r.label.toLowerCase()}?`} onConfirm={() => act("exclude", { reason: r.id }, `Excluded: ${r.label.toLowerCase()}`)} />)}
          </div>
        )}
        {optedOut && admin && (
          <div className="stack">
            {c.optedOutNote && <span className="muted">{c.optedOutNote}</span>}
            <input placeholder="Reason for reversing" value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} />
            <button
              className="btn small"
              disabled={!reverseReason.trim()}
              onClick={async () => {
                if (await run(() => api.reverseOptOut(c.id, reverseReason), "Opt-out reversed")) {
                  setReverseReason("");
                  load(true);
                  onChanged?.();
                }
              }}
            >
              Reverse opt-out
            </button>
          </div>
        )}

        <h2>the CRM</h2>
        {c.status === "sent_to_crm" ? (
          <span className="badge">Sent{c.leadDecision ? ` · ${c.leadDecision.by ?? ""} · ${reasonLabel(c.leadDecision.reason)}` : ""}</span>
        ) : optedOut || excluded ? (
          <span className="muted">Closed</span>
        ) : (
          <div className="stack">
            {c.leadDecision && (
              <span className={"badge " + (c.leadDecision.decision === "send" ? "warn" : "muted")}>
                {c.leadDecision.decision === "send" ? "Sent · waiting for the the CRM connection" : "Held"} · {reasonLabel(c.leadDecision.reason)}
                {c.leadDecision.note ? ` · ${c.leadDecision.note}` : ""} · {c.leadDecision.by}
              </span>
            )}
            {c.leadDecision?.decision !== "send" && (
              <>
                <div className="row">
                  <select value={reason} onChange={(e) => setLeadReason(e.target.value)}>
                    {LEAD_REASONS.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                  <input className="grow" placeholder={c.status === "lead" ? "Why (needed to hold)" : "Why"} value={leadNote} onChange={(e) => setLeadNote(e.target.value)} />
                </div>
                <div className="row">
                  <button
                    className="btn small primary"
                    disabled={reason === "other" && !leadNote.trim()}
                    onClick={async () => {
                      const r = (await act("lead", { decision: "send", reason, note: leadNote })) as { handOff?: string } | undefined;
                      if (r) toast({ text: r.handOff === "sent" ? "Sent to the CRM" : r.handOff === "failed" ? "the CRM did not take it; it will be retried" : "Marked to send · goes out when the CRM is connected" });
                    }}
                  >
                    Send to the CRM
                  </button>
                  {c.status === "lead" && !c.leadDecision && (
                    <button className="btn small" disabled={!leadNote.trim()} onClick={() => act("lead", { decision: "hold", reason, note: leadNote }, "Held")}>
                      {leadNote.trim() ? "Hold" : "Hold · say why"}
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        <h2>Snooze</h2>
        <div className="row">
          {c.snoozeUntil ? (
            <>
              <span className="badge warn">until {new Date(c.snoozeUntil).toLocaleDateString()}</span>
              <button className="btn small" onClick={() => act("snooze", { until: null })}>
                Wake
              </button>
            </>
          ) : (
            <>
              <input type="date" value={snoozeDate} onChange={(e) => setSnoozeDate(e.target.value)} />
              <button className="btn small" disabled={!snoozeDate} onClick={() => act("snooze", { until: `${snoozeDate}T14:00:00.000Z` }, "Snoozed").then(() => setSnoozeDate(""))}>
                Snooze
              </button>
            </>
          )}
        </div>

        <h2>Contact</h2>
        <div className="kv">
          {c.phones.map((p) => (
            <div key={p.id}>
              <span className="mono">{formatPhone(p.phone)}</span> {p.status !== "active" && <span className="badge danger">{p.status.replace("_", " ")}</span>}
            </div>
          ))}
          {c.properties.map((p) => (
            <div key={p.id}>
              {p.address}
              {p.city ? `, ${p.city}` : ""}
            </div>
          ))}
          {c.campaign && <div className="muted">Campaign: {c.campaign.name}</div>}
          {c.lists.length > 0 && <div className="muted">Lists: {c.lists.map((l) => l.name).join(", ")}</div>}
          <div className="muted">VA: {c.assignedName ?? "nobody yet"}</div>
        </div>
        {mover && (
          <div className="row" style={{ marginTop: 8 }}>
            <select
              value={c.assignedUserId ?? ""}
              onChange={async (e) => {
                if (await run(() => api.reassign([c.id], e.target.value ? Number(e.target.value) : null), "Reassigned")) {
                  load(true);
                  onChanged?.();
                }
              }}
            >
              <option value="">Unassigned</option>
              {users
                .filter((u) => u.active)
                .map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.firstName || u.name}
                  </option>
                ))}
            </select>
            {admin && (
              <ConfirmButton
                label="Reset contact"
                confirm="Wipe texts?"
                onConfirm={async () => {
                  if (await run(() => api.resetContact(c.id), "Contact reset")) {
                    onChanged?.();
                    if (onClose) onClose();
                    else load(true);
                  }
                }}
              />
            )}
          </div>
        )}

        <button className="link" onClick={() => setShowHistory(!showHistory)}>
          {showHistory ? "Hide" : "Show"} status history ({c.history.length})
        </button>
        {showHistory && (
          <div className="kv small">
            {c.history.map((h, i) => (
              <div key={i}>
                {when(h.at)} · {statusLabel(h.to)} · {h.by}
                {h.reason ? ` · ${h.reason}` : ""}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
