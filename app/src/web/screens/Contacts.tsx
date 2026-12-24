import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { Conversation } from "../components/Conversation";
import { ConfirmButton, Pager, StatusBadge, useMe, useRun } from "../ui";
import { formatPhone } from "../../shared/phone";
import { can } from "../../shared/permissions";
import { STATUSES } from "../../shared/statuses";
import type { ContactDetail, ContactListItem, ListRow, TeamMember } from "../../shared/types";

// Edit names, phones and properties of one contact.
function Editor({ id, onChanged }: { id: number; onChanged: () => void }) {
  const run = useRun();
  const [c, setC] = useState<ContactDetail | null>(null);
  const [name, setName] = useState({ fullName: "", firstName: "", lastName: "" });
  const [phone, setPhone] = useState("");
  const [prop, setProp] = useState({ address: "", city: "" });

  const apply = (d: ContactDetail) => {
    setC(d);
    setName({ fullName: d.fullName, firstName: d.firstName ?? "", lastName: d.lastName ?? "" });
  };
  useEffect(() => {
    api.contact(id, true).then(apply).catch(() => {});
  }, [id]);
  if (!c) return null;

  const act = async (action: string, body: unknown, done?: string) => {
    const r = await run(() => api.contactAction(id, action, body), done);
    if (r) {
      apply(r.contact);
      onChanged();
    }
    return r;
  };

  return (
    <div className="card stack">
      <h2>Details</h2>
      <div className="grid">
        <label className="field">
          Full name
          <input value={name.fullName} onChange={(e) => setName({ ...name, fullName: e.target.value })} />
        </label>
        <label className="field">
          First name
          <input value={name.firstName} onChange={(e) => setName({ ...name, firstName: e.target.value })} />
        </label>
        <label className="field">
          Last name
          <input value={name.lastName} onChange={(e) => setName({ ...name, lastName: e.target.value })} />
        </label>
      </div>
      <div>
        <button className="btn small" onClick={() => act("edit", name, "Saved")}>
          Save name
        </button>
      </div>

      <h2>Phones</h2>
      {c.phones.map((p) => (
        <div key={p.id} className="row between">
          <span>
            <span className="mono">{formatPhone(p.phone)}</span> <span className="muted small">phone {p.position}</span> {p.status !== "active" && <span className="badge danger">{p.status.replace("_", " ")}</span>}
          </span>
          <ConfirmButton label="Remove" onConfirm={() => act("phones/remove", { phoneId: p.id })} />
        </div>
      ))}
      <div className="row">
        <input placeholder="Add a phone" value={phone} onChange={(e) => setPhone(e.target.value)} />
        <button className="btn small" disabled={!phone.trim()} onClick={() => act("phones", { phone }, "Phone added").then((r) => r && setPhone(""))}>
          Add
        </button>
      </div>

      <h2>Properties</h2>
      {c.properties.map((p) => (
        <div key={p.id} className="row between">
          <span>
            {p.address}
            {p.city ? `, ${p.city}` : ""}
          </span>
          <ConfirmButton label="Remove" onConfirm={() => act("properties/remove", { propertyId: p.id })} />
        </div>
      ))}
      <div className="row">
        <input placeholder="Address" value={prop.address} onChange={(e) => setProp({ ...prop, address: e.target.value })} />
        <input placeholder="City" value={prop.city} onChange={(e) => setProp({ ...prop, city: e.target.value })} style={{ maxWidth: 140 }} />
        <button className="btn small" disabled={!prop.address.trim()} onClick={() => act("properties", prop, "Property added").then((r) => r && setProp({ address: "", city: "" }))}>
          Add
        </button>
      </div>

      <h2>Lists</h2>
      {c.lists.length === 0 ? (
        <span className="muted">None</span>
      ) : (
        c.lists.map((l) => (
          <div key={l.id} className="muted">
            {l.name} · {new Date(l.importedAt).toLocaleDateString()}
          </div>
        ))
      )}
    </div>
  );
}

// Everyone in the system, texted or not.
export function Contacts() {
  const me = useMe();
  // Admins, and a VA with these switches on (Settings → Role control).
  const all = can(me, "viewAll");
  const mover = can(me, "reassign");
  const run = useRun();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [listId, setListId] = useState("");
  const [agentId, setAgentId] = useState("");
  const [rows, setRows] = useState<ContactListItem[]>([]);
  const [lists, setLists] = useState<ListRow[]>([]);
  const [users, setUsers] = useState<TeamMember[]>([]);
  const [current, setCurrent] = useState<number | null>(null);
  const [moveTo, setMoveTo] = useState("");
  // The list comes in pages; Next under it shows the following one.
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const list = useRef<HTMLDivElement>(null);

  const load = useCallback(
    () =>
      api
        .contacts({ search, status: status || undefined, listId: listId ? Number(listId) : undefined, agentId: agentId ? Number(agentId) : undefined }, page)
        .then((r) => {
          // The page emptied (its contacts were moved or removed): step back to the one before.
          if (r.items.length === 0 && page > 1) return setPage(page - 1);
          setRows(r.items);
          setSize(r.size);
          setHasMore(r.more);
        })
        .catch(() => {}),
    [search, status, listId, agentId, page],
  );
  useEffect(() => {
    const t = setTimeout(load, 200);
    return () => clearTimeout(t);
  }, [load]);
  // Another search or filter starts at its first page.
  useEffect(() => setPage(1), [search, status, listId, agentId]);

  const toPage = (p: number) => {
    setPage(p);
    list.current?.scrollTo(0, 0);
  };
  useEffect(() => {
    if (all) api.lists().then(setLists).catch(() => {});
    if (all || mover) api.team().then(setUsers).catch(() => {});
  }, [all, mover]);

  const moveAll = async () => {
    const r = await run(() => api.reassign(rows.map((x) => x.id), moveTo === "none" ? null : Number(moveTo)), `${rows.length} contacts reassigned`);
    if (r) {
      setMoveTo("");
      load();
    }
  };

  return (
    <>
      <div className="page-head">
        <h1>Contacts</h1>
        <div className="row">
          <input className="search" placeholder="Name, phone, address or #number" value={search} onChange={(e) => setSearch(e.target.value)} />
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Any status</option>
            {STATUSES.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
          {all && (
            <>
              <select value={listId} onChange={(e) => setListId(e.target.value)}>
                <option value="">Any list</option>
                {lists.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
              <select value={agentId} onChange={(e) => setAgentId(e.target.value)}>
                <option value="">Any VA</option>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.firstName || u.name}
                  </option>
                ))}
              </select>
            </>
          )}
          {can(me, "export") && (
            <button
              className="btn small"
              disabled={rows.length === 0}
              onClick={() => {
                const q = new URLSearchParams();
                for (const [k, v] of Object.entries({ search, status, listId, agentId })) if (v) q.set(k, v);
                run(() => api.downloadCsv(`/export/contacts.csv?${q.toString()}`, "contacts.csv"));
              }}
            >
              Export CSV
            </button>
          )}
        </div>
      </div>

      {mover && rows.length > 0 && (
        <div className="row" style={{ marginBottom: 12 }}>
          <span className="muted">Move all {rows.length} shown to</span>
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
          <button className="btn small" disabled={!moveTo} onClick={moveAll}>
            Move
          </button>
        </div>
      )}

      <div className="inbox">
        <div className="card list" ref={list}>
          {rows.length === 0 ? (
            <div className="empty">No contacts</div>
          ) : (
            rows.map((r) => (
              <button key={r.id} className={"item" + (current === r.id ? " active" : "")} onClick={() => setCurrent(r.id)}>
                <div className="row between">
                  <span className="name">{r.name}</span>
                  <StatusBadge status={r.status} />
                </div>
                <div className="row between">
                  <span className="muted small mono">{r.phone ? formatPhone(r.phone) : "no phone"}</span>
                  <span className="muted small">{r.assignedName ?? ""}</span>
                </div>
              </button>
            ))
          )}
          <Pager page={page} size={size} count={rows.length} more={hasMore} onPage={toPage} />
        </div>
        <div className="inbox-main">
          {current ? (
            <>
              <Editor key={`e${current}`} id={current} onChanged={load} />
              <Conversation key={current} contactId={current} onChanged={load} />
            </>
          ) : (
            <div className="card empty">Pick a contact</div>
          )}
        </div>
      </div>
    </>
  );
}
