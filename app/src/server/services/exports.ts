import { and, asc, desc, eq, gte, inArray, lte, notInArray } from "drizzle-orm";
import { messages, owners, phones, properties } from "../db/schema";
import type { Db } from "../db/client";
import { failureMeaning } from "./analytics";
import { listContacts } from "./contacts";
import { hidePractice, practiceOwnerIds } from "./practice";
import type { Actor } from "./send";
import { statusLabel } from "../../shared/statuses";
import type { SettingsShape, UndeliveredRow } from "../../shared/types";

// Plan item F: the outcomes per contact and per phone as a file, so wrong numbers and
// dispositions can be removed from future lists in the list tool by hand until the connector exists; and every
// undelivered text with Telnyx's error in plain words, so delivery problems are seen early.

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const csvLine = (cells: unknown[]) => cells.map(csvCell).join(",");

export async function undeliveredRows(db: Db, from: Date, to: Date, limit = 500, cfg?: SettingsShape): Promise<UndeliveredRow[]> {
  const hidden = cfg && hidePractice(cfg) ? await practiceOwnerIds(db) : [];
  const rows = await db
    .select({ id: messages.id, at: messages.createdAt, to: messages.toNumber, from: messages.fromNumber, kind: messages.kind, code: messages.errorCode, text: messages.errorText, ownerId: messages.ownerId })
    .from(messages)
    .where(and(eq(messages.direction, "outbound"), eq(messages.status, "failed"), gte(messages.createdAt, from), lte(messages.createdAt, to), hidden.length ? notInArray(messages.ownerId, hidden) : undefined))
    .orderBy(desc(messages.id))
    .limit(limit);
  const ids = [...new Set(rows.map((r) => r.ownerId).filter((x): x is number => x != null))];
  const people = ids.length ? await db.select({ id: owners.id, name: owners.fullName }).from(owners).where(inArray(owners.id, ids)) : [];
  const props = ids.length ? await db.select({ ownerId: properties.ownerId, address: properties.address, city: properties.city }).from(properties).where(inArray(properties.ownerId, ids)).orderBy(asc(properties.id)) : [];
  const nameOf = new Map(people.map((p) => [p.id, p.name]));
  const addressOf = new Map<number, string>();
  for (const p of props) if (!addressOf.has(p.ownerId)) addressOf.set(p.ownerId, [p.address, p.city].filter(Boolean).join(", "));
  return rows.map((r) => ({
    id: r.id,
    at: r.at.toISOString(),
    to: r.to,
    from: r.from,
    kind: r.kind,
    contact: r.ownerId != null ? (nameOf.get(r.ownerId) ?? null) : null,
    address: r.ownerId != null ? (addressOf.get(r.ownerId) ?? null) : null,
    code: r.code,
    meaning: failureMeaning(r.code, r.text),
    text: r.text,
  }));
}

export async function undeliveredCsv(db: Db, from: Date, to: Date, cfg?: SettingsShape): Promise<string> {
  const rows = await undeliveredRows(db, from, to, 50000, cfg);
  const lines = [csvLine(["Time", "Phone", "Contact", "Property", "Our number", "Kind", "Error code", "Meaning", "Telnyx detail"])];
  for (const r of rows) lines.push(csvLine([r.at, r.to, r.contact, r.address, r.from, r.kind, r.code, r.meaning, r.text]));
  return lines.join("\r\n");
}

// One row per phone, so a wrong number shows against the number it was; the filters are the Contacts page's.
export async function contactsCsv(db: Db, actor: Actor, q: { search?: string; status?: string; listId?: number; agentId?: number }, cfg?: SettingsShape): Promise<string> {
  const items = await listContacts(db, actor, q, 50000, cfg);
  const ids = items.map((i) => i.id);
  const ph = ids.length ? await db.select().from(phones).where(inArray(phones.ownerId, ids)).orderBy(asc(phones.ownerId), asc(phones.position)) : [];
  const props = ids.length ? await db.select().from(properties).where(inArray(properties.ownerId, ids)).orderBy(asc(properties.id)) : [];
  const more = ids.length
    ? await db.select({ id: owners.id, firstTextAt: owners.firstTextAt, lastMessageAt: owners.lastMessageAt, excludedReason: owners.excludedReason }).from(owners).where(inArray(owners.id, ids))
    : [];
  const extra = new Map(more.map((o) => [o.id, o]));
  const lines = [csvLine(["Name", "Properties", "Phone", "Phone status", "Status", "Campaign", "VA", "First text", "Last text", "Note"])];
  for (const c of items) {
    const mine = ph.filter((p) => p.ownerId === c.id);
    const addresses = props
      .filter((p) => p.ownerId === c.id)
      .map((p) => [p.address, p.city, p.state, p.zip].filter(Boolean).join(" "))
      .join(" | ");
    const o = extra.get(c.id);
    const tail = [statusLabel(c.status), c.campaignName ?? "", c.assignedName ?? "", o?.firstTextAt?.toISOString() ?? "", o?.lastMessageAt?.toISOString() ?? "", o?.excludedReason ?? ""];
    if (!mine.length) lines.push(csvLine([c.name, addresses, "", "", ...tail]));
    for (const p of mine) lines.push(csvLine([c.name, addresses, p.phone, p.status, ...tail]));
  }
  return lines.join("\r\n");
}
