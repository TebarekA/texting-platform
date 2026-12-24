import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { campaignLists, campaigns, listMembers, lists, optOuts, owners, phones, properties } from "../db/schema";
import type { Db } from "../db/client";
import { detectMapping, isLandline, isTruthyFlag, parseCsv, splitName } from "./csv";
import { changeStatus } from "./status";
import { now } from "./clock";
import { formatPhone, isPracticePhone, normalizePhone } from "../../shared/phone";
import { statusLabel } from "../../shared/statuses";
import type { ImportMapping, ImportPreview, ImportRowNote, ImportSummary, ListRow } from "../../shared/types";

const titleCase = (s: string) => s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
const NOTE_LIMIT = 200;

export function headerSignature(headers: string[]): string {
  return [...headers].sort().join("|");
}

interface RowData {
  row: number;
  fullName: string;
  first: string | null;
  last: string | null;
  mailing: { address: string | null; city: string | null; state: string | null; zip: string | null };
  property: { address: string | null; city: string | null; state: string | null; zip: string | null; parcelId: string | null };
  phones: { phone: string; lineType: string | null }[];
  dnc: boolean;
}

function emptySummary(rows: number): ImportSummary {
  return {
    rows,
    newContacts: 0,
    existingContacts: 0,
    duplicatesInFile: 0,
    invalidNumbers: 0,
    landlines: 0,
    optedOut: 0,
    noUsablePhone: 0,
    phonesAdded: 0,
    propertiesAdded: 0,
    details: { newContacts: [], existingContacts: [], duplicatesInFile: [], invalidNumbers: [], landlines: [], optedOut: [], noUsablePhone: [] },
  };
}

function note(list: ImportRowNote[], n: ImportRowNote) {
  if (list.length < NOTE_LIMIT) list.push(n);
}

// One contact in the making: either a new one from this file, or an existing one receiving additions.
interface Draft {
  existingId: number | null;
  rows: RowData[];
  phones: { phone: string; lineType: string | null }[];
  properties: RowData["property"][];
}

// Reads the file and sorts every row into the summary groups of the workflow plan (§5.2).
// Nothing is saved here; `apply` saves exactly what this decided.
async function analyze(db: Db, csvText: string, mappingIn: ImportMapping | undefined, remembered: Record<string, ImportMapping>) {
  const { headers, rows } = parseCsv(csvText);
  const mapping = mappingIn ?? remembered[headerSignature(headers)] ?? detectMapping(headers);
  const summary = emptySummary(rows.length);
  const col = (r: string[], h?: string) => (h ? (r[headers.indexOf(h)] ?? "").trim() : "");

  const dbPhones = await db.select({ id: phones.id, phone: phones.phone, ownerId: phones.ownerId, status: phones.status }).from(phones);
  const phoneOwner = new Map(dbPhones.filter((p) => p.ownerId != null).map((p) => [p.phone, p.ownerId!]));
  const blockedPhones = new Set(dbPhones.filter((p) => p.status === "opted_out").map((p) => p.phone));
  // Opt-outs known only as phone numbers (previous tool history, a reply from a number not on any list): the latest
  // entry per phone decides.
  const optRows = await db.select({ phone: optOuts.phone, source: optOuts.source }).from(optOuts).orderBy(optOuts.id);
  const latest = new Map<string, string>();
  for (const o of optRows) latest.set(o.phone, o.source);
  for (const [phone, source] of latest) if (source !== "start") blockedPhones.add(phone);
  const dbOwners = await db.select({ id: owners.id, fullName: owners.fullName, status: owners.status, assignedUserId: owners.assignedUserId }).from(owners);
  const ownerById = new Map(dbOwners.map((o) => [o.id, o]));
  const dbProps = await db.select({ ownerId: properties.ownerId, address: properties.address }).from(properties);
  const propsByOwner = new Map<number, Set<string>>();
  for (const p of dbProps) {
    if (!propsByOwner.has(p.ownerId)) propsByOwner.set(p.ownerId, new Set());
    propsByOwner.get(p.ownerId)!.add(p.address.trim().toLowerCase());
  }

  const drafts: Draft[] = [];
  const draftByPhone = new Map<string, Draft>();
  const draftByExisting = new Map<number, Draft>();

  rows.forEach((raw, i) => {
    const rowNo = i + 2;
    const first = col(raw, mapping.firstName) || null;
    const last = col(raw, mapping.lastName) || null;
    let fullName = (col(raw, mapping.fullName) || [first, last].filter(Boolean).join(" ")).replace(/\s+/g, " ");
    const split = first || last ? { first, last } : splitName(fullName);
    if (!fullName) fullName = "Unknown owner";
    if (fullName === fullName.toUpperCase()) fullName = titleCase(fullName);
    const data: RowData = {
      row: rowNo,
      fullName,
      first: split.first ? titleCase(split.first) : null,
      last: split.last ? (split.last === split.last.toUpperCase() ? titleCase(split.last) : split.last) : null,
      mailing: { address: col(raw, mapping.mailingAddress) || null, city: col(raw, mapping.mailingCity) || null, state: col(raw, mapping.mailingState) || null, zip: col(raw, mapping.mailingZip) || null },
      property: {
        address: col(raw, mapping.propertyAddress) || null,
        city: col(raw, mapping.propertyCity) || null,
        state: col(raw, mapping.propertyState) || null,
        zip: col(raw, mapping.propertyZip) || null,
        parcelId: col(raw, mapping.parcelId) || null,
      },
      phones: [],
      dnc: isTruthyFlag(col(raw, mapping.dnc)),
    };

    // Rule S3: a row the file itself flags as Do Not Call is dropped.
    if (data.dnc) {
      summary.optedOut++;
      note(summary.details.optedOut, { row: rowNo, name: fullName, detail: "Flagged do-not-call in the file" });
      return;
    }

    let blocked = false;
    const seen = new Set<string>();
    for (const h of mapping.phones) {
      const value = col(raw, h);
      if (!value) continue;
      const p = normalizePhone(value);
      if (!p) {
        summary.invalidNumbers++;
        note(summary.details.invalidNumbers, { row: rowNo, name: fullName, detail: `${h}: "${value}"` });
        continue;
      }
      if (seen.has(p)) continue;
      seen.add(p);
      const type = col(raw, mapping.phoneTypes?.[h]) || null;
      if (isLandline(type ?? undefined)) {
        summary.landlines++;
        note(summary.details.landlines, { row: rowNo, name: fullName, detail: `${formatPhone(p)} (${type})` });
        continue;
      }
      if (blockedPhones.has(p)) {
        blocked = true;
        note(summary.details.optedOut, { row: rowNo, name: fullName, detail: `${formatPhone(p)} opted out` });
        continue;
      }
      data.phones.push({ phone: p, lineType: type });
    }

    // Who is this? A phone number belongs to one contact only: any known phone decides.
    const existingId = data.phones.map((p) => phoneOwner.get(p.phone)).find((id) => id != null) ?? null;
    const existing = existingId != null ? ownerById.get(existingId) : undefined;
    if (blocked || existing?.status === "opted_out") {
      // One opted-out phone takes the whole contact out: opt-outs are company-wide.
      summary.optedOut++;
      if (!blocked) note(summary.details.optedOut, { row: rowNo, name: fullName, detail: "Contact is opted out" });
      return;
    }
    if (!data.phones.length) {
      summary.noUsablePhone++;
      note(summary.details.noUsablePhone, { row: rowNo, name: fullName, detail: "No mobile number left on this row" });
      return;
    }

    let draft: Draft | undefined = existingId != null ? draftByExisting.get(existingId) : undefined;
    if (!draft) draft = data.phones.map((p) => draftByPhone.get(p.phone)).find(Boolean);

    if (draft) {
      if (draft.existingId == null) {
        summary.duplicatesInFile++;
        note(summary.details.duplicatesInFile, { row: rowNo, name: fullName, detail: `Same phone as row ${draft.rows[0].row} (${draft.rows[0].fullName}), merged` });
      }
    } else if (existingId != null && existing) {
      draft = { existingId, rows: [], phones: [], properties: [] };
      draftByExisting.set(existingId, draft);
      drafts.push(draft);
      summary.existingContacts++;
      note(summary.details.existingContacts, { row: rowNo, name: existing.fullName, detail: statusLabel(existing.status) });
    } else {
      draft = { existingId: null, rows: [], phones: [], properties: [] };
      drafts.push(draft);
      summary.newContacts++;
      note(summary.details.newContacts, { row: rowNo, name: fullName, detail: data.phones.map((p) => formatPhone(p.phone)).join(", ") });
    }

    draft.rows.push(data);
    for (const p of data.phones) {
      const owner = phoneOwner.get(p.phone);
      if (owner != null && owner !== draft.existingId) continue; // belongs to another contact already
      if (draftByPhone.has(p.phone) && draftByPhone.get(p.phone) !== draft) continue;
      if (owner == null && !draft.phones.some((x) => x.phone === p.phone)) {
        draft.phones.push(p);
        if (draft.existingId != null) summary.phonesAdded++;
      }
      draftByPhone.set(p.phone, draft);
    }
    if (data.property.address) {
      const key = data.property.address.trim().toLowerCase();
      const known = draft.existingId != null && propsByOwner.get(draft.existingId)?.has(key);
      if (!known && !draft.properties.some((x) => x.address!.trim().toLowerCase() === key)) {
        draft.properties.push(data.property);
        if (draft.existingId != null) summary.propertiesAdded++;
      }
    }
  });

  return { headers, mapping, summary, drafts };
}

export async function previewImport(db: Db, csvText: string, mapping: ImportMapping | undefined, remembered: Record<string, ImportMapping> = {}): Promise<ImportPreview> {
  const r = await analyze(db, csvText, mapping, remembered);
  return { headers: r.headers, mapping: r.mapping, summary: r.summary };
}

const BATCH = 500;
const IMPORT_LOCK = 555001;
const rowsOf = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));

async function inBatches<T>(rows: T[], save: (part: T[]) => Promise<unknown>) {
  for (let i = 0; i < rows.length; i += BATCH) await save(rows.slice(i, i + BATCH));
}

// Saves in batches: a 2,500-row file is about twenty statements inside one transaction. One statement per row
// took eleven minutes on the hosted database, and every import started meanwhile waited on it and failed.
function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export class ImportCancelled extends Error {
  status = 409;
  constructor() {
    super("Import cancelled. Nothing was saved.");
  }
}

// progress(phase, done, total) after every statement; cancelled() is asked before each one and ends the
// transaction, so a cancelled import saves nothing.
export interface ImportHooks {
  progress?: (phase: string, done: number, total: number) => void;
  cancelled?: () => boolean;
}

export async function commitImport(db: Db, csvText: string, mapping: ImportMapping, name: string, by: string, file: string | null, hooks: ImportHooks = {}) {
  return db.transaction(async (txn) => {
    const tx = txn as unknown as Db;
    let done = 0;
    let total = 0;
    const report = (phase: string) => hooks.progress?.(phase, done, total);
    const stop = () => {
      if (hooks.cancelled?.()) throw new ImportCancelled();
    };
    // One import at a time: a second run of the same file would wait on the first one's uncommitted phones
    // and die on the database's statement timeout, showing a raw SQL error.
    const lock = rowsOf<{ locked: boolean }>(await tx.execute(sql`select pg_try_advisory_xact_lock(${sql.raw(String(IMPORT_LOCK))}) as locked`));
    if (!lock[0]?.locked) throw new Error("Import ongoing. Please wait until it finishes.");

    report("Reading the file");
    const r = await analyze(tx, csvText, mapping, {});
    const freshCount = r.drafts.filter((d) => d.existingId == null).length;
    const phoneCount = r.drafts.reduce((n, d) => n + d.phones.length, 0);
    const propertyCount = r.drafts.reduce((n, d) => n + d.properties.length, 0);
    total = 1 + Math.ceil(freshCount / BATCH) + Math.ceil(phoneCount / 1000) + Math.ceil(propertyCount / 1000) + Math.ceil(r.drafts.length / 1000);
    stop();
    const [list] = await tx
      .insert(lists)
      .values({ name, sourceFile: file, importedBy: by, rowCount: r.summary.rows, summary: { ...r.summary, details: undefined }, importedAt: now() })
      .returning({ id: lists.id });
    done++;
    report("Saving contacts");

    // New contacts, 500 per statement. Postgres hands the new rows back in the order they were given;
    // the name check guards the link between a draft and its id anyway.
    const ownerIdOf = new Map<Draft, number>();
    const fresh: Draft[] = [];
    for (const d of r.drafts) {
      if (d.existingId != null) ownerIdOf.set(d, d.existingId);
      else fresh.push(d);
    }
    for (const chunk of chunks(fresh, BATCH)) {
      stop();
      const inserted = await tx
        .insert(owners)
        .values(
          chunk.map((d) => {
            const first = d.rows[0];
            return {
              fullName: first.fullName,
              firstName: first.first,
              lastName: first.last,
              mailingAddress: first.mailing.address,
              mailingCity: first.mailing.city,
              mailingState: first.mailing.state,
              mailingZip: first.mailing.zip,
              status: "new",
              // Only numbers nobody can own: practice data, hidden in Live.
              source: d.phones.length > 0 && d.phones.every((p) => isPracticePhone(p.phone)) ? "practice" : "import",
            };
          }),
        )
        .returning({ id: owners.id, fullName: owners.fullName });
      if (inserted.length !== chunk.length || inserted.some((row, i) => row.fullName !== chunk[i].rows[0].fullName))
        throw new Error("Import stopped: the new contacts came back in a different order. Nothing was saved.");
      chunk.forEach((d, i) => ownerIdOf.set(d, inserted[i].id));
      done++;
      report("Saving contacts");
    }

    // Phone positions continue after an existing contact's last one.
    const lastPosition = new Map<number, number>();
    const existingIds = r.drafts.filter((d) => d.existingId != null).map((d) => d.existingId!);
    for (const chunk of chunks(existingIds, 1000)) {
      const rows = await tx
        .select({ ownerId: phones.ownerId, max: sql<number>`max(${phones.position})::int` })
        .from(phones)
        .where(inArray(phones.ownerId, chunk))
        .groupBy(phones.ownerId);
      for (const row of rows) if (row.ownerId != null) lastPosition.set(row.ownerId, row.max);
    }

    const phoneRows: (typeof phones.$inferInsert)[] = [];
    const propertyRows: (typeof properties.$inferInsert)[] = [];
    const memberRows: (typeof listMembers.$inferInsert)[] = [];
    for (const d of r.drafts) {
      const ownerId = ownerIdOf.get(d)!;
      let position = lastPosition.get(ownerId) ?? 0;
      for (const p of d.phones) phoneRows.push({ ownerId, phone: p.phone, position: ++position, lineType: p.lineType, status: "active" });
      for (const p of d.properties) propertyRows.push({ ownerId, address: p.address!, city: p.city, state: p.state, zip: p.zip, parcelId: p.parcelId });
      memberRows.push({ listId: list.id, ownerId, isNew: d.existingId == null });
    }
    for (const chunk of chunks(phoneRows, 1000)) {
      stop();
      await tx.insert(phones).values(chunk).onConflictDoNothing();
      done++;
      report("Saving phones");
    }
    for (const chunk of chunks(propertyRows, 1000)) {
      stop();
      await tx.insert(properties).values(chunk);
      done++;
      report("Saving properties");
    }
    for (const chunk of chunks(memberRows, 1000)) {
      stop();
      await tx.insert(listMembers).values(chunk).onConflictDoNothing();
      done++;
      report("Adding to the list");
    }
    stop();
    report("Done");
    return { listId: list.id, summary: r.summary, headers: r.headers };
  });
}

// previous tool history, imported once after testing: every contact is recorded as already texted (so no campaign
// ever first-texts them again) and every opt-out is honoured. Columns are mapped like a normal import; a row whose
// DNC column is set, or whose status column reads as an opt-out, becomes Opted Out.
export async function importHistory(db: Db, csvText: string, mapping: ImportMapping, name: string, by: string, statusColumn?: string) {
  const { headers, rows } = parseCsv(csvText);
  const col = (r: string[], h?: string) => (h ? (r[headers.indexOf(h)] ?? "").trim() : "");
  let contacts = 0;
  let optedOut = 0;
  let skipped = 0;
  return db.transaction(async (txn) => {
    const tx = txn as unknown as Db;
    const [list] = await tx.insert(lists).values({ name, sourceFile: "history", importedBy: by, rowCount: rows.length, importedAt: now() }).returning({ id: lists.id });
    for (const raw of rows) {
      const phonesIn = mapping.phones.map((h) => normalizePhone(col(raw, h))).filter((p): p is string => Boolean(p));
      if (!phonesIn.length) {
        skipped++;
        continue;
      }
      const isOptOut = isTruthyFlag(col(raw, mapping.dnc)) || /opt|dnc|do not|stop|unsub/i.test(col(raw, statusColumn));
      const known = await tx.select().from(phones).where(inArray(phones.phone, phonesIn));
      let ownerId = known.find((k) => k.ownerId != null)?.ownerId ?? null;
      if (ownerId == null) {
        const first = col(raw, mapping.firstName) || null;
        const last = col(raw, mapping.lastName) || null;
        const fullName = (col(raw, mapping.fullName) || [first, last].filter(Boolean).join(" ") || formatPhone(phonesIn[0])).replace(/\s+/g, " ");
        const split = first || last ? { first, last } : splitName(fullName);
        const [o] = await tx
          .insert(owners)
          .values({ fullName, firstName: split.first, lastName: split.last, status: "no_response", statusSetBy: "history import", statusSetAt: now(), firstTextAt: new Date(0), source: "previous_tool" })
          .returning({ id: owners.id });
        ownerId = o.id;
        contacts++;
        if (col(raw, mapping.propertyAddress)) {
          await tx.insert(properties).values({ ownerId, address: col(raw, mapping.propertyAddress), city: col(raw, mapping.propertyCity) || null, state: col(raw, mapping.propertyState) || null, zip: col(raw, mapping.propertyZip) || null });
        }
      }
      let position = known.filter((k) => k.ownerId === ownerId).length;
      for (const p of phonesIn) {
        if (known.some((k) => k.phone === p)) continue;
        position++;
        await tx.insert(phones).values({ ownerId, phone: p, position, status: "active" }).onConflictDoNothing();
      }
      await tx.insert(listMembers).values({ listId: list.id, ownerId, isNew: false }).onConflictDoNothing();
      if (isOptOut) {
        for (const p of phonesIn) await tx.insert(optOuts).values({ phone: p, source: "history_import", note: name, at: now() });
        const [o] = await tx.select({ status: owners.status }).from(owners).where(eq(owners.id, ownerId));
        if (o.status !== "opted_out") {
          await changeStatus(tx, ownerId, "opted_out", { by, source: "admin", reason: "previous tool history" });
          optedOut++;
        }
      }
    }
    return { listId: list.id, rows: rows.length, contacts, optedOut, skipped };
  });
}

// Removes a list. Contacts it created that were never texted and are on no other list go with it.
export async function deleteList(db: Db, id: number): Promise<{ contactsRemoved: number }> {
  const [l] = await db.select({ id: lists.id }).from(lists).where(eq(lists.id, id));
  if (!l) throw new Error("List not found");
  const used = await db.select({ name: campaigns.name }).from(campaignLists).innerJoin(campaigns, eq(campaigns.id, campaignLists.campaignId)).where(eq(campaignLists.listId, id));
  if (used.length) throw new Error(`Used by campaign ${used.map((u) => u.name).join(", ")}. Delete that campaign first.`);
  return db.transaction(async (txn) => {
    const tx = txn as unknown as Db;
    const members = await tx.select({ ownerId: listMembers.ownerId }).from(listMembers).where(eq(listMembers.listId, id));
    await tx.delete(listMembers).where(eq(listMembers.listId, id));
    await tx.delete(lists).where(eq(lists.id, id));
    let contactsRemoved = 0;
    await inBatches(
      members.map((m) => m.ownerId),
      async (part) => {
        const untouched = await tx
          .select({ id: owners.id })
          .from(owners)
          .where(
            and(
              inArray(owners.id, part),
              eq(owners.status, "new"),
              isNull(owners.firstTextAt),
              isNull(owners.lastMessageAt),
              sql`not exists (select 1 from list_members x where x.owner_id = ${owners.id})`,
              sql`not exists (select 1 from campaign_targets x where x.owner_id = ${owners.id})`,
              sql`not exists (select 1 from messages x where x.owner_id = ${owners.id})`,
              sql`not exists (select 1 from status_history x where x.owner_id = ${owners.id})`,
              sql`not exists (select 1 from followups x where x.owner_id = ${owners.id})`,
            ),
          );
        const gone = untouched.map((o) => o.id);
        if (!gone.length) return;
        await tx.delete(phones).where(inArray(phones.ownerId, gone));
        await tx.delete(properties).where(inArray(properties.ownerId, gone));
        await tx.delete(owners).where(inArray(owners.id, gone));
        contactsRemoved += gone.length;
      },
    );
    return { contactsRemoved };
  });
}

export async function listLists(db: Db): Promise<ListRow[]> {
  const rows = await db
    .select({
      id: lists.id,
      name: lists.name,
      importedAt: lists.importedAt,
      importedBy: lists.importedBy,
      rowCount: lists.rowCount,
      contacts: sql<number>`(select count(*)::int from list_members lm where lm.list_id = lists.id)`,
      newContacts: sql<number>`(select count(*)::int from list_members lm where lm.list_id = lists.id and lm.is_new)`,
      inCampaign: sql<string | null>`(select string_agg(c.name, ', ') from campaign_lists cl join campaigns c on c.id = cl.campaign_id where cl.list_id = lists.id)`,
      realContacts: sql<number>`(select count(*)::int from list_members lm join owners o on o.id = lm.owner_id where lm.list_id = lists.id and (o.source is null or o.source not in ('sample', 'practice')))`,
    })
    .from(lists)
    .orderBy(desc(lists.id));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    importedAt: r.importedAt.toISOString(),
    importedBy: r.importedBy,
    rows: r.rowCount,
    contacts: r.contacts,
    newContacts: r.newContacts,
    inCampaign: r.inCampaign,
    practice: r.contacts > 0 && r.realContacts === 0,
  }));
}
