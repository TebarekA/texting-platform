import { and, asc, desc, eq, gte, ilike, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { campaignTargets, campaigns, checkboxEvents, followups, leadDecisions, listMembers, lists, messages, owners, phones, properties, statusHistory, users } from "../db/schema";
import type { Db } from "../db/client";
import type { Actor } from "./send";
import { threadPhone } from "./send";
import { canBeTexted, cancelFollowups, changeStatus, checkboxCount, type StatusSource } from "./status";
import { enterFollowup } from "./followups";
import { realOnly } from "./practice";
import { latestDecision } from "./crm";
import { now } from "./clock";
import { normalizePhone } from "../../shared/phone";
import { NEVER_TEXT, OUT_OF_TASKS } from "../../shared/statuses";
import { seesAll } from "../../shared/permissions";
import type { ContactDetail, ContactListItem, InboxQuery, SettingsShape } from "../../shared/types";

type Owner = typeof owners.$inferSelect;

const LAST_TEXT = sql<string | null>`(select m.text from messages m where m.owner_id = owners.id order by m.id desc limit 1)`;
const LAST_DIR = sql<string | null>`(select m.direction from messages m where m.owner_id = owners.id order by m.id desc limit 1)`;
const FIRST_PHONE = sql<string | null>`(select p.phone from phones p where p.owner_id = owners.id order by (p.status = 'active') desc, p.position, p.id limit 1)`;
const CB_COUNT = sql<number>`((owners.cb_timeline_at is not null)::int + (owners.cb_condition_at is not null)::int + (owners.cb_motivation_at is not null)::int + (owners.cb_price_at is not null)::int)`;

// A VA's own contacts, plus unassigned ones in her campaigns: what My Tasks is built from. Admins get everything.
export function visibleTo(actor: Actor): SQL | undefined {
  if (actor.role === "admin") return undefined;
  return or(
    eq(owners.assignedUserId, actor.id),
    and(isNull(owners.assignedUserId), sql`exists (select 1 from campaigns c where c.id = owners.first_campaign_id and c.agent_ids @> ${JSON.stringify([actor.id])}::jsonb)`),
  );
}

// Inbox and Contacts: the same, unless the login has "All conversations" (role control), which shows every VA's.
export function browsableBy(actor: Actor): SQL | undefined {
  return seesAll(actor) ? undefined : visibleTo(actor);
}

export function canSee(actor: Actor, o: Pick<Owner, "assignedUserId">): boolean {
  return seesAll(actor) || o.assignedUserId === actor.id || o.assignedUserId == null;
}

const listColumns = {
  id: owners.id,
  name: owners.fullName,
  status: owners.status,
  unread: owners.unread,
  unanswered: owners.unanswered,
  unansweredSince: owners.unansweredSince,
  lastMessageAt: owners.lastMessageAt,
  assignedUserId: owners.assignedUserId,
  snoozeUntil: owners.snoozeUntil,
  assignedName: users.firstName,
  assignedFull: users.name,
  campaignName: campaigns.name,
  phone: FIRST_PHONE,
  lastText: LAST_TEXT,
  lastDirection: LAST_DIR,
  checkboxes: CB_COUNT,
};

function toItem(r: any): ContactListItem {
  return {
    id: r.id,
    name: r.name,
    phone: r.phone,
    status: r.status,
    unread: r.unread,
    unanswered: r.unanswered,
    unansweredSince: r.unansweredSince ? r.unansweredSince.toISOString() : null,
    lastText: r.lastText,
    lastDirection: r.lastDirection,
    lastMessageAt: r.lastMessageAt ? r.lastMessageAt.toISOString() : null,
    checkboxes: Number(r.checkboxes ?? 0),
    assignedUserId: r.assignedUserId,
    assignedName: r.assignedName ?? r.assignedFull ?? null,
    campaignName: r.campaignName ?? null,
    snoozeUntil: r.snoozeUntil ? r.snoozeUntil.toISOString() : null,
  };
}

export function contactQuery(db: Db) {
  return db.select(listColumns).from(owners).leftJoin(users, eq(users.id, owners.assignedUserId)).leftJoin(campaigns, eq(campaigns.id, owners.firstCampaignId));
}

export { toItem as toContactItem };

// The inbox: every contact that has a conversation (a message either way), with the filters of §5.8.
// The search box: a name, part of a phone number, part of an address, or a contact's own number written as #641.
function searchCond(search: string | undefined): SQL | undefined {
  const s = (search ?? "").trim();
  if (!s) return undefined;
  const byId = /^#(\d{1,9})$/.exec(s);
  if (byId) return eq(owners.id, Number(byId[1]));
  const digits = s.replace(/\D/g, "");
  return or(
    ilike(owners.fullName, `%${s}%`),
    digits.length >= 3 ? sql`exists (select 1 from phones p where p.owner_id = owners.id and p.phone like ${"%" + digits + "%"})` : undefined,
    sql`exists (select 1 from properties pr where pr.owner_id = owners.id and pr.address ilike ${"%" + s + "%"})`,
  );
}

export async function listInbox(db: Db, actor: Actor, q: InboxQuery, limit = 300, cfg?: SettingsShape, offset = 0): Promise<ContactListItem[]> {
  const conds: (SQL | undefined)[] = [browsableBy(actor), cfg ? realOnly(cfg) : undefined, sql`${owners.lastMessageAt} is not null`];
  const filter = q.filter ?? "all";
  if (filter === "opted_out") conds.push(eq(owners.status, "opted_out"));
  else if (filter === "excluded") conds.push(sql`${owners.status} like 'excluded_%'`);
  else {
    if (!q.status) conds.push(sql`${owners.status} <> 'opted_out' and ${owners.status} not like 'excluded_%'`);
    if (filter === "unread") conds.push(eq(owners.unread, true));
    if (filter === "unanswered") conds.push(eq(owners.unanswered, true));
  }
  if (q.status) conds.push(eq(owners.status, q.status));
  if (q.agentId && seesAll(actor)) conds.push(eq(owners.assignedUserId, q.agentId));
  if (q.campaignId) conds.push(eq(owners.firstCampaignId, q.campaignId));
  if (q.firstFrom) conds.push(gte(owners.firstTextAt, new Date(q.firstFrom)));
  if (q.firstTo) conds.push(lte(owners.firstTextAt, new Date(q.firstTo + "T23:59:59.999Z")));
  if (q.lastFrom) conds.push(gte(owners.lastMessageAt, new Date(q.lastFrom)));
  if (q.lastTo) conds.push(lte(owners.lastMessageAt, new Date(q.lastTo + "T23:59:59.999Z")));
  conds.push(searchCond(q.search));
  const rows = await contactQuery(db)
    .where(and(...conds))
    .orderBy(desc(owners.unanswered), desc(owners.lastMessageAt), desc(owners.id))
    .limit(limit)
    .offset(offset);
  return rows.map(toItem);
}

// The Contacts page: everyone, texted or not.
export async function listContacts(db: Db, actor: Actor, q: { search?: string; status?: string; listId?: number; agentId?: number }, limit = 300, cfg?: SettingsShape, offset = 0): Promise<ContactListItem[]> {
  const conds: (SQL | undefined)[] = [browsableBy(actor), cfg ? realOnly(cfg) : undefined];
  if (q.status) conds.push(eq(owners.status, q.status));
  if (q.agentId && seesAll(actor)) conds.push(eq(owners.assignedUserId, q.agentId));
  if (q.listId) conds.push(sql`exists (select 1 from list_members lm where lm.owner_id = owners.id and lm.list_id = ${q.listId})`);
  conds.push(searchCond(q.search));
  const rows = await contactQuery(db)
    .where(and(...conds))
    .orderBy(desc(owners.id))
    .limit(limit)
    .offset(offset);
  return rows.map(toItem);
}

async function loadVisible(db: Db, actor: Actor, id: number): Promise<Owner> {
  const [o] = await db.select().from(owners).where(eq(owners.id, id));
  if (!o) throw new Error("Contact not found");
  if (!seesAll(actor) && o.assignedUserId != null && o.assignedUserId !== actor.id) throw new Error("This contact belongs to another VA");
  return o;
}

export async function getContact(db: Db, cfg: SettingsShape, actor: Actor, id: number, markRead = true): Promise<ContactDetail> {
  const o = await loadVisible(db, actor, id);
  const phoneRows = await db.select().from(phones).where(eq(phones.ownerId, id)).orderBy(asc(phones.position), asc(phones.id));
  const props = await db.select().from(properties).where(eq(properties.ownerId, id)).orderBy(asc(properties.id));
  const msgs = await db.select().from(messages).where(eq(messages.ownerId, id)).orderBy(asc(messages.id));
  const fus = await db.select().from(followups).where(eq(followups.ownerId, id)).orderBy(asc(followups.id));
  const hist = await db.select().from(statusHistory).where(eq(statusHistory.ownerId, id)).orderBy(desc(statusHistory.id)).limit(50);
  const appearances = await db
    .select({ id: lists.id, name: lists.name, importedAt: lists.importedAt })
    .from(listMembers)
    .innerJoin(lists, eq(lists.id, listMembers.listId))
    .where(eq(listMembers.ownerId, id))
    .orderBy(asc(lists.id));
  const [assigned] = o.assignedUserId ? await db.select().from(users).where(eq(users.id, o.assignedUserId)) : [];
  const [camp] = o.firstCampaignId ? await db.select({ id: campaigns.id, name: campaigns.name }).from(campaigns).where(eq(campaigns.id, o.firstCampaignId)) : [];
  if (markRead && o.unread) await db.update(owners).set({ unread: false }).where(eq(owners.id, id));

  const phoneById = new Map(phoneRows.map((p) => [p.id, p.phone]));
  const active = phoneRows.filter((p) => p.status === "active").length;
  const textable = canBeTexted(o, active);
  let canText = textable;
  // An excluded contact's conversation is over; a new first text can still come after the repeat gap.
  if (textable.ok && o.status.startsWith("excluded_")) canText = { ok: false, reason: "Excluded" };
  if (textable.ok && !o.lastInboundAt) canText = { ok: false, reason: "They have not replied yet" };
  if (textable.ok && o.lastInboundAt) {
    const tp = await threadPhone(db, id);
    if (!tp || tp.status !== "active") canText = { ok: false, reason: "The phone they wrote from is no longer usable" };
  }

  // The next script step not yet done: checkbox steps follow the checkboxes; the rest are offered in order.
  const boxes: Record<string, string | null> = {
    timeline: o.cbTimelineAt?.toISOString() ?? null,
    condition: o.cbConditionAt?.toISOString() ?? null,
    motivation: o.cbMotivationAt?.toISOString() ?? null,
    price: o.cbPriceAt?.toISOString() ?? null,
  };
  const usedSteps = new Set(
    (await db.execute(sql`select distinct t.script_step as step from messages m join templates t on t.id = m.template_id where m.owner_id = ${id} and t.script_step is not null`).then((r: any) => (r.rows ?? r) as { step: string }[])).map((r) => r.step),
  );
  let nextStep: string | null = null;
  for (const step of cfg.scriptSteps) {
    if (step.id === "which_property" && props.length < 2) continue;
    const done = step.checkbox ? Boolean(boxes[step.checkbox]) : usedSteps.has(step.id);
    if (!done) {
      nextStep = step.id;
      break;
    }
  }

  const [startNote] = o.status === "opted_out" ? await db.execute(sql`select at from opt_outs where source = 'start' and phone in (select phone from phones where owner_id = ${id}) order by id desc limit 1`).then((r: any) => (r.rows ?? r) as { at: string }[]) : [];

  return {
    id: o.id,
    fullName: o.fullName,
    firstName: o.firstName,
    lastName: o.lastName,
    mailingAddress: o.mailingAddress,
    mailingCity: o.mailingCity,
    mailingState: o.mailingState,
    mailingZip: o.mailingZip,
    status: o.status,
    assignedUserId: o.assignedUserId,
    assignedName: assigned ? assigned.firstName || assigned.name : null,
    campaign: camp ?? null,
    ourNumber: o.ourNumber,
    unanswered: o.unanswered,
    snoozeUntil: o.snoozeUntil ? o.snoozeUntil.toISOString() : null,
    excludedReason: o.excludedReason,
    checkboxes: boxes,
    phones: phoneRows.map((p) => ({ id: p.id, phone: p.phone, status: p.status, position: p.position, lineType: p.lineType })),
    properties: props.map((p) => ({ id: p.id, address: p.address, city: p.city, state: p.state, zip: p.zip })),
    lists: appearances.map((l) => ({ id: l.id, name: l.name, importedAt: l.importedAt.toISOString() })),
    messages: msgs.map((m) => ({
      id: m.id,
      direction: m.direction,
      kind: m.kind,
      text: m.text,
      status: m.status,
      errorCode: m.errorCode,
      sentBy: m.sentBy,
      phone: (m.phoneId && phoneById.get(m.phoneId)) || (m.direction === "inbound" ? m.fromNumber : m.toNumber),
      at: (m.sentAt ?? m.createdAt).toISOString(),
    })),
    followups: fus.map((f) => ({ id: f.id, kind: f.kind, number: f.number, dueAt: f.dueAt.toISOString(), sentAt: f.sentAt?.toISOString() ?? null, cancelledAt: f.cancelledAt?.toISOString() ?? null })),
    history: hist.map((h) => ({ from: h.fromStatus, to: h.toStatus, by: h.byUser, source: h.source, reason: h.reason, at: h.at.toISOString() })),
    canText,
    nextStep,
    optedOutNote: startNote ? `Owner replied START on ${new Date(startNote.at).toLocaleDateString("en-US")}` : null,
    leadDecision: await latestDecision(db, id),
  };
}

// ---- edits (Contacts page) ---------------------------------------------------------------------------------

export async function updateContact(db: Db, actor: Actor, id: number, patch: { fullName?: string; firstName?: string | null; lastName?: string | null }): Promise<void> {
  await loadVisible(db, actor, id);
  if (patch.fullName !== undefined && !patch.fullName.trim()) throw new Error("Name cannot be empty");
  await db
    .update(owners)
    .set({ fullName: patch.fullName?.trim(), firstName: patch.firstName === undefined ? undefined : patch.firstName?.trim() || null, lastName: patch.lastName === undefined ? undefined : patch.lastName?.trim() || null })
    .where(eq(owners.id, id));
}

export async function addPhone(db: Db, actor: Actor, id: number, raw: string): Promise<void> {
  await loadVisible(db, actor, id);
  const phone = normalizePhone(raw);
  if (!phone) throw new Error("Enter a 10-digit US number");
  const [taken] = await db.select().from(phones).where(eq(phones.phone, phone));
  if (taken) throw new Error(taken.ownerId === id ? "Already on this contact" : "That number belongs to another contact");
  const [{ max }] = await db.select({ max: sql<number>`coalesce(max(${phones.position}), 0)::int` }).from(phones).where(eq(phones.ownerId, id));
  await db.insert(phones).values({ ownerId: id, phone, position: max + 1, status: "active" });
}

export async function removePhone(db: Db, actor: Actor, id: number, phoneId: number): Promise<void> {
  await loadVisible(db, actor, id);
  const [p] = await db.select().from(phones).where(and(eq(phones.id, phoneId), eq(phones.ownerId, id)));
  if (!p) throw new Error("Phone not found");
  const [used] = await db.select({ id: messages.id }).from(messages).where(eq(messages.phoneId, phoneId)).limit(1);
  if (used) throw new Error("That number has texts on it and stays for the record");
  if (p.status === "opted_out") throw new Error("Opted-out numbers stay on file");
  await db.delete(phones).where(eq(phones.id, phoneId));
}

export async function addProperty(db: Db, actor: Actor, id: number, p: { address: string; city?: string; state?: string; zip?: string }): Promise<void> {
  await loadVisible(db, actor, id);
  if (!p.address?.trim()) throw new Error("Address");
  await db.insert(properties).values({ ownerId: id, address: p.address.trim(), city: p.city?.trim() || null, state: p.state?.trim() || null, zip: p.zip?.trim() || null });
}

export async function removeProperty(db: Db, actor: Actor, id: number, propertyId: number): Promise<void> {
  await loadVisible(db, actor, id);
  await db.delete(properties).where(and(eq(properties.id, propertyId), eq(properties.ownerId, id)));
}

// Move contacts (one, or everything a filter shows) to another VA. With an actor, only the contacts that login
// can see in Contacts are moved: an admin's are all of them.
export async function reassign(db: Db, ids: number[], userId: number | null, actor?: Actor): Promise<number> {
  if (!ids.length) return 0;
  if (userId != null) {
    const [u] = await db.select().from(users).where(eq(users.id, userId));
    if (!u || !u.active) throw new Error("User not found");
  }
  const rows = await db
    .update(owners)
    .set({ assignedUserId: userId })
    .where(and(inArray(owners.id, ids), actor ? browsableBy(actor) : undefined))
    .returning({ id: owners.id });
  return rows.length;
}

export async function snooze(db: Db, actor: Actor, id: number, until: string | null): Promise<void> {
  await loadVisible(db, actor, id);
  const d = until ? new Date(until) : null;
  if (d && Number.isNaN(d.getTime())) throw new Error("Pick a date");
  await db.update(owners).set({ snoozeUntil: d }).where(eq(owners.id, id));
}

// The VA's own status choices. Everything else is set by the platform. Follow-Up by hand also books nudge 1.
export async function setStatusByUser(db: Db, actor: Actor, id: number, to: string, reason?: string, cfg?: SettingsShape): Promise<void> {
  const o = await loadVisible(db, actor, id);
  if (to === "opted_out") throw new Error("Use Opted out");
  if (to.startsWith("excluded_")) throw new Error("Use Exclude");
  if (o.status === "opted_out" && actor.role !== "admin") throw new Error("Only an admin can reverse Opted Out");
  const change = { by: actor.name, source: (o.status === "opted_out" ? "admin" : actor.role === "admin" ? "admin" : "agent") as StatusSource, reason };
  if (to === "followup") {
    if (!o.lastInboundAt) throw new Error("They have not replied yet");
    if (!cfg) throw new Error("Settings needed for Follow-Up");
    await enterFollowup(db, cfg, id, change);
  } else await changeStatus(db, id, to, change);
}

// Wipes a contact's texts so the phone can get a first text again. For test phones (admin only).
export async function resetContact(db: Db, id: number): Promise<{ messages: number }> {
  const [o] = await db.select().from(owners).where(eq(owners.id, id));
  if (!o) throw new Error("Contact not found");
  // Back in the queue of one campaign only (rule S13): the one that texted them, else their first.
  const targets = await db.select({ id: campaignTargets.id, campaignId: campaignTargets.campaignId }).from(campaignTargets).where(eq(campaignTargets.ownerId, id)).orderBy(asc(campaignTargets.id));
  const keep = targets.find((t) => t.campaignId === o.firstCampaignId) ?? targets[0];
  for (const t of targets) {
    const pending = t.id === keep?.id;
    await db
      .update(campaignTargets)
      .set({ state: pending ? "pending" : "suppressed", phoneId: null, messageId: null, reason: pending ? null : "in another campaign", waitUntil: null, updatedAt: now() })
      .where(eq(campaignTargets.id, t.id));
  }
  await db.delete(followups).where(eq(followups.ownerId, id));
  const removed = await db.delete(messages).where(eq(messages.ownerId, id)).returning({ id: messages.id });
  await db.delete(leadDecisions).where(eq(leadDecisions.ownerId, id));
  await db.delete(statusHistory).where(eq(statusHistory.ownerId, id));
  await db.delete(checkboxEvents).where(eq(checkboxEvents.ownerId, id));
  await db.update(phones).set({ status: "active" }).where(eq(phones.ownerId, id));
  await db
    .update(owners)
    .set({
      status: "new",
      statusSetBy: null,
      statusSetAt: null,
      firstTextAt: null,
      firstCampaignId: null,
      ourNumber: null,
      assignedUserId: null,
      cbTimelineAt: null,
      cbConditionAt: null,
      cbMotivationAt: null,
      cbPriceAt: null,
      unread: false,
      unanswered: false,
      unansweredSince: null,
      lastInboundAt: null,
      lastOutboundAt: null,
      lastMessageAt: null,
      snoozeUntil: null,
      excludedReason: null,
      crmSentAt: null,
    })
    .where(eq(owners.id, id));
  return { messages: removed.length };
}

export { cancelFollowups, checkboxCount, NEVER_TEXT, OUT_OF_TASKS };
