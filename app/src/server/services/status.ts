import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { campaignTargets, checkboxEvents, followups, optOuts, owners, phones, statusHistory } from "../db/schema";
import type { Db } from "../db/client";
import { now } from "./clock";
import { CHECKBOXES, NEVER_TEXT, NO_REPLY_NEEDED, STATUS_IDS, type CheckboxId } from "../../shared/statuses";
import type { SettingsShape } from "../../shared/types";

export type StatusSource = "agent" | "platform" | "admin";

export interface StatusChange {
  by: string;
  source: StatusSource;
  reason?: string | null;
}

type Owner = typeof owners.$inferSelect;

export function checkboxCount(o: Pick<Owner, "cbTimelineAt" | "cbConditionAt" | "cbMotivationAt" | "cbPriceAt">): number {
  return [o.cbTimelineAt, o.cbConditionAt, o.cbMotivationAt, o.cbPriceAt].filter(Boolean).length;
}

export async function cancelFollowups(db: Db, ownerId: number, reason: string, kind?: "no_response" | "conversation"): Promise<void> {
  await db
    .update(followups)
    .set({ cancelledAt: now(), cancelReason: reason })
    .where(and(eq(followups.ownerId, ownerId), isNull(followups.sentAt), isNull(followups.cancelledAt), kind ? eq(followups.kind, kind) : undefined));
}

async function suppressTargets(db: Db, ownerId: number, reason: string): Promise<void> {
  await db
    .update(campaignTargets)
    .set({ state: "suppressed", reason, updatedAt: now() })
    .where(and(eq(campaignTargets.ownerId, ownerId), eq(campaignTargets.state, "pending")));
}

// The one place a contact's status changes. Every change is written to status_history.
// Opted Out can only be reversed by an admin, with a reason (rule S4).
// `known` is the contact as the caller has just read it, which saves reading it again.
export async function changeStatus(db: Db, ownerId: number, to: string, change: StatusChange, known?: Pick<Owner, "status">): Promise<boolean> {
  if (!STATUS_IDS.includes(to)) throw new Error("Unknown status");
  const o = known ?? (await db.select().from(owners).where(eq(owners.id, ownerId)))[0];
  if (!o) throw new Error("Contact not found");
  if (o.status === to) return false;
  if (o.status === "opted_out") {
    if (change.source !== "admin") throw new Error("Only an admin can reverse Opted Out");
    if (!change.reason?.trim()) throw new Error("Give a reason for reversing Opted Out");
  }
  const at = now();
  const closing = NO_REPLY_NEEDED.includes(to) || to === "sent_to_crm";
  await db
    .update(owners)
    .set({
      status: to,
      statusSetBy: change.by,
      statusSetAt: at,
      ...(closing ? { unanswered: false, unansweredSince: null } : {}),
      ...(to.startsWith("excluded_") ? { excludedReason: change.reason ?? to.replace("excluded_", "").replace("_", " ") } : {}),
      ...(to === "sent_to_crm" ? { crmSentAt: at } : {}),
    })
    .where(eq(owners.id, ownerId));
  await db.insert(statusHistory).values({ ownerId, fromStatus: o.status, toStatus: to, byUser: change.by, source: change.source, reason: change.reason ?? null, at });

  if (to === "opted_out") {
    // Company-wide and permanent: no phone of this contact is texted again, from any number.
    await db.update(phones).set({ status: "opted_out" }).where(eq(phones.ownerId, ownerId));
    await cancelFollowups(db, ownerId, "opted out");
    await suppressTargets(db, ownerId, "opted out");
  } else if (o.status === "opted_out") {
    await db.update(phones).set({ status: "active" }).where(and(eq(phones.ownerId, ownerId), eq(phones.status, "opted_out")));
  }
  if (to === "excluded_hostile" || to === "excluded_other" || to === "not_interested" || to === "sold" || to === "listed" || to === "sent_to_crm" || to === "failed_text") {
    await cancelFollowups(db, ownerId, `status ${to}`);
    await suppressTargets(db, ownerId, `status ${to}`);
  }
  return true;
}

// An opt-out the VA reads in the owner's own words ("leave me alone"): same effect as STOP.
// `recordAs` names where the opt-out came from when it is neither a keyword nor a person's click (Telnyx's own block).
export async function markOptedOut(
  db: Db,
  ownerId: number,
  by: string,
  source: StatusSource,
  note: string,
  keyword: string | null = null,
  ourNumber: string | null = null,
  phone?: string,
  recordAs?: string,
): Promise<void> {
  const list = await db.select().from(phones).where(eq(phones.ownerId, ownerId));
  const targets = phone ? list.filter((p) => p.phone === phone) : list;
  for (const p of targets.length ? targets : list) {
    await db.insert(optOuts).values({ phone: p.phone, source: recordAs ?? (source === "platform" ? "keyword" : "manual"), keyword, ourNumber, note, at: now() });
  }
  await changeStatus(db, ownerId, "opted_out", { by, source, reason: note });
}

// The Exclude button. Wrong number moves the contact on to their next phone, if they have one.
export async function excludeContact(db: Db, ownerId: number, reason: "wrong_number" | "hostile" | "other", by: string, source: StatusSource, note?: string): Promise<{ nextPhone: string | null }> {
  const [o] = await db.select().from(owners).where(eq(owners.id, ownerId));
  if (!o) throw new Error("Contact not found");
  if (o.status === "opted_out") throw new Error("Contact is opted out");
  if (reason !== "wrong_number") {
    await changeStatus(db, ownerId, `excluded_${reason}`, { by, source, reason: note?.trim() || reason });
    return { nextPhone: null };
  }
  const list = await db.select().from(phones).where(eq(phones.ownerId, ownerId)).orderBy(asc(phones.position), asc(phones.id));
  const current = list.find((p) => p.status === "active");
  if (current) await db.update(phones).set({ status: "wrong_number" }).where(eq(phones.id, current.id));
  const next = list.find((p) => p.status === "active" && p.id !== current?.id) ?? null;
  await changeStatus(db, ownerId, "excluded_wrong_number", { by, source, reason: note?.trim() || `wrong number ${current?.phone ?? ""}`.trim() });
  await cancelFollowups(db, ownerId, "wrong number");
  if (next) {
    // The wrong person never was our contact: the owner gets a first text on the next phone, as a new thread.
    await db
      .update(owners)
      .set({ unanswered: false, unansweredSince: null, unread: false, cbTimelineAt: null, cbConditionAt: null, cbMotivationAt: null, cbPriceAt: null })
      .where(eq(owners.id, ownerId));
    const reset = await db
      .update(campaignTargets)
      .set({ state: "pending", phoneId: null, messageId: null, reason: "next phone after wrong number", updatedAt: now() })
      .where(eq(campaignTargets.ownerId, ownerId))
      .returning({ id: campaignTargets.id });
    if (!reset.length && o.firstCampaignId) {
      await db.insert(campaignTargets).values({ campaignId: o.firstCampaignId, ownerId, state: "pending", reason: "next phone after wrong number" }).onConflictDoNothing();
    }
  } else await suppressTargets(db, ownerId, "wrong number, no other phone");
  return { nextPhone: next?.phone ?? null };
}

const COLUMN: Record<CheckboxId, "cbTimelineAt" | "cbConditionAt" | "cbMotivationAt" | "cbPriceAt"> = {
  timeline: "cbTimelineAt",
  condition: "cbConditionAt",
  motivation: "cbMotivationAt",
  price: "cbPriceAt",
};

// One click per box. At the configured count (3 of 4) the contact becomes a Lead by itself.
export async function setCheckbox(db: Db, cfg: SettingsShape, ownerId: number, box: string, ticked: boolean, by: string): Promise<{ count: number; becameLead: boolean }> {
  if (!CHECKBOXES.some((c) => c.id === box)) throw new Error("Unknown checkbox");
  const col = COLUMN[box as CheckboxId];
  const [o] = await db.select().from(owners).where(eq(owners.id, ownerId));
  if (!o) throw new Error("Contact not found");
  const at = now();
  if (Boolean(o[col]) !== ticked) {
    await db
      .update(owners)
      .set({ [col]: ticked ? at : null })
      .where(eq(owners.id, ownerId));
    await db.insert(checkboxEvents).values({ ownerId, box, ticked, byUser: by, at });
  }
  const [after] = await db.select().from(owners).where(eq(owners.id, ownerId));
  const count = checkboxCount(after);
  let becameLead = false;
  const eligible = ["no_status", "interested", "followup", "no_response_quiet", "no_response"];
  if (count >= cfg.leadCheckboxes && eligible.includes(after.status)) {
    becameLead = await changeStatus(db, ownerId, "lead", { by: "platform", source: "platform", reason: `${count} of ${CHECKBOXES.length} answers collected` });
  }
  return { count, becameLead };
}

// Only a real opt-out closes a contact for good. A hostile or other exclusion ends the conversation
// but the contact may get a new first text once the repeat gap has passed (the eligibility check decides that).
export function canBeTexted(o: Pick<Owner, "status">, activePhones: number): { ok: boolean; reason: string | null } {
  if (o.status === "opted_out") return { ok: false, reason: "Opted out" };
  if (activePhones === 0) return { ok: false, reason: o.status === "excluded_wrong_number" ? "Wrong number, no other phone" : "No usable phone" };
  return { ok: true, reason: null };
}

export { NEVER_TEXT };

export async function statusCounts(db: Db): Promise<Record<string, number>> {
  const rows = await db.select({ status: owners.status, n: sql<number>`count(*)::int` }).from(owners).groupBy(owners.status);
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}
