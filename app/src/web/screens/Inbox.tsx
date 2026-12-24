import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { Conversation } from "../components/Conversation";
import { useLive } from "../pulse";
import { Pager, StatusBadge, useMe, useRun, when } from "../ui";
import { formatPhone } from "../../shared/phone";
import { can } from "../../shared/permissions";
import { STATUSES } from "../../shared/statuses";
import type { CampaignRow, ContactListItem, InboxFilter, InboxQuery, TeamMember } from "../../shared/types";

const FILTERS: { id: InboxFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "unread", label: "Unread" },
  { id: "unanswered", label: "Unanswered" },
  { id: "opted_out", label: "Opted out" },
  { id: "excluded", label: "Excluded" },
];

// Message-based inbox: conversations on the left, the conversation in the middle, the contact on the right.
export function Inbox() {
  const me = useMe();
  // Admins, and a VA with these switches on (Settings → Role control).
  const all = can(me, "viewAll");
  const mover = can(me, "reassign");
  const run = useRun();
  const [q, setQ] = useState<InboxQuery>({ filter: "all" });
  const [rows, setRows] = useState<ContactListItem[]>([]);
  const [current, setCurrent] = useState<number | null>(null);
  const [more, setMore] = useState(false);
  const [users, setUsers] = useState<TeamMember[]>([]);
  const [campaigns, setCampaigns] = useState<CampaignRow[]>([]);
  const [moveTo, setMoveTo] = useState("");
  // The list comes in pages; Next under it shows the following one.
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const list = useRef<HTMLDivElement>(null);

  const load = useCallback(
    () =>
      api
        .inbox(q, page)
        .then((r) => {
          // The page emptied (its conversations were answered or moved): step back to the one before.
          if (r.items.length === 0 && page > 1) return setPage(page - 1);
          setRows(r.items);
          setSize(r.size);
          setHasMore(r.more);
        })
        .catch(() => {}),
    [JSON.stringify(q), page],
  );
  // A reply from an owner arrives with the server's signal; the timer is for what the clock alone changes.
  useLive(load, 30000);

  const toPage = (p: number) => {
    setPage(p);
    list.current?.scrollTo(0, 0);
  };

  useEffect(() => {
    if (all || mover) api.team().then(setUsers).catch(() => {});
    if (all) api.campaigns().then(setCampaigns).catch(() => {});
  }, [all, mover]);

  const set = (patch: Partial<InboxQuery>) => {
    setQ({ ...q, ...patch });
    setPage(1);
  };

  const moveAll = async () => {
    if (!moveTo || !rows.length) return;
    const r = await run(() => api.reassign(rows.map((x) => x.id), moveTo === "none" ? null : Number(moveTo)), `${rows.length} contacts reassigned`);
    if (r) {
      setMoveTo("");
      load();
    }
  };

  return (
    <>
      <div className="page-head">
        <h1>Inbox</h1>
        <div className="row">
          <input className="search" placeholder="Name, phone, address or #number" value={q.search ?? ""} onChange={(e) => set({ search: e.target.value })} />
          <button className={"btn small" + (more ? " primary" : "")} onClick={() => setMore(!more)}>
            Filters
          </button>
        </div>
      </div>
      <div className="row" style={{ marginBottom: 12 }}>
        {FILTERS.map((f) => (
          <button key={f.id} className={"btn small" + ((q.filter ?? "all") === f.id ? " primary" : "")} onClick={() => set({ filter: f.id })}>
            {f.label}
          </button>
        ))}
      </div>
      {more && (
        <div className="card filters">
          <label className="field">
            Status
            <select value={q.status ?? ""} onChange={(e) => set({ status: e.target.value || undefined })}>
              <option value="">Any</option>
              {STATUSES.filter((s) => s.id !== "new").map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          {all && (
            <label className="field">
              VA
              <select value={q.agentId ?? ""} onChange={(e) => set({ agentId: e.target.value ? Number(e.target.value) : undefined })}>
                <option value="">Any</option>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.firstName || u.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {all && (
            <label className="field">
              Campaign
              <select value={q.campaignId ?? ""} onChange={(e) => set({ campaignId: e.target.value ? Number(e.target.value) : undefined })}>
                <option value="">Any</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="field">
            First text from
            <input type="date" value={q.firstFrom ?? ""} onChange={(e) => set({ firstFrom: e.target.value || undefined })} />
          </label>
          <label className="field">
            First text to
            <input type="date" value={q.firstTo ?? ""} onChange={(e) => set({ firstTo: e.target.value || undefined })} />
          </label>
          <label className="field">
            Last message from
            <input type="date" value={q.lastFrom ?? ""} onChange={(e) => set({ lastFrom: e.target.value || undefined })} />
          </label>
          <label className="field">
            Last message to
            <input type="date" value={q.lastTo ?? ""} onChange={(e) => set({ lastTo: e.target.value || undefined })} />
          </label>
          {mover && (
            <label className="field">
              Move all {rows.length} shown to
              <span className="row">
                <select value={moveTo} onChange={(e) => setMoveTo(e.target.value)}>
                  <option value="">Choose</option>
                  <option value="none">Unassigned</option>
                  {users
                    .filter((u) => u.active)
                    .map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.firstName || u.name}
                      </option>
                    ))}
                </select>
                <button className="btn small" disabled={!moveTo || !rows.length} onClick={moveAll}>
                  Move
                </button>
              </span>
            </label>
          )}
        </div>
      )}

      <div className="inbox">
        <div className="card list" ref={list}>
          {rows.length === 0 ? (
            <div className="empty">No conversations</div>
          ) : (
            rows.map((r) => (
              <button key={r.id} className={"item" + (current === r.id ? " active" : "")} onClick={() => setCurrent(r.id)}>
                <div className="row between">
                  <span className={"name" + (r.unread ? " unread" : "")}>
                    {r.unanswered && <span className="dot" title="Unanswered" />}
                    {r.name}
                  </span>
                  <span className="muted small">{when(r.lastMessageAt)}</span>
                </div>
                <div className="row between">
                  <span className="muted snippet">
                    {r.lastDirection === "outbound" ? "You: " : ""}
                    {r.lastText ?? formatPhone(r.phone ?? "")}
                  </span>
                  <StatusBadge status={r.status} />
                </div>
                {all && r.assignedName && <div className="muted small">{r.assignedName}</div>}
              </button>
            ))
          )}
          <Pager page={page} size={size} count={rows.length} more={hasMore} onPage={toPage} />
        </div>
        <div className="inbox-main">{current ? <Conversation key={current} contactId={current} onChanged={load} /> : <div className="card empty">Pick a conversation</div>}</div>
      </div>
    </>
  );
}
