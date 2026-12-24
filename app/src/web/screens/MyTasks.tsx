import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import { Conversation } from "../components/Conversation";
import { ClickThrough } from "../components/ClickThrough";
import { useLive } from "../pulse";
import { StatusBadge, Tabs, useMe, waited } from "../ui";
import { formatPhone } from "../../shared/phone";
import type { ContactListItem, TasksResponse, TeamMember } from "../../shared/types";

// campaignId: the campaign whose follow-ups are worked; null takes the one that has waited longest.
type Open = { type: "contact"; id: number } | { type: "first_text" } | { type: "no_response_followup"; campaignId: number | null } | null;

function Row({ c, extra, active, onClick }: { c: ContactListItem; extra?: string; active: boolean; onClick: () => void }) {
  return (
    <button className={"item" + (active ? " active" : "")} onClick={onClick}>
      <div className="row between">
        <span className="name">{c.name}</span>
        <span className="muted small">{extra}</span>
      </div>
      <div className="row between">
        <span className="muted snippet">
          {c.lastDirection === "outbound" ? "You: " : ""}
          {c.lastText ?? formatPhone(c.phone ?? "")}
        </span>
        {c.checkboxes > 0 && <span className="badge">{c.checkboxes}/4</span>}
      </div>
    </button>
  );
}

// A list shows this many rows; the rest scroll inside it, so the six lists stay on one screen.
const MAX_ROWS = 5;

function Rows({ children }: { children: ReactNode }) {
  const el = useRef<HTMLDivElement>(null);
  // The height of five rows is measured, not assumed: rows differ between lists.
  useLayoutEffect(() => {
    const box = el.current;
    if (!box) return;
    const kids = box.children;
    if (kids.length <= MAX_ROWS) {
      box.style.maxHeight = "";
      return;
    }
    const first = kids[0] as HTMLElement;
    const last = kids[MAX_ROWS - 1] as HTMLElement;
    box.style.maxHeight = `${last.offsetTop + last.offsetHeight - first.offsetTop}px`;
  });
  return (
    <div className="rows" ref={el}>
      {children}
    </div>
  );
}

// While texts go out one click after another, the lists are re-read at most this often.
const SOON_MS = 4000;

// The VA's day: six lists, worked top to bottom. The order is a recommendation, never a lock.
export function MyTasks() {
  const [t, setT] = useState<TasksResponse | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const lastAt = useRef(0);
  const pending = useRef<number | undefined>(undefined);
  // My Tasks is a login's own work. An admin's own is usually empty; the switch on top shows a VA's lists
  //. null = my own.
  const admin = useMe().role === "admin";
  const [viewing, setViewing] = useState<number | null>(null);
  const [vas, setVas] = useState<TeamMember[]>([]);
  const shown = useRef(viewing);
  shown.current = viewing;
  useEffect(() => {
    if (admin) api.team().then((u) => setVas(u.filter((x) => x.active && x.role === "agent"))).catch(() => {});
  }, [admin]);

  // At once: after something the VA did in a conversation.
  const load = useCallback(() => {
    lastAt.current = Date.now();
    api
      .tasks(viewing)
      .then((r) => {
        // An answer for the lists that were on screen before the switch is dropped.
        if (shown.current === viewing) setT(r);
      })
      .catch(() => {});
  }, [viewing]);
  // Soon: the first call reads at once, calls that follow closely are gathered into one read. Used by the
  // click-through lists and by the server's signal that something changed.
  const loadSoon = useCallback(() => {
    const wait = lastAt.current + SOON_MS - Date.now();
    if (wait <= 0) {
      load();
      return;
    }
    if (pending.current !== undefined) return;
    pending.current = window.setTimeout(() => {
      pending.current = undefined;
      load();
    }, wait);
  }, [load]);
  useEffect(() => () => clearTimeout(pending.current), []);
  // The cool-down counts down on screen, so the lists are re-read more often while one runs.
  const cooling = (t?.counters.cooldownSeconds ?? 0) > 0;
  useLive(loadSoon, cooling ? 10000 : 60000);

  if (!t) return null;
  const c = t.counters;
  const isOpen = (id: number) => open?.type === "contact" && open.id === id;
  const cooldown = c.cooldownSeconds > 0 ? `${Math.floor(c.cooldownSeconds / 60)}:${String(c.cooldownSeconds % 60).padStart(2, "0")}` : null;
  // The click-through lists of a VA are that VA's to send: an admin sees their size, and Start says whose they are.
  const va = vas.find((v) => v.id === viewing);
  const theirs = va ? `${va.firstName || va.name} sends these` : null;

  return (
    <>
      <div className="page-head">
        <div className="row">
          <h1>My Tasks</h1>
          {t.mode === "simulated" ? <span className="badge warn">Simulation</span> : t.activation === "testing" ? <span className="badge">Testing</span> : null}
          {!t.sending.ok && <span className="badge danger">{t.sending.reason}</span>}
        </div>
        <div className="row counters">
          <div className="counter">
            <span className="n">
              {c.sentToday}
              <span className="of"> / {c.target}</span>
            </span>
            <span className="l">
              First texts today · capacity {c.capacity} ({c.numbersOn} number{c.numbersOn === 1 ? "" : "s"})
            </span>
          </div>
          {cooldown && (
            <div className="counter">
              <span className="n">{cooldown}</span>
              <span className="l">Cool-down</span>
            </div>
          )}
          {c.queued > 0 && (
            <div className="counter">
              <span className="n">{c.queued}</span>
              <span className="l">Waiting to go out</span>
            </div>
          )}
        </div>
      </div>

      {vas.length > 0 && (
        <Tabs
          value={viewing == null ? "me" : String(viewing)}
          onChange={(id) => {
            setOpen(null);
            setViewing(id === "me" ? null : Number(id));
          }}
          options={[{ id: "me", label: "Mine" }, ...vas.map((v) => ({ id: String(v.id), label: v.firstName || v.name }))]}
        />
      )}

      <div className="tasks">
        <div className="tasks-list">
          <div className="card section">
            <h2>
              1 · Replies <span className="count">{t.replies.length}</span>
            </h2>
            {t.replies.length === 0 && <div className="muted small">All answered</div>}
            <Rows>
              {t.replies.map((r) => (
                <Row key={r.id} c={r} extra={`waiting ${waited(r.unansweredSince)}`} active={isOpen(r.id)} onClick={() => setOpen({ type: "contact", id: r.id })} />
              ))}
            </Rows>
          </div>

          <div className="card section">
            <h2>
              2 · Leads to send <span className="count">{t.leadsToSend.length}</span>
            </h2>
            {t.leadsToSend.length === 0 && <div className="muted small">None waiting</div>}
            <Rows>
              {t.leadsToSend.map((r) => (
                <Row key={r.id} c={r} extra="send or hold" active={isOpen(r.id)} onClick={() => setOpen({ type: "contact", id: r.id })} />
              ))}
            </Rows>
          </div>

          <div className="card section">
            <h2>
              3 · Follow-ups · went quiet <span className="count">{t.followupsDue.length}</span>
            </h2>
            {t.followupsDue.length === 0 && <div className="muted small">None due</div>}
            <Rows>
              {t.followupsDue.map((r) => (
                <Row key={r.followupId} c={r} extra={`follow-up ${r.followupNumber}`} active={isOpen(r.id)} onClick={() => setOpen({ type: "contact", id: r.id })} />
              ))}
            </Rows>
          </div>

          <div className="card section">
            <h2>
              4 · No Status <span className="count">{t.missingStatuses.length}</span>
            </h2>
            {t.missingStatuses.length === 0 && <div className="muted small">None waiting</div>}
            <Rows>
              {t.missingStatuses.map((r) => (
                <button key={r.id} className={"item" + (isOpen(r.id) ? " active" : "")} onClick={() => setOpen({ type: "contact", id: r.id })}>
                  <div className="row between">
                    <span className="name">{r.name}</span>
                    <StatusBadge status={r.status} />
                  </div>
                </button>
              ))}
            </Rows>
          </div>

          <div className="card section">
            <div className="row between">
              <h2>
                5 · No-response follow-ups · never replied <span className="count">{t.noResponseFollowups.count}</span>
              </h2>
              <button
                className={"btn small" + (open?.type === "no_response_followup" ? " primary" : "")}
                disabled={t.noResponseFollowups.count === 0 || Boolean(theirs)}
                onClick={() => setOpen({ type: "no_response_followup", campaignId: null })}
              >
                {t.noResponseFollowups.count === 0 ? "None due" : (theirs ?? "Start")}
              </button>
            </div>
            <Rows>
              {t.noResponseFollowups.campaigns.map((c) => (
                <button
                  key={c.id}
                  className={"item" + (open?.type === "no_response_followup" && open.campaignId === c.id ? " active" : "")}
                  disabled={Boolean(theirs)}
                  onClick={() => setOpen({ type: "no_response_followup", campaignId: c.id })}
                >
                  <div className="row between nowrap">
                    <span className="name full">{c.name}</span>
                    <span className="count">{c.due}</span>
                  </div>
                </button>
              ))}
            </Rows>
          </div>

          <div className="card section">
            <div className="row between">
              <h2>
                6 · New first texts <span className="count">{t.newFirstTexts.count}</span>
              </h2>
              <button className={"btn small" + (open?.type === "first_text" ? " primary" : "")} disabled={t.newFirstTexts.count === 0 || Boolean(theirs)} onClick={() => setOpen({ type: "first_text" })}>
                {t.newFirstTexts.count === 0 ? (t.newFirstTexts.campaigns.length ? "None left" : "No campaign") : (theirs ?? "Start")}
              </button>
            </div>
          </div>
        </div>

        <div className="tasks-work">
          {!open && <div className="card empty">Pick a task</div>}
          {open?.type === "contact" && <Conversation key={open.id} contactId={open.id} onChanged={load} onClose={() => setOpen(null)} />}
          {open?.type === "first_text" && <ClickThrough kind="first_text" onChanged={loadSoon} onClose={() => setOpen(null)} />}
          {open?.type === "no_response_followup" && (
            <ClickThrough
              kind="no_response_followup"
              pick={open.campaignId}
              onPick={(campaignId) => setOpen({ type: "no_response_followup", campaignId })}
              due={t.noResponseFollowups.campaigns}
              onChanged={loadSoon}
              onClose={() => setOpen(null)}
            />
          )}

          {t.last.length > 0 && (
            <div className="card">
              <h2>Last sent</h2>
              <table>
                <tbody>
                  {t.last.map((m, i) => (
                    <tr key={i}>
                      <td className="mono">{formatPhone(m.to)}</td>
                      <td>
                        <span className={"badge " + (m.status === "delivered" ? "" : m.status === "failed" ? "danger" : "muted")}>{m.status === "unconfirmed" ? "not confirmed" : m.status}</span>
                      </td>
                      <td className="muted">{m.errorCode ?? ""}</td>
                      <td className="muted" style={{ textAlign: "right" }}>
                        {new Date(m.at).toLocaleTimeString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
