import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { CancelImportButton, importStarted, ProgressBar, useImportStatus } from "../components/ImportIndicator";
import { ConfirmButton, useMe, useRun, useToast, when } from "../ui";
import type { ImportMapping, ImportPreview, ImportRowNote, ImportSummary, ListRow } from "../../shared/types";

type SingleField = Exclude<keyof ImportMapping, "phones" | "phoneTypes">;

const FIELDS: { key: SingleField; label: string }[] = [
  { key: "fullName", label: "Owner name" },
  { key: "firstName", label: "First name" },
  { key: "lastName", label: "Last name" },
  { key: "propertyAddress", label: "Property address" },
  { key: "propertyCity", label: "Property city" },
  { key: "propertyState", label: "Property state" },
  { key: "propertyZip", label: "Property zip" },
  { key: "mailingAddress", label: "Mailing address" },
  { key: "mailingCity", label: "Mailing city" },
  { key: "mailingState", label: "Mailing state" },
  { key: "mailingZip", label: "Mailing zip" },
  { key: "dnc", label: "Do-not-call column" },
];

const GROUPS: { key: keyof ImportSummary["details"]; label: string; count: (s: ImportSummary) => number; tone?: string }[] = [
  { key: "newContacts", label: "New contacts", count: (s) => s.newContacts },
  { key: "existingContacts", label: "Already in the system", count: (s) => s.existingContacts },
  { key: "duplicatesInFile", label: "Duplicates in this file", count: (s) => s.duplicatesInFile },
  { key: "invalidNumbers", label: "Invalid numbers", count: (s) => s.invalidNumbers, tone: "danger" },
  { key: "landlines", label: "Landlines", count: (s) => s.landlines, tone: "warn" },
  { key: "optedOut", label: "Opted out or DNC", count: (s) => s.optedOut, tone: "warn" },
  { key: "noUsablePhone", label: "No usable phone", count: (s) => s.noUsablePhone, tone: "warn" },
];

function Notes({ rows }: { rows: ImportRowNote[] }) {
  return (
    <table>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>
            <td className="muted small">row {r.row}</td>
            <td>{r.name}</td>
            <td className="muted">{r.detail}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Import() {
  const toast = useToast();
  const run = useRun();
  // A VA with "Import lists" imports and sees the lists; previous tool history and deleting a list stay with admins.
  const admin = useMe().role === "admin";
  const status = useImportStatus();
  const running = status?.running ? status.job : null;
  const wasRunning = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [mapping, setMapping] = useState<ImportMapping | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const [lists, setLists] = useState<ListRow[]>([]);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [showColumns, setShowColumns] = useState(false);
  const [history, setHistory] = useState(false);

  const loadLists = () => api.lists().then(setLists).catch(() => {});
  useEffect(() => {
    loadLists();
  }, []);
  // An import that ran elsewhere (another tab, another admin) just finished: show its list.
  useEffect(() => {
    if (!running && wasRunning.current) loadLists();
    wasRunning.current = running != null;
  }, [running]);

  const load = async (f: File) => {
    const text = await f.text();
    setFile({ name: f.name, text });
    setName(f.name.replace(/\.csv$/i, ""));
    setBusy(true);
    const p = await run(() => api.importPreview(text));
    setBusy(false);
    if (p) {
      setPreview(p);
      setMapping(p.mapping);
      setShowColumns(p.mapping.phones.length === 0);
    } else setFile(null);
  };

  const remap = async (m: ImportMapping) => {
    setMapping(m);
    if (!file) return;
    const p = await run(() => api.importPreview(file.text, m));
    if (p) setPreview(p);
  };

  const reset = () => {
    setFile(null);
    setPreview(null);
    setMapping(null);
    setName("");
    setOpenGroup(null);
    setHistory(false);
  };

  const commit = async () => {
    if (!file || !mapping) return;
    setBusy(true);
    importStarted();
    if (history) {
      const r = await run(() => api.importHistory(file.text, mapping, name));
      if (r) toast({ text: `${r.contacts} past contacts recorded, ${r.optedOut} opted out` });
      if (r) reset();
    } else {
      const r = await run(() => api.importCommit(file.text, mapping, name, file.name));
      if (r) toast({ text: `${r.summary.newContacts} new contacts imported` });
      if (r) reset();
    }
    setBusy(false);
    loadLists();
  };

  const s = preview?.summary;
  const blocker = running ? "Import ongoing" : !file ? "Choose a CSV" : !mapping?.phones.length ? "No phone column" : !name.trim() ? "Name the list" : busy ? "Working…" : null;
  const phoneCandidates = preview ? preview.headers.filter((h) => (/phone|mobile|cell|tel/i.test(h) && !/type|status|dnc/i.test(h)) || mapping?.phones.includes(h)) : [];

  return (
    <>
      <div className="page-head">
        <h1>Import</h1>
        <button className="btn primary" onClick={commit} disabled={Boolean(blocker)}>
          {blocker ?? (history ? "Record as previous tool history" : `Import ${s?.newContacts ?? 0} new contacts`)}
        </button>
      </div>

      {running && (
        <div className="card">
          <div className="row between">
            <strong>Import ongoing: {running.name}</strong>
            <span className="muted">{running.percent == null ? running.phase : `${running.phase} · ${running.percent}%`}</span>
          </div>
          <ProgressBar percent={running.percent} />
          <div className="row between" style={{ marginTop: 8 }}>
            <span className="muted">
              Started by {running.by} at {when(running.startedAt)}. Please wait until it finishes.
            </span>
            <CancelImportButton cancelRequested={running.cancelRequested} />
          </div>
        </div>
      )}

      {!file ? (
        <div
          className={"card drop" + (over ? " over" : "")}
          onClick={() => fileInput.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            const f = e.dataTransfer.files?.[0];
            if (f) load(f);
          }}
        >
          <div className="empty">{busy ? "Reading…" : "Drop a CSV here or click to choose"}</div>
          <input ref={fileInput} type="file" accept=".csv,text/csv" hidden onChange={(e) => e.target.files?.[0] && load(e.target.files[0])} />
        </div>
      ) : (
        <>
          <div className="card">
            <div className="row between">
              <div className="row">
                <strong>{file.name}</strong>
                <span className="muted">{s?.rows ?? 0} rows</span>
              </div>
              <div className="row">
                <label className="field inline">
                  List name
                  <input value={name} onChange={(e) => setName(e.target.value)} />
                </label>
                <button className="btn small" onClick={() => setShowColumns(!showColumns)}>
                  Columns
                </button>
                <button className="btn small" onClick={reset}>
                  Change file
                </button>
              </div>
            </div>
          </div>

          {s && !history && (
            <div className="card">
              <div className="row groups">
                {GROUPS.map((g) => (
                  <button key={g.key} className={"counter click" + (openGroup === g.key ? " active" : "")} onClick={() => setOpenGroup(openGroup === g.key ? null : g.key)}>
                    <span className={"n" + (g.tone && g.count(s) ? " " + g.tone : "")}>{g.count(s)}</span>
                    <span className="l">{g.label}</span>
                  </button>
                ))}
              </div>
              {(s.phonesAdded > 0 || s.propertiesAdded > 0) && (
                <div className="muted" style={{ marginTop: 10 }}>
                  Added to existing contacts: {s.phonesAdded} phones, {s.propertiesAdded} properties
                </div>
              )}
              {openGroup && (
                <div className="scroll-y" style={{ marginTop: 12 }}>
                  {s.details[openGroup as keyof ImportSummary["details"]].length ? <Notes rows={s.details[openGroup as keyof ImportSummary["details"]]} /> : <div className="muted">None</div>}
                </div>
              )}
            </div>
          )}

          {preview && mapping && showColumns && (
            <div className="card">
              <h2>Columns</h2>
              <div className="grid">
                {FIELDS.map((f) => (
                  <label key={f.key} className="field">
                    {f.label}
                    <select value={mapping[f.key] ?? ""} onChange={(e) => remap({ ...mapping, [f.key]: e.target.value || undefined })}>
                      <option value="">—</option>
                      {preview.headers.map((h) => (
                        <option key={h} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
              <h2 style={{ marginTop: 16 }}>Phone columns</h2>
              <div className="row">
                {phoneCandidates.length === 0 && <span className="badge danger">none found</span>}
                {phoneCandidates.map((h) => (
                  <label key={h} className={"check" + (mapping.phones.includes(h) ? " on" : "")}>
                    <input
                      type="checkbox"
                      checked={mapping.phones.includes(h)}
                      onChange={(e) => remap({ ...mapping, phones: e.target.checked ? [...mapping.phones, h] : mapping.phones.filter((x) => x !== h) })}
                    />
                    {h}
                    {mapping.phoneTypes?.[h] && <span className="muted small"> · type from {mapping.phoneTypes[h]}</span>}
                  </label>
                ))}
              </div>
              {admin && (
                <label className="check" style={{ marginTop: 16 }}>
                  <input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} />
                  This file is previous tool history
                </label>
              )}
            </div>
          )}
        </>
      )}

      <div className="card">
        <h2>Lists</h2>
        {lists.length === 0 ? (
          <div className="empty">None yet</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Contacts</th>
                <th>New</th>
                <th>Campaign</th>
                <th>Imported</th>
                <th>By</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {lists.map((l) => (
                <tr key={l.id}>
                  <td>{l.name}</td>
                  <td>{l.contacts}</td>
                  <td>{l.newContacts}</td>
                  <td className="muted">{l.inCampaign ?? "—"}</td>
                  <td className="muted">{new Date(l.importedAt).toLocaleDateString()}</td>
                  <td className="muted">{l.importedBy}</td>
                  <td className="actions">
                    {admin && (
                      <ConfirmButton
                        label="Delete"
                        confirm="Delete for sure?"
                        onConfirm={async () => {
                          const r = await run(() => api.deleteList(l.id));
                          if (r) {
                            toast({ text: `${l.name} deleted${r.contactsRemoved ? `, ${r.contactsRemoved} untexted contacts removed` : ""}` });
                            loadLists();
                          }
                        }}
                      />
                    )}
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
