import { and, asc, desc, eq, inArray, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import { followups, messages, owners } from "../db/schema";
import type { AppContext } from "../app";
import { campaignsFor, noResponseDueByCampaign, sendCounters, sendingStatus, type Actor } from "./send";
import { contactQuery, toContactItem, visibleTo } from "./contacts";
import { now } from "./clock";
import { realOnly } from "./practice";
import { NEVER_TEXT, OUT_OF_TASKS } from "../../shared/statuses";
import type { FollowupItem, TasksResponse } from "../../shared/types";

// My Tasks: the VA's day in six lists, worked top to bottom. The order is the recommended priority,
// not a gate: new first texts are always available, whatever else is due.
// The lists do not depend on each other, so they are read together: every trip to the database costs the same wait.
export async function getTasks(ctx: AppContext, actor: Actor): Promise<TasksResponse> {
  const { db } = ctx;
  const cfg = await ctx.settings.get();
  const client = await ctx.telnyx();
  const at = now();
  const notSnoozed = or(isNull(owners.snoozeUntil), lte(owners.snoozeUntil, at));

  const [replies, leads, dueRows, noStatus, noResponse, mine, lastRows, counters] = await Promise.all([
    // 1. Replies: owners who wrote and have not been answered. More answers collected first, then longest waiting.
    contactQuery(db)
      .where(and(visibleTo(actor), realOnly(cfg), eq(owners.unanswered, true), notInArray(owners.status, NEVER_TEXT), notSnoozed))
      .orderBy(
        desc(sql`((owners.cb_timeline_at is not null)::int + (owners.cb_condition_at is not null)::int + (owners.cb_motivation_at is not null)::int + (owners.cb_price_at is not null)::int)`),
        asc(owners.unansweredSince),
      )
      .limit(200),
    // 2. Leads to send: 3 of 4 answers, not yet sent or held by the VA.
    contactQuery(db)
      .where(and(visibleTo(actor), realOnly(cfg), eq(owners.status, "lead"), notSnoozed, sql`not exists (select 1 from lead_decisions ld where ld.owner_id = owners.id)`))
      .orderBy(asc(owners.statusSetAt))
      .limit(200),
    // 3. Follow-ups due: they replied, then went quiet.
    db
      .select({ id: followups.id, ownerId: followups.ownerId, number: followups.number, dueAt: followups.dueAt })
      .from(followups)
      .innerJoin(owners, eq(owners.id, followups.ownerId))
      .where(
        and(
          eq(followups.kind, "conversation"),
          isNull(followups.sentAt),
          isNull(followups.cancelledAt),
          lte(followups.dueAt, at),
          eq(owners.unanswered, false),
          notInArray(owners.status, OUT_OF_TASKS),
          notSnoozed,
          visibleTo(actor),
          realOnly(cfg),
        ),
      )
      .orderBy(asc(followups.dueAt))
      .limit(200),
    // 4. No Status: a conversation happened and nobody has judged it yet.
    contactQuery(db)
      .where(and(visibleTo(actor), realOnly(cfg), eq(owners.status, "no_status"), eq(owners.unanswered, false), sql`${owners.lastOutboundAt} >= ${owners.lastInboundAt}`, notSnoozed))
      .orderBy(asc(owners.lastMessageAt))
      .limit(200),
    // 5 and 6 are click-through lists; only their size per campaign is needed here.
    noResponseDueByCampaign(db, actor, cfg),
    campaignsFor(db, cfg, actor),
    db
      .select({ to: messages.toNumber, status: messages.status, at: messages.createdAt, errorCode: messages.errorCode })
      .from(messages)
      .where(
        and(
          eq(messages.direction, "outbound"),
          // Seeded sample texts were never sent by anyone.
          sql`(${messages.telnyxId} is null or ${messages.telnyxId} not like 'sim-seed-%')`,
          actor.role === "agent" ? eq(messages.sentByUserId, actor.id) : undefined,
        ),
      )
      .orderBy(desc(messages.id))
      .limit(5),
    sendCounters(db, cfg, actor),
  ]);

  // The contacts behind the due follow-ups, in one read.
  const dueOwnerIds = [...new Set(dueRows.map((d) => d.ownerId))];
  const dueContacts = dueOwnerIds.length ? await contactQuery(db).where(inArray(owners.id, dueOwnerIds)) : [];
  const byId = new Map(dueContacts.map((r) => [r.id, r]));
  const followupsDue: FollowupItem[] = [];
  for (const f of dueRows) {
    const row = byId.get(f.ownerId);
    if (row) followupsDue.push({ ...toContactItem(row), followupId: f.id, followupNumber: f.number, dueAt: f.dueAt.toISOString() });
  }
  const dueIds = new Set(dueOwnerIds);
  const missing = noStatus.filter((r) => !dueIds.has(r.id));

  return {
    mode: client.mode,
    activation: cfg.activation,
    sending: sendingStatus(cfg),
    replies: replies.map(toContactItem),
    leadsToSend: leads.map(toContactItem),
    followupsDue,
    missingStatuses: missing.map(toContactItem),
    noResponseFollowups: { count: noResponse.reduce((a, c) => a + c.due, 0), campaigns: noResponse },
    newFirstTexts: { count: mine.reduce((a, c) => a + c.pending, 0), campaigns: mine.map((c) => ({ id: c.id, name: c.name, pending: c.pending })) },
    counters,
    last: lastRows.map((m) => ({ to: m.to, status: m.status, at: m.at.toISOString(), errorCode: m.errorCode })),
  };
}

// For the admin's oversight card and the daily email: what is still open, per VA.
export async function pendingPerAgent(ctx: AppContext): Promise<{ id: number; name: string; replies: number; leadsToSend: number; followupsDue: number; missingStatuses: number; oldestUnanswered: string | null }[]> {
  const people = await ctx.auth.listUsers();
  const out = [];
  for (const u of people.filter((p) => p.active)) {
    const t = await getTasks(ctx, { id: u.id, name: u.name, firstName: u.firstName, role: "agent" });
    if (u.role === "admin" && !t.replies.length && !t.leadsToSend.length && !t.followupsDue.length && !t.missingStatuses.length) continue;
    const oldest = t.replies.map((r) => r.unansweredSince).filter(Boolean).sort()[0] ?? null;
    out.push({ id: u.id, name: u.firstName || u.name, replies: t.replies.length, leadsToSend: t.leadsToSend.length, followupsDue: t.followupsDue.length, missingStatuses: t.missingStatuses.length, oldestUnanswered: oldest });
  }
  return out;
}
