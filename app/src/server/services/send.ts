import { and, asc, desc, eq, gte, inArray, isNull, lte, notInArray, or, sql, type SQL } from "drizzle-orm";
import { campaignTargets, campaigns, followups, messages, numbers, owners, phones, templates } from "../db/schema";
import type { Db } from "../db/client";
import type { AppContext } from "../app";
import { config } from "../config";
import { firstTextEligibility, listCampaigns } from "./campaigns";
import { scheduleNudge } from "./followups";
import { effectiveSettings } from "../../shared/restrictions";
import { checkOutboundText, type TextKind } from "./rules";
import { cancelFollowups, canBeTexted, changeStatus, markOptedOut } from "./status";
import { pickOptOutLine, pickTemplate } from "./templates";
import { hidePractice, isPracticeSource, practiceOwnerIds, realOnly } from "./practice";
import { addDaysAllowed, sendingAllowed, startOfDayInZone, nextAllowedTime } from "./time";
import { now } from "./clock";
import { TelnyxError, TelnyxUnconfirmed } from "../telnyx/live";
import { BLOCKED_BY_STOP, TMOBILE_FAMILY } from "./carriers";
import { areaCode as areaCodeOf, formatPhone } from "../../shared/phone";
import { countSegments, renderTemplate } from "../../shared/sms";
import type { NextText, Role, SendCounters, SendResult, SettingsShape } from "../../shared/types";
import { seesAll, type Permissions } from "../../shared/permissions";

export interface Actor {
  id: number;
  name: string;
  firstName: string | null;
  role: Role;
  // Role control: the switches of this login (a request always carries them; background jobs act without).
  permissions?: Permissions;
}

type Owner = typeof owners.$inferSelect;
type Phone = typeof phones.$inferSelect;
export type Message = typeof messages.$inferSelect;

const PACED: TextKind[] = ["first_text", "no_response_followup"];
// A reply inside a conversation is never held back by its number's daily limit (the owner is waiting for it); the
// account-wide limits still apply.
const UNCAPPED: string[] = ["reply", "quick_reply", "conversation_followup"];
const NEXT_PHONE_REASON = "next phone after failed delivery";
const TRY_AGAIN_REASON = "not sent, try again";
const NOT_CONFIRMED = "Telnyx did not confirm this text. It is not sent again; Telnyx's report settles it.";

// ---- counters and the rules that apply to every send -----------------------------------------------------

export async function sendCounters(db: Db, cfg: SettingsShape, actor: Actor | null): Promise<SendCounters> {
  const since = startOfDayInZone(cfg.timeZone).toISOString();
  const today = sql`${messages.createdAt} >= ${since}::timestamptz`;
  const byActor = actor ? sql`and ${messages.sentByUserId} = ${actor.id}` : sql``;
  // Pacing (S11) is a rolling window per VA: at most burstSize paced texts in any cooldownMinutes, counted over the
  // trailing window, so a slow hour needs no break and nobody catches up after a gap.
  const windowStart = new Date(now().getTime() - cfg.cooldownMinutes * 60000);
  // Three reads asked together. The four counts are one query. T-Mobile counts segments, as T-Mobile does, on every
  // company of its network (the legal names Telnyx reports), not only the ones named T-Mobile.
  const [[c], recent, on] = await Promise.all([
    db
      .select({
        g: sql<number>`(count(*) filter (where ${today}))::int`,
        mine: sql<number>`(count(*) filter (where ${today} and ${messages.kind} = 'first_text' ${byActor}))::int`,
        q: sql<number>`(count(*) filter (where ${messages.status} = 'queued'))::int`,
        tm: sql<number>`(coalesce(sum(coalesce(${messages.parts}, 1)) filter (where ${today} and ${messages.carrier} ~* ${TMOBILE_FAMILY}), 0))::int`,
      })
      .from(messages)
      .where(and(eq(messages.direction, "outbound"), or(gte(messages.createdAt, new Date(since)), eq(messages.status, "queued")))),
    db
      .select({ at: messages.clickedAt })
      .from(messages)
      .where(and(eq(messages.direction, "outbound"), inArray(messages.kind, PACED), gte(messages.clickedAt, windowStart), actor ? eq(messages.sentByUserId, actor.id) : undefined))
      .orderBy(asc(messages.clickedAt)),
    db.select().from(numbers).where(eq(numbers.enabled, true)),
  ]);
  const burstRemaining = Math.max(0, cfg.burstSize - recent.length);
  let cooldownSeconds = 0;
  if (burstRemaining === 0 && recent.length) {
    const oldest = recent[recent.length - cfg.burstSize]?.at ?? recent[0].at!;
    cooldownSeconds = Math.max(0, Math.ceil((oldest.getTime() + cfg.cooldownMinutes * 60000 - now().getTime()) / 1000));
  }
  return {
    sentToday: c.mine,
    target: cfg.targetFirstTextsPerDay,
    capacity: on.reduce((a, n) => a + (n.dailyCap ?? cfg.perNumberDailyCap), 0),
    numbersOn: on.length,
    globalSentToday: c.g,
    globalCap: cfg.globalDailyCap,
    queued: c.q,
    burstRemaining,
    cooldownSeconds,
    tmobileToday: c.tm,
  };
}

// Rules S1, S7, S11, S12 for one send of the given kind. Empty = allowed.
export function sendBlockers(cfg: SettingsShape, c: SendCounters, kind: TextKind): string[] {
  const b: string[] = [];
  const hours = sendingAllowed(cfg);
  if (!hours.ok) b.push(hours.reason!);
  if (c.globalSentToday >= cfg.globalDailyCap) b.push("Daily limit reached");
  if (c.tmobileToday >= cfg.tmobileDailyCap) b.push("T-Mobile daily limit reached");
  if (PACED.includes(kind) && c.cooldownSeconds > 0) b.push(`Cool-down ${Math.floor(c.cooldownSeconds / 60)}:${String(c.cooldownSeconds % 60).padStart(2, "0")}`);
  return b;
}

export function sendingStatus(cfg: SettingsShape): { ok: boolean; reason: string | null; nextAllowedAt: string | null } {
  const hours = sendingAllowed(cfg);
  return { ok: hours.ok, reason: hours.reason ?? null, nextAllowedAt: hours.ok ? null : nextAllowedTime(cfg).toISOString() };
}

async function usedToday(db: Db, cfg: SettingsShape): Promise<Map<string, number>> {
  const rows = await db
    .select({ from: messages.fromNumber, n: sql<number>`count(*)::int` })
    .from(messages)
    .where(and(eq(messages.direction, "outbound"), gte(messages.createdAt, startOfDayInZone(cfg.timeZone))))
    .groupBy(messages.fromNumber);
  return new Map(rows.map((u) => [u.from, u.n]));
}

type NumberRow = typeof numbers.$inferSelect;
export interface NumberPool {
  enabled: NumberRow[];
  used: Map<string, number>;
}

// The switched-on numbers and what each has sent today (two reads, asked together).
export async function numberPool(db: Db, cfg: SettingsShape): Promise<NumberPool> {
  const [enabled, used] = await Promise.all([db.select().from(numbers).where(eq(numbers.enabled, true)), usedToday(db, cfg)]);
  return { enabled, used };
}

// Rule S9: one number for the whole thread. A contact that already has a number keeps it; if that number is off
// or full, the text waits. A new contact gets the least-used enabled number, matching the area code if possible.
// A reply or a conversation follow-up goes out even when its number is at the daily limit.
export async function pickFromNumber(
  db: Db,
  cfg: SettingsShape,
  owner: Pick<Owner, "ourNumber">,
  areaCode: string | null,
  kind: string = "first_text",
  pool?: NumberPool,
): Promise<{ from: string | null; reason: string | null }> {
  const { enabled, used } = pool ?? (await numberPool(db, cfg));
  const capped = !UNCAPPED.includes(kind);
  const under = (n: NumberRow) => !capped || (used.get(n.phone) ?? 0) < (n.dailyCap ?? cfg.perNumberDailyCap);
  if (owner.ourNumber) {
    const same = enabled.find((n) => n.phone === owner.ourNumber);
    if (!same) return { from: null, reason: `Their number ${formatPhone(owner.ourNumber)} is switched off` };
    if (!under(same)) return { from: null, reason: `${formatPhone(owner.ourNumber)} reached its daily limit` };
    return { from: same.phone, reason: null };
  }
  if (!enabled.length) {
    const [any] = await db.select({ id: numbers.id }).from(numbers).limit(1);
    return { from: null, reason: any ? "No number is switched on" : "No numbers yet · Settings → Sync from Telnyx" };
  }
  const free = enabled.filter(under);
  if (!free.length) return { from: null, reason: "Every number is at its daily limit" };
  const matching = areaCode ? free.filter((n) => areaCodeOf(n.phone) === areaCode) : [];
  const pool2 = matching.length ? matching : free;
  pool2.sort((a, b) => (used.get(a.phone) ?? 0) - (used.get(b.phone) ?? 0) || a.phone.localeCompare(b.phone));
  return { from: pool2[0].phone, reason: null };
}

async function activePhones(db: Db, ownerId: number): Promise<Phone[]> {
  return db
    .select()
    .from(phones)
    .where(and(eq(phones.ownerId, ownerId), eq(phones.status, "active")))
    .orderBy(asc(phones.position), asc(phones.id));
}

// The phone a reply or follow-up goes to: the one the conversation is on.
export async function threadPhone(db: Db, ownerId: number): Promise<Phone | null> {
  const [last] = await db
    .select({ phoneId: messages.phoneId })
    .from(messages)
    .where(and(eq(messages.ownerId, ownerId), sql`${messages.phoneId} is not null`))
    .orderBy(desc(sql`case when ${messages.direction} = 'inbound' then 1 else 0 end`), desc(messages.id))
    .limit(1);
  if (!last?.phoneId) return null;
  const [p] = await db.select().from(phones).where(eq(phones.id, last.phoneId));
  return p ?? null;
}

function testPhoneBlock(mode: string, cfg: SettingsShape, phone: string): string | null {
  return mode === "live" && cfg.activation === "testing" && !config.testPhones.includes(phone) ? "Only test phones can be texted" : null;
}

// ---- what is waiting for a click --------------------------------------------------------------------------

export async function campaignsFor(db: Db, cfg: SettingsShape, actor: Actor) {
  const all = await listCampaigns(db, cfg, actor.role === "agent" ? { agentId: actor.id } : {});
  // Practice campaigns (every contact a sample or a number nobody can own) do not exist in Live.
  return all.filter((c) => c.status === "active" && !(hidePractice(cfg) && c.practice));
}

export async function nextFirstText(ctx: AppContext, actor: Actor, campaignId: number | null, templateId: number | null = null): Promise<{ next: NextText | null; blockers: string[] }> {
  const { db } = ctx;
  const cfg = await ctx.settings.get();
  const client = await ctx.telnyx();
  const live = client.mode === "live";
  // Independent reads are asked together: every trip to the database costs the same wait.
  const [mine, counters, hidden, pool] = await Promise.all([
    campaignsFor(db, cfg, actor),
    sendCounters(db, cfg, actor),
    hidePractice(cfg) ? practiceOwnerIds(db) : Promise.resolve([] as number[]),
    numberPool(db, cfg),
  ]);
  const campaign = (campaignId ? mine.find((c) => c.id === campaignId) : null) ?? mine.find((c) => c.pending > 0) ?? mine[0];
  if (!campaign) return { next: null, blockers: ["No campaign for you yet"] };
  // The campaign's own restrictions, where it has them.
  const eff = effectiveSettings(cfg, campaign.restrictions);
  const blockers = sendBlockers(eff, counters, "first_text");
  const templateIssue = campaign.problems.find((p) => p.startsWith("Needs"));
  if (templateIssue) blockers.push(templateIssue);
  if (campaign.sentToday >= campaign.dailyTarget) blockers.push("Campaign target reached today");

  for (let round = 0; round < 40; round++) {
    const targets = await db
      .select()
      .from(campaignTargets)
      .where(and(eq(campaignTargets.campaignId, campaign.id), eq(campaignTargets.state, "pending"), hidden.length ? notInArray(campaignTargets.ownerId, hidden) : undefined))
      .orderBy(asc(campaignTargets.id))
      .limit(25);
    if (!targets.length) return { next: null, blockers: [campaign.sent > 0 ? "Campaign done" : "Nothing to send"] };
    const ids = targets.map((t) => t.ownerId);
    const [ownerRows, phoneRows] = await Promise.all([
      db.select().from(owners).where(inArray(owners.id, ids)),
      db
        .select()
        .from(phones)
        .where(and(inArray(phones.ownerId, ids), eq(phones.status, "active")))
        .orderBy(asc(phones.position), asc(phones.id)),
    ]);
    for (const t of targets) {
      const owner = ownerRows.find((o) => o.id === t.ownerId);
      const active = phoneRows.filter((p) => p.ownerId === t.ownerId);
      let reason: string | null = null;
      if (!owner) reason = "contact removed";
      else {
        const e = firstTextEligibility(owner, eff);
        if (!e.ok) reason = e.reason;
        else {
          const can = canBeTexted(owner, active.length);
          if (!can.ok) reason = can.reason!.toLowerCase();
        }
      }
      if (reason) {
        await db.update(campaignTargets).set({ state: "suppressed", reason, updatedAt: now() }).where(eq(campaignTargets.id, t.id));
        continue;
      }
      const phone = active[0];
      const allowed = campaign.templateIds;
      const rotate = () => pickTemplate(db, { kind: "first_text", campaignId: campaign.id, allowedIds: allowed, live });
      const [asked, rotated, optOutLine] = await Promise.all([
        templateId ? db.select().from(templates).where(eq(templates.id, templateId)) : Promise.resolve([]),
        templateId ? Promise.resolve(null) : rotate(),
        pickOptOutLine(db, eff),
      ]);
      let tpl: typeof templates.$inferSelect | null = asked[0] ?? null;
      if (tpl && (!allowed.includes(tpl.id) || !tpl.active || tpl.kind !== "first_text" || (live && tpl.simOnly))) tpl = null;
      tpl ??= rotated ?? (templateId ? await rotate() : null);
      if (!tpl) blockers.push(live ? "Only practice templates here · add real ones before live texts" : "No template");
      const text = tpl ? renderTemplate(tpl.body, { first_name: owner!.firstName ?? "there", opt_out: optOutLine }).text : "";
      const num = await pickFromNumber(db, cfg, owner!, campaign.areaCode, "first_text", pool);
      if (!num.from) blockers.push(num.reason!);
      const guard = testPhoneBlock(client.mode, cfg, phone.phone);
      if (guard) blockers.push(guard);
      return {
        next: {
          kind: "first_text",
          ownerId: owner!.id,
          followupId: null,
          campaignId: campaign.id,
          campaignName: campaign.name,
          name: owner!.fullName,
          firstName: owner!.firstName,
          phone: phone.phone,
          template: tpl ? { id: tpl.id, name: tpl.name } : null,
          text,
          optOutLine,
          from: num.from,
          check: checkOutboundText(text, "first_text", eff),
          remaining: campaign.pending,
        },
        blockers,
      };
    }
  }
  return { next: null, blockers: ["Nothing to send"] };
}

function dueNoResponse(actor: Actor, at: Date, cfg: SettingsShape) {
  return and(
    realOnly(cfg),
    eq(followups.kind, "no_response"),
    isNull(followups.sentAt),
    isNull(followups.cancelledAt),
    lte(followups.dueAt, at),
    eq(owners.status, "no_response"),
    actor.role === "agent" ? eq(owners.assignedUserId, actor.id) : undefined,
  );
}

// A contact follows the campaign of its first text. 0 stands for contacts whose campaign no longer exists.
const followsCampaign = (campaignId: number) => (campaignId ? eq(owners.firstCampaignId, campaignId) : isNull(owners.firstCampaignId));

// The due no-response follow-ups per campaign, longest waiting first: a VA with several campaigns
// picks the one to work, as with new first texts.
export async function noResponseDueByCampaign(db: Db, actor: Actor, cfg: SettingsShape): Promise<{ id: number; name: string; due: number }[]> {
  const rows = await db
    .select({ id: owners.firstCampaignId, name: campaigns.name, due: sql<number>`count(*)::int` })
    .from(followups)
    .innerJoin(owners, eq(owners.id, followups.ownerId))
    .leftJoin(campaigns, eq(campaigns.id, owners.firstCampaignId))
    .where(dueNoResponse(actor, now(), cfg))
    .groupBy(owners.firstCampaignId, campaigns.name)
    .orderBy(sql`min(${followups.dueAt})`, asc(owners.firstCampaignId));
  return rows.map((r) => ({ id: r.id ?? 0, name: r.name ?? "No campaign", due: r.due }));
}

// The one follow-up to an owner who never replied: same number, a library template in even rotation, opt-out line.
// One campaign at a time: the one the VA picked, otherwise the one whose follow-ups have waited longest.
export async function nextNoResponseFollowup(ctx: AppContext, actor: Actor, campaignId: number | null = null): Promise<{ next: NextText | null; blockers: string[] }> {
  const { db } = ctx;
  const cfg = await ctx.settings.get();
  const client = await ctx.telnyx();
  const live = client.mode === "live";
  const at = now();
  const dueRows = (extra?: SQL) =>
    db
      .select({ f: followups, o: owners })
      .from(followups)
      .innerJoin(owners, eq(owners.id, followups.ownerId))
      .where(and(dueNoResponse(actor, at, cfg), extra))
      .orderBy(asc(followups.dueAt), asc(followups.id))
      .limit(20);
  const [counters, perCampaign, first, pool] = await Promise.all([
    sendCounters(db, cfg, actor),
    noResponseDueByCampaign(db, actor, cfg),
    dueRows(campaignId != null ? followsCampaign(campaignId) : undefined),
    numberPool(db, cfg),
  ]);
  if (!first.length) return { next: null, blockers: [campaignId != null && perCampaign.length ? "No follow-ups due in this campaign" : "No follow-ups due"] };
  const picked = campaignId ?? first[0].o.firstCampaignId ?? 0;
  const due = first.filter((r) => (r.o.firstCampaignId ?? 0) === picked);
  const remaining = perCampaign.find((c) => c.id === picked)?.due ?? due.length;
  // Rule S9 keeps a thread on its number, and a number at its daily limit sends no more of these today. Such a
  // contact waits for tomorrow: the VA is offered the next one whose number still has room, and sees the limit
  // only when no due follow-up of the campaign can go.
  const open = pool.enabled.filter((n) => (pool.used.get(n.phone) ?? 0) < (n.dailyCap ?? cfg.perNumberDailyCap)).map((n) => n.phone);
  const hasRoom = (o: Owner) => !o.ourNumber || open.includes(o.ourNumber);
  let ready = due.filter((r) => hasRoom(r.o));
  if (!ready.length && open.length && remaining > due.length) {
    ready = await dueRows(and(followsCampaign(picked), or(isNull(owners.ourNumber), inArray(owners.ourNumber, open))));
  }
  for (const { f, o } of [...ready, ...due.filter((r) => !hasRoom(r.o))]) {
    const phone = await threadPhone(db, o.id);
    if (!phone || phone.status !== "active") {
      await db.update(followups).set({ cancelledAt: now(), cancelReason: "phone no longer usable" }).where(eq(followups.id, f.id));
      continue;
    }
    // The rules of the campaign the contact follows.
    const [campRows, tpl] = await Promise.all([
      o.firstCampaignId ? db.select({ name: campaigns.name, restrictions: campaigns.restrictions }).from(campaigns).where(eq(campaigns.id, o.firstCampaignId)) : Promise.resolve([]),
      pickTemplate(db, { kind: "no_response_followup", campaignId: o.firstCampaignId, live }),
    ]);
    const camp = campRows[0];
    const eff = effectiveSettings(cfg, camp?.restrictions ?? null);
    const blockers = sendBlockers(eff, counters, "no_response_followup");
    if (!tpl) blockers.push(live ? "Only practice follow-up templates here · add real ones before live texts" : "No follow-up template");
    const optOutLine = await pickOptOutLine(db, eff);
    const text = tpl ? renderTemplate(tpl.body, { first_name: o.firstName ?? "there", opt_out: optOutLine }).text : "";
    const num = await pickFromNumber(db, cfg, o, null, "no_response_followup", pool);
    if (!num.from) blockers.push(num.reason!);
    const guard = testPhoneBlock(client.mode, cfg, phone.phone);
    if (guard) blockers.push(guard);
    return {
      next: {
        kind: "no_response_followup",
        ownerId: o.id,
        followupId: f.id,
        campaignId: o.firstCampaignId,
        campaignName: camp?.name ?? null,
        name: o.fullName,
        firstName: o.firstName,
        phone: phone.phone,
        template: tpl ? { id: tpl.id, name: tpl.name } : null,
        text,
        optOutLine,
        from: num.from,
        check: checkOutboundText(text, "no_response_followup", eff),
        remaining,
      },
      blockers,
    };
  }
  return { next: null, blockers: ["No follow-ups due"] };
}

// ---- one click = one text = one API call (rule S2) ----------------------------------------------------------

export interface SendInput {
  ownerId: number;
  kind: TextKind;
  text: string;
  templateId?: number | null;
  followupId?: number | null;
  campaignId?: number | null;
}

// One send per contact at a time. A second click that arrives while the first is still being checked is refused
// here, before it can read the same waiting target (the server is one process: numReplicas is 1).
const inFlight = new Set<number>();

// Checks a send and stores it, without asking Telnyx yet. Returns the stored text.
export async function prepareSend(ctx: AppContext, actor: Actor, input: SendInput): Promise<Message> {
  if (inFlight.has(input.ownerId)) throw new Error("Already sending");
  inFlight.add(input.ownerId);
  try {
    return await storeSend(ctx, actor, input);
  } finally {
    inFlight.delete(input.ownerId);
  }
}

export async function sendText(ctx: AppContext, actor: Actor, input: SendInput): Promise<SendResult> {
  const msg = await prepareSend(ctx, actor, input);
  return deliverToTelnyx(ctx, msg.id, msg);
}

// A send used to make about 30 trips to the database one after another. The reads that need only the request are
// now asked together, and so are the writes that do not depend on each other. Checks keep their order and wording.
async function storeSend(ctx: AppContext, actor: Actor, input: SendInput): Promise<Message> {
  const { db } = ctx;
  const cfg = await ctx.settings.get();
  const client = await ctx.telnyx();
  const kind = input.kind === "quick_reply" ? "reply" : input.kind;
  const first = kind === "first_text";
  const at = now();
  const none = Promise.resolve([] as never[]);

  const [ownerRows, active, pending, templateRows, counters, followupRows, thread, pool, asked] = await Promise.all([
    db.select().from(owners).where(eq(owners.id, input.ownerId)),
    activePhones(db, input.ownerId),
    first
      ? db
          .select()
          .from(campaignTargets)
          .where(and(eq(campaignTargets.ownerId, input.ownerId), eq(campaignTargets.state, "pending"), input.campaignId ? eq(campaignTargets.campaignId, input.campaignId) : undefined))
      : none,
    input.templateId ? db.select().from(templates).where(eq(templates.id, input.templateId)) : none,
    sendCounters(db, cfg, actor),
    kind === "no_response_followup" || kind === "conversation_followup"
      ? db
          .select()
          .from(followups)
          .where(and(eq(followups.id, input.followupId ?? -1), eq(followups.ownerId, input.ownerId)))
      : none,
    first ? Promise.resolve(null) : threadPhone(db, input.ownerId),
    numberPool(db, cfg),
    first && input.campaignId ? listCampaigns(db, cfg, { onlyId: input.campaignId }) : none,
  ]);

  const owner = ownerRows[0];
  if (!owner) throw new Error("Contact not found");
  if (isPracticeSource(owner.source) && client.mode === "live") throw new Error("Practice contacts are for Simulation only");
  const can = canBeTexted(owner, active.length);
  if (!can.ok) throw new Error(can.reason!);
  if (!seesAll(actor) && owner.assignedUserId != null && owner.assignedUserId !== actor.id) throw new Error("This contact belongs to another VA");

  // The rules that apply are the campaign's own where it has custom restrictions: the pending
  // target's campaign for a first text, the campaign the contact follows for everything else.
  const target = pending[0] ?? null;
  let campaign: Awaited<ReturnType<typeof listCampaigns>>[number] | null = null;
  let followed: { restrictions: (typeof campaigns.$inferSelect)["restrictions"]; areaCode: string | null } | null = null;
  if (first) {
    if (target) campaign = asked.find((c) => c.id === target.campaignId) ?? (await listCampaigns(db, cfg, { onlyId: target.campaignId }))[0] ?? null;
  } else if (owner.firstCampaignId) {
    followed = (await db.select({ restrictions: campaigns.restrictions, areaCode: campaigns.areaCode }).from(campaigns).where(eq(campaigns.id, owner.firstCampaignId)))[0] ?? null;
  }
  const eff = effectiveSettings(cfg, (first ? campaign?.restrictions : followed?.restrictions) ?? null);

  const blockers = sendBlockers(eff, counters, kind);
  if (blockers.length) throw new Error(blockers[0]);

  const text = input.text.trim();
  const check = checkOutboundText(text, kind, eff);
  if (!check.ok) throw new Error(check.errors.join(". "));

  let phone: Phone | null = null;
  let campaignId: number | null = null;
  let template: typeof templates.$inferSelect | null = templateRows[0] ?? null;
  const followup: typeof followups.$inferSelect | null = followupRows[0] ?? null;

  if (first) {
    if (!firstTextEligibility(owner, eff).ok) throw new Error("Already texted");
    if (!target) throw new Error("Already handled");
    if (!campaign || campaign.status !== "active") throw new Error("Campaign is not active");
    if (actor.role === "agent" && !campaign.agentIds.includes(actor.id)) throw new Error("This campaign is not yours");
    const issue = campaign.problems.find((p) => p.startsWith("Needs"));
    if (issue) throw new Error(issue);
    if (campaign.sentToday >= campaign.dailyTarget) throw new Error("Campaign target reached today");
    if (!template || template.kind !== "first_text" || !template.active || !campaign.templateIds.includes(template.id)) throw new Error("Pick one of the campaign's templates");
    if (client.mode === "live" && template.simOnly) throw new Error("Practice templates cannot be sent live");
    phone = active[0];
    campaignId = campaign.id;
  } else if (kind === "no_response_followup") {
    if (owner.status !== "no_response") throw new Error("No follow-up is due for this contact");
    if (!followup || followup.kind !== "no_response" || followup.sentAt || followup.cancelledAt) throw new Error("Already handled");
    if (followup.dueAt.getTime() > at.getTime()) throw new Error("Not due yet");
    if (!template || template.kind !== "no_response_followup" || !template.active) throw new Error("Pick a follow-up template");
    if (client.mode === "live" && template.simOnly) throw new Error("Practice templates cannot be sent live");
    phone = thread;
    campaignId = owner.firstCampaignId;
  } else {
    // A reply or a conversation follow-up: only inside a conversation the owner has taken part in.
    if (!owner.lastInboundAt) throw new Error("They have not replied yet");
    phone = thread;
    if (kind === "conversation_followup") {
      if (!followup || followup.kind !== "conversation" || followup.sentAt || followup.cancelledAt) throw new Error("Already handled");
      if (followup.dueAt.getTime() > at.getTime()) throw new Error("Not due yet");
    }
    template = template && (template.kind === "quick_reply" || template.kind === "conversation_followup") ? template : null;
  }
  if (!phone || phone.status !== "active") throw new Error("No usable phone for this contact");

  const guard = testPhoneBlock(client.mode, cfg, phone.phone);
  if (guard) throw new Error(guard);

  const area = first ? (campaign?.areaCode ?? null) : kind === "no_response_followup" ? (followed?.areaCode ?? null) : null;
  const num = await pickFromNumber(db, cfg, owner, area, kind, pool);
  if (!num.from) throw new Error(num.reason!);

  const optOutLine = eff.optOutLines.find((l) => l && text.toLowerCase().includes(l.toLowerCase())) ?? null;
  const [msg] = await db
    .insert(messages)
    .values({
      ownerId: owner.id,
      phoneId: phone.id,
      campaignId,
      templateId: template?.id ?? null,
      templateVersion: template?.version ?? null,
      kind,
      optOutLine,
      direction: "outbound",
      fromNumber: num.from,
      toNumber: phone.phone,
      text,
      status: "queued",
      parts: countSegments(text).segments,
      sentBy: actor.name,
      sentByUserId: actor.id,
      clickedAt: at,
      createdAt: at,
    })
    .returning();

  const updateOwner = () =>
    db
      .update(owners)
      .set({
        ourNumber: owner.ourNumber ?? num.from,
        lastOutboundAt: at,
        lastMessageAt: at,
        assignedUserId: owner.assignedUserId ?? actor.id,
        // A repeat campaign restarts the cycle: the contact now follows the campaign that texted them last.
        ...(first ? { firstTextAt: at, firstCampaignId: campaignId, snoozeUntil: null } : {}),
        ...(kind === "reply" || kind === "conversation_followup" ? { unanswered: false, unansweredSince: null, unread: false } : {}),
      })
      .where(eq(owners.id, owner.id));

  if (first) {
    // An earlier no-response follow-up is cancelled before the new one is booked.
    await Promise.all([
      updateOwner(),
      db.update(campaignTargets).set({ state: "sent", phoneId: phone.id, messageId: msg.id, reason: null, waitUntil: null, updatedAt: at }).where(eq(campaignTargets.id, target!.id)),
      cancelFollowups(db, owner.id, "new first text"),
    ]);
    const reason =
      target!.reason === NEXT_PHONE_REASON
        ? "first text to the next phone"
        : target!.reason === TRY_AGAIN_REASON
          ? "first text sent (the earlier one did not go out)"
          : owner.firstTextAt
            ? "first text sent again (repeat campaign)"
            : "first text sent";
    await Promise.all([
      changeStatus(db, owner.id, "no_response", { by: "platform", source: "platform", reason }, owner),
      db.insert(followups).values({ ownerId: owner.id, kind: "no_response", number: 1, dueAt: addDaysAllowed(eff, at, eff.noResponseFollowupDays), createdAt: at }),
    ]);
  } else if (kind === "no_response_followup") {
    // The one no-response follow-up. The status stays No Response; the row records that it went out.
    await Promise.all([updateOwner(), db.update(followups).set({ sentAt: at, messageId: msg.id }).where(eq(followups.id, followup!.id))]);
  } else if (kind === "conversation_followup") {
    await Promise.all([updateOwner(), db.update(followups).set({ sentAt: at, messageId: msg.id }).where(eq(followups.id, followup!.id))]);
    const n = followup!.number >= 2 ? 2 : 1;
    await changeStatus(db, owner.id, "followup", { by: "platform", source: "platform", reason: `follow-up ${n} sent` });
    await cancelFollowups(db, owner.id, "follow-up sent", "conversation");
    // Nudge 2 comes the sending day after nudge 1. After nudge 2 the day's close decides (went quiet).
    if (n === 1) await scheduleNudge(db, eff, owner.id, 2, at);
  } else {
    // Our reply is now the last word. A waiting nudge is dropped; the day's close schedules the next one if needed.
    await Promise.all([updateOwner(), cancelFollowups(db, owner.id, "replied", "conversation")]);
  }
  return msg;
}

export async function skipFirstText(db: Db, ownerId: number, campaignId: number, actor: Actor): Promise<void> {
  const rows = await db
    .update(campaignTargets)
    .set({ state: "skipped", reason: `skipped by ${actor.name}`, updatedAt: now() })
    .where(and(eq(campaignTargets.ownerId, ownerId), eq(campaignTargets.campaignId, campaignId), eq(campaignTargets.state, "pending")))
    .returning({ id: campaignTargets.id });
  if (!rows.length) throw new Error("Already handled");
}

// Hands one stored text to Telnyx: one request, never repeated by itself (rule S2; once an automatic repeat put
// one text on a phone twice). Telnyx's answer decides what the text is:
//   accepted            -> queued, with Telnyx's id
//   "slow down" (429)   -> stays queued, marked 429: Telnyx took nothing, the queue hands it over again
//   refused             -> failed, with Telnyx's code
//   no answer at all    -> not confirmed: it may have gone out, so it is not sent again; the delivery report or
//                          Telnyx's records settle it (services/reconcile.ts)
export async function deliverToTelnyx(ctx: AppContext, messageId: number, known?: Message): Promise<SendResult> {
  const { db } = ctx;
  const m = known ?? (await db.select().from(messages).where(eq(messages.id, messageId)))[0];
  if (!m) throw new Error("message not found");
  const client = await ctx.telnyx();
  const cfg = await ctx.settings.get();
  let r: Awaited<ReturnType<typeof client.sendMessage>>;
  try {
    r = await client.sendMessage({ from: m.fromNumber, to: m.toNumber, text: m.text, profileId: cfg.platformProfileIds[0] });
  } catch (e) {
    if (e instanceof TelnyxError && e.status === 429) {
      const errorText = "Telnyx asked us to slow down; will retry";
      await db.update(messages).set({ errorCode: "429", errorText }).where(eq(messages.id, m.id));
      return { messageId: m.id, status: "queued", errorCode: "429", errorText };
    }
    if (e instanceof TelnyxError) {
      const code = e.code ?? String(e.status);
      await db.update(messages).set({ status: "failed", errorCode: code, errorText: e.message.slice(0, 500), completedAt: now() }).where(eq(messages.id, m.id));
      await afterFailedText(db, m.id, code);
      return { messageId: m.id, status: "failed", errorCode: code, errorText: e.message };
    }
    const detail = e instanceof TelnyxUnconfirmed ? e.detail : e instanceof Error ? e.message : String(e);
    await db.update(messages).set({ status: "unconfirmed", errorCode: null, errorText: detail.slice(0, 500) }).where(eq(messages.id, m.id));
    console.warn(`[send] message ${m.id} was not confirmed by Telnyx (${detail}); it is not sent again`);
    return { messageId: m.id, status: "unconfirmed", errorCode: null, errorText: NOT_CONFIRMED };
  }
  // Outside the try on purpose: a database error after Telnyx accepted the text must never read as a failed text.
  await db
    .update(messages)
    .set({
      telnyxId: r.telnyxId,
      status: r.status === "queued" ? "queued" : "sent",
      parts: r.parts ?? m.parts,
      cost: r.cost != null ? String(r.cost) : undefined,
      sentAt: r.status === "queued" ? undefined : now(),
      errorCode: null,
      errorText: null,
    })
    .where(eq(messages.id, m.id));
  return { messageId: m.id, status: "queued", errorCode: null, errorText: null };
}

// What follows a text Telnyx refused or could not deliver. A refusal because the number asked to stop earlier
// (40300) is an opt-out: the contact is closed and no other phone of theirs is tried. Anything else moves a first
// text on to the contact's next phone.
export async function afterFailedText(db: Db, messageId: number, code: string | null | undefined): Promise<void> {
  if (code !== BLOCKED_BY_STOP) return handleDeliveryFailure(db, messageId);
  const [m] = await db.select().from(messages).where(eq(messages.id, messageId));
  if (!m?.ownerId) return;
  const [o] = await db.select({ status: owners.status }).from(owners).where(eq(owners.id, m.ownerId));
  if (!o || o.status === "opted_out") return;
  await markOptedOut(db, m.ownerId, "platform", "platform", "Telnyx refused the text: this number asked to stop earlier", null, m.fromNumber, m.toNumber, "telnyx_refused");
}

// The verdict on a text Telnyx never confirmed and has no record of: it did not go out. A first text goes back to
// the VA's list (same phone: nothing says the phone is bad), a no-response follow-up becomes due again.
export async function markNotSent(db: Db, messageId: number): Promise<void> {
  const [m] = await db.select().from(messages).where(eq(messages.id, messageId));
  if (!m || m.status !== "unconfirmed") return;
  await db.update(messages).set({ status: "failed", errorCode: "not_sent", errorText: "Telnyx has no record of this text", completedAt: now() }).where(eq(messages.id, m.id));
  if (!m.ownerId) return;
  if (m.kind === "no_response_followup") {
    await db.update(followups).set({ sentAt: null, messageId: null }).where(and(eq(followups.messageId, m.id), isNull(followups.cancelledAt)));
    return;
  }
  if (m.kind !== "first_text") return;
  const [o] = await db.select().from(owners).where(eq(owners.id, m.ownerId));
  if (!o || o.status !== "no_response") return;
  await cancelFollowups(db, o.id, "first text was not sent", "no_response");
  await changeStatus(db, o.id, "new", { by: "platform", source: "platform", reason: "first text was not sent" });
  await db
    .update(campaignTargets)
    .set({ state: "pending", phoneId: null, messageId: null, reason: TRY_AGAIN_REASON, updatedAt: now() })
    .where(and(eq(campaignTargets.ownerId, o.id), eq(campaignTargets.messageId, m.id)));
}

// A first text that could not be delivered: that phone is marked failed and the contact moves to their next phone.
// With no phone left the contact becomes Failed Text. Silence never does this, only a failed delivery.
export async function handleDeliveryFailure(db: Db, messageId: number): Promise<void> {
  const [m] = await db.select().from(messages).where(eq(messages.id, messageId));
  if (!m || m.kind !== "first_text" || !m.ownerId || !m.phoneId) return;
  const [o] = await db.select().from(owners).where(eq(owners.id, m.ownerId));
  if (!o || o.status !== "no_response") return;
  await db.update(phones).set({ status: "failed" }).where(and(eq(phones.id, m.phoneId), eq(phones.status, "active")));
  const left = await activePhones(db, o.id);
  await cancelFollowups(db, o.id, "delivery failed", "no_response");
  if (left.length) {
    await changeStatus(db, o.id, "new", { by: "platform", source: "platform", reason: "delivery failed, next phone" });
    await db
      .update(campaignTargets)
      .set({ state: "pending", phoneId: null, messageId: null, reason: NEXT_PHONE_REASON, updatedAt: now() })
      .where(and(eq(campaignTargets.ownerId, o.id), eq(campaignTargets.messageId, m.id)));
  } else {
    await changeStatus(db, o.id, "failed_text", { by: "platform", source: "platform", reason: "delivery failed on every phone" });
  }
}

// Texts Telnyx asked us to hold (429): it took nothing, so the loop hands them over again.
export async function retryQueued(ctx: AppContext, limit = 20): Promise<number> {
  const stale = new Date(Date.now() - 3000);
  const rows = await ctx.db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.direction, "outbound"), eq(messages.status, "queued"), isNull(messages.telnyxId), eq(messages.errorCode, "429"), sql`${messages.createdAt} < ${stale}`))
    .orderBy(asc(messages.id))
    .limit(limit);
  let n = 0;
  for (const r of rows) {
    const res = await deliverToTelnyx(ctx, r.id);
    if (res.errorCode === "429") break;
    n++;
  }
  return n;
}

// A text still queued with no answer from Telnyx after two minutes: the server stopped in the middle of the send.
// It may have gone out, so it is not sent again; it becomes "not confirmed" and Telnyx's records settle it.
export async function markStaleQueued(db: Db): Promise<number> {
  const lost = new Date(Date.now() - 2 * 60000);
  const rows = await db
    .update(messages)
    .set({ status: "unconfirmed", errorText: "The server stopped before Telnyx answered" })
    .where(and(eq(messages.direction, "outbound"), eq(messages.status, "queued"), isNull(messages.telnyxId), isNull(messages.errorCode), sql`${messages.createdAt} < ${lost}`))
    .returning({ id: messages.id });
  if (rows.length) console.warn(`[send] ${rows.length} text(s) left without an answer from Telnyx: messages ${rows.map((r) => r.id).join(", ")}`);
  return rows.length;
}

// Back-fill for a dead webhook: ask Telnyx for the final status of anything still open.
export async function backfillStatuses(ctx: AppContext, limit = 50): Promise<number> {
  if (!ctx.live) return 0;
  const newest = new Date(Date.now() - 2 * 60000);
  const oldest = new Date(Date.now() - 2 * 86400000);
  const rows = await ctx.db
    .select({ id: messages.id, telnyxId: messages.telnyxId })
    .from(messages)
    .where(
      and(
        eq(messages.direction, "outbound"),
        inArray(messages.status, ["queued", "sent"]),
        sql`${messages.telnyxId} is not null and ${messages.telnyxId} not like 'sim-%'`,
        sql`${messages.createdAt} between ${oldest} and ${newest}`,
      ),
    )
    .limit(limit);
  let n = 0;
  for (const r of rows) {
    const d: any = await ctx.live.getMessage(r.telnyxId!).catch(() => null);
    const to0 = d?.to?.[0];
    if (!to0) continue;
    const s = to0.status as string;
    const status = s === "delivered" ? "delivered" : s === "delivery_failed" || s === "sending_failed" ? "failed" : s === "sent" ? "sent" : null;
    if (!status) continue;
    const err = Array.isArray(d.errors) && d.errors.length ? d.errors[0] : null;
    await ctx.db
      .update(messages)
      .set({
        status,
        carrier: to0.carrier || undefined,
        lineType: to0.line_type || undefined,
        errorCode: err?.code ? String(err.code) : undefined,
        errorText: err ? err.detail || err.title : undefined,
        sentAt: d.sent_at ? new Date(d.sent_at) : undefined,
        completedAt: d.completed_at ? new Date(d.completed_at) : undefined,
        cost: d.cost?.amount != null ? String(d.cost.amount) : undefined,
      })
      .where(eq(messages.id, r.id));
    if (status === "failed") await afterFailedText(ctx.db, r.id, err?.code ? String(err.code) : null);
    n++;
  }
  return n;
}
