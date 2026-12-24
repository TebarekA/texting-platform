import { and, asc, desc, eq, gt, gte, inArray, lt, lte, notInArray, or, sql } from "drizzle-orm";
import { campaigns, messages, numbers, optOuts, owners, statusHistory, templates, users } from "../db/schema";
import type { Db } from "../db/client";
import { classifyKeyword } from "../../shared/keywords";
import { dateKeyInZone, zoneParts, zonedTimeToUtc } from "./time";
import { now } from "./clock";
import { hidePractice, practiceOwnerIds } from "./practice";
import { leadReasonCounts } from "./crm";
import { chargedDays } from "./reconcile";
import type { AgentAnalyticsRow, Analytics, CampaignAnalyticsRow, ChargedCost, DateRange, FailureRow, Funnel, NumberAnalyticsRow, SettingsShape, TemplateAnalyticsRow } from "../../shared/types";

export function bounds(range: DateRange, tz: string): { from: Date; to: Date } {
  const [fy, fm, fd] = range.from.split("-").map(Number);
  const [ty, tm, td] = range.to.split("-").map(Number);
  return { from: zonedTimeToUtc(tz, fy, fm, fd, 0, 0), to: new Date(zonedTimeToUtc(tz, ty, tm, td, 0, 0).getTime() + 86400000 - 1) };
}

export function defaultRange(tz: string, days = 30): DateRange {
  const z = zoneParts(tz, now());
  const end = new Date(Date.UTC(z.year, z.month - 1, z.day));
  const start = new Date(end.getTime() - (days - 1) * 86400000);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { from: iso(start), to: iso(end) };
}

const rate = (a: number, b: number): number | null => (b ? a / b : null);

// The stop-rate alert: enough people to judge by, and an opt-out rate clearly above the average of the same
// period (all templates together, all numbers together). With one template or one number there is nothing to
// compare with, so nothing is flagged.
const aboveAverage = (people: number, optOutRate: number | null, average: number | null, factor: number): boolean =>
  people >= 20 && optOutRate != null && average != null && average > 0 && optOutRate > average * factor;
const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

const INTERESTED_PLUS = ["interested", "lead", "sent_to_crm"];

// The funnel for a set of owners first-texted in the range: how far each got, so the drop-off is visible.
// `hide`: practice contacts, left out of every number in Live.
async function funnel(db: Db, from: Date, to: Date, campaignId: number | null, hide: number[] = []): Promise<Funnel> {
  const cohort = await db
    .select({ id: owners.id, status: owners.status, lastInboundAt: owners.lastInboundAt })
    .from(owners)
    .where(and(gte(owners.firstTextAt, from), lte(owners.firstTextAt, to), campaignId != null ? eq(owners.firstCampaignId, campaignId) : undefined, hide.length ? notInArray(owners.id, hide) : undefined));
  const ids = cohort.map((c) => c.id);
  const empty: Funnel = { texted: 0, delivered: 0, replied: 0, repliedNoOptOut: 0, interested: 0, leads: 0, sentToCrm: 0, optedOut: 0, optOutRate: null, cost: 0, costPerLead: null };
  if (!ids.length) return empty;
  const [d] = await db
    .select({ n: sql<number>`count(distinct ${messages.ownerId})::int` })
    .from(messages)
    .where(and(inArray(messages.ownerId, ids), eq(messages.direction, "outbound"), eq(messages.status, "delivered")));
  const reached = await db
    .select({ ownerId: statusHistory.ownerId, to: statusHistory.toStatus })
    .from(statusHistory)
    .where(and(inArray(statusHistory.ownerId, ids), inArray(statusHistory.toStatus, ["interested", "lead", "sent_to_crm", "opted_out"])));
  const ever = (s: string) => new Set(reached.filter((r) => r.to === s).map((r) => r.ownerId));
  const leadsSet = new Set([...ever("lead"), ...ever("sent_to_crm")]);
  const interestedSet = new Set([...ever("interested"), ...leadsSet, ...cohort.filter((c) => INTERESTED_PLUS.includes(c.status)).map((c) => c.id)]);
  const [cost] = await db
    .select({ c: sql<string>`coalesce(sum(${messages.cost}), 0)` })
    .from(messages)
    .where(inArray(messages.ownerId, ids));
  const optedOut = cohort.filter((c) => c.status === "opted_out").length;
  const total = Number(cost.c);
  return {
    texted: ids.length,
    delivered: d.n,
    replied: cohort.filter((c) => c.lastInboundAt).length,
    repliedNoOptOut: cohort.filter((c) => c.lastInboundAt && c.status !== "opted_out").length,
    interested: interestedSet.size,
    leads: leadsSet.size,
    sentToCrm: ever("sent_to_crm").size,
    optedOut,
    optOutRate: rate(optedOut, ids.length),
    cost: Math.round(total * 10000) / 10000,
    costPerLead: leadsSet.size ? Math.round((total / leadsSet.size) * 100) / 100 : null,
  };
}

async function campaignRows(db: Db, from: Date, to: Date, hide: number[]): Promise<CampaignAnalyticsRow[]> {
  const list = await db.select({ id: campaigns.id, name: campaigns.name }).from(campaigns).orderBy(desc(campaigns.id));
  const out: CampaignAnalyticsRow[] = [];
  for (const c of list) out.push({ id: c.id, name: c.name, ...(await funnel(db, from, to, c.id, hide)) });
  return out;
}

// Per template: who it was sent to as their first text (or their one no-response follow-up), and what came back.
async function templateRows(db: Db, cfg: SettingsShape, from: Date, to: Date, hide: number[]): Promise<TemplateAnalyticsRow[]> {
  const tpls = await db.select().from(templates).where(inArray(templates.kind, ["first_text", "no_response_followup"])).orderBy(asc(templates.kind), asc(templates.id));
  const sent = await db
    .select({ templateId: messages.templateId, status: messages.status, ownerId: messages.ownerId, campaignId: messages.campaignId })
    .from(messages)
    .where(and(eq(messages.direction, "outbound"), sql`${messages.templateId} is not null`, inArray(messages.kind, ["first_text", "no_response_followup"]), gte(messages.createdAt, from), lte(messages.createdAt, to), hide.length ? notInArray(messages.ownerId, hide) : undefined));
  const ownerIds = [...new Set(sent.map((s) => s.ownerId).filter((x): x is number => x != null))];
  const people = ownerIds.length ? await db.select({ id: owners.id, status: owners.status, lastInboundAt: owners.lastInboundAt }).from(owners).where(inArray(owners.id, ownerIds)) : [];
  const byOwner = new Map(people.map((p) => [p.id, p]));
  const leadEver = ownerIds.length
    ? new Set((await db.select({ ownerId: statusHistory.ownerId }).from(statusHistory).where(and(inArray(statusHistory.ownerId, ownerIds), inArray(statusHistory.toStatus, ["lead", "sent_to_crm"])))).map((r) => r.ownerId))
    : new Set<number>();
  const campNames = new Map((await db.select({ id: campaigns.id, name: campaigns.name }).from(campaigns)).map((c) => [c.id, c.name]));
  const average = rate(people.filter((p) => p.status === "opted_out").length, people.length);
  return tpls.map((t) => {
    const mine = sent.filter((s) => s.templateId === t.id);
    const delivered = mine.filter((s) => s.status === "delivered").length;
    const failed = mine.filter((s) => s.status === "failed").length;
    const ownersOf = [...new Set(mine.map((s) => s.ownerId).filter((x): x is number => x != null))];
    const replied = ownersOf.filter((id) => byOwner.get(id)?.lastInboundAt).length;
    const repliedNoOptOut = ownersOf.filter((id) => byOwner.get(id)?.lastInboundAt && byOwner.get(id)?.status !== "opted_out").length;
    const opted = ownersOf.filter((id) => byOwner.get(id)?.status === "opted_out").length;
    const optOutRate = rate(opted, ownersOf.length);
    return {
      id: t.id,
      name: t.name,
      kind: t.kind,
      active: t.active,
      sent: mine.length,
      delivered,
      failed,
      deliveryRate: rate(delivered, delivered + failed),
      responseRate: rate(repliedNoOptOut, ownersOf.length),
      responseRateAll: rate(replied, ownersOf.length),
      optOutRate,
      leads: ownersOf.filter((id) => leadEver.has(id)).length,
      campaigns: [...new Set(mine.map((s) => s.campaignId).filter((x): x is number => x != null))].map((id) => campNames.get(id) ?? `#${id}`),
      stopAlert: aboveAverage(ownersOf.length, optOutRate, average, cfg.stopAlertFactor),
    };
  });
}

function shiftInfo(tz: string, at: Date, start: number, end: number): { onShift: boolean; nextShiftStart: Date } {
  const z = zoneParts(tz, at);
  const h = z.hour + z.minute / 60;
  const working = z.weekday !== 0;
  if (working && h >= start && h < end) return { onShift: true, nextShiftStart: at };
  for (let i = h < start && working ? 0 : 1; i < 8; i++) {
    const probe = new Date(Date.UTC(z.year, z.month - 1, z.day + i, 12));
    const day = zonedTimeToUtc(tz, probe.getUTCFullYear(), probe.getUTCMonth() + 1, probe.getUTCDate(), Math.floor(start), Math.round((start % 1) * 60));
    if (zoneParts(tz, day).weekday !== 0) return { onShift: false, nextShiftStart: day };
  }
  return { onShift: false, nextShiftStart: at };
}

// Each of the daily targets from the workflow plan, per person, for the range.
async function agentRows(db: Db, cfg: SettingsShape, from: Date, to: Date, hide: number[]): Promise<AgentAnalyticsRow[]> {
  const people = await db.select().from(users).where(eq(users.active, true)).orderBy(asc(users.id));
  const days = Math.max(1, Math.round((to.getTime() - from.getTime()) / 86400000));
  const out: AgentAnalyticsRow[] = [];
  for (const u of people) {
    const mine = await db.select({ id: owners.id, status: owners.status, unanswered: owners.unanswered, unansweredSince: owners.unansweredSince, lastInboundAt: owners.lastInboundAt, lastOutboundAt: owners.lastOutboundAt }).from(owners).where(and(eq(owners.assignedUserId, u.id), hide.length ? notInArray(owners.id, hide) : undefined));
    const ids = mine.map((m) => m.id);
    const outbound = await db
      .select({ id: messages.id, ownerId: messages.ownerId, kind: messages.kind, at: messages.createdAt })
      .from(messages)
      .where(and(eq(messages.sentByUserId, u.id), eq(messages.direction, "outbound"), gte(messages.createdAt, from), lte(messages.createdAt, to), hide.length ? notInArray(messages.ownerId, hide) : undefined))
      .orderBy(asc(messages.id));
    const firstTexts = outbound.filter((m) => m.kind === "first_text").length;
    const replies = outbound.filter((m) => m.kind === "reply" || m.kind === "conversation_followup");
    const inbound = ids.length
      ? await db
          .select({ id: messages.id, ownerId: messages.ownerId, at: messages.createdAt, text: messages.text })
          .from(messages)
          .where(and(inArray(messages.ownerId, ids), eq(messages.direction, "inbound"), gte(messages.createdAt, from), lte(messages.createdAt, to)))
          .orderBy(asc(messages.id))
      : [];
    const onShift: number[] = [];
    const offShift: number[] = [];
    let within = 0;
    let measured = 0;
    const answered = new Set<string>();
    for (const m of inbound) {
      if (classifyKeyword(m.text)) continue;
      const reply = replies.find((r) => r.ownerId === m.ownerId && r.id > m.id);
      if (!reply) continue;
      const key = `${m.ownerId}|${reply.at.getTime()}`;
      if (answered.has(key)) continue; // several texts in a row from the owner count once, from the first
      answered.add(key);
      const s = shiftInfo(cfg.timeZone, m.at, u.shiftStart, u.shiftEnd);
      measured++;
      if (s.onShift) {
        const mins = Math.max(0, (reply.at.getTime() - m.at.getTime()) / 60000);
        onShift.push(mins);
        if (mins <= cfg.targetReplyMinutesOnShift) within++;
      } else {
        const mins = Math.max(0, (reply.at.getTime() - s.nextShiftStart.getTime()) / 60000);
        offShift.push(mins);
        if (mins <= cfg.targetReplyMinutesNextShift) within++;
      }
    }
    const unanswered = mine.filter((m) => m.unanswered && m.status !== "opted_out" && !m.status.startsWith("excluded_"));
    const [fuDue] = ids.length
      ? await db.execute(sql`select count(*)::int as n from followups f where f.owner_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}) and f.sent_at is null and f.cancelled_at is null and f.due_at <= ${now()}`).then((r: any) => (r.rows ?? r) as { n: number }[])
      : [{ n: 0 }];
    const [fuSent] = ids.length
      ? await db.execute(sql`select count(*)::int as n from followups f where f.owner_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}) and f.sent_at between ${from} and ${to}`).then((r: any) => (r.rows ?? r) as { n: number }[])
      : [{ n: 0 }];
    const leads = ids.length
      ? new Set((await db.select({ ownerId: statusHistory.ownerId }).from(statusHistory).where(and(inArray(statusHistory.ownerId, ids), inArray(statusHistory.toStatus, ["lead", "sent_to_crm"]), gte(statusHistory.at, from), lte(statusHistory.at, to)))).map((r) => r.ownerId)).size
      : 0;
    if (u.role === "admin" && !firstTexts && !replies.length && !ids.length) continue;
    out.push({
      id: u.id,
      name: u.firstName || u.name,
      role: u.role,
      firstTexts,
      firstTextsTarget: cfg.targetFirstTextsPerDay * days,
      repliesSent: replies.length,
      medianReplyMinutesOnShift: median(onShift),
      medianReplyMinutesOffShift: median(offShift),
      repliesWithinTarget: rate(within, measured),
      unansweredNow: unanswered.length,
      oldestUnansweredAt: unanswered.map((x) => x.unansweredSince).filter(Boolean).sort((a, b) => a!.getTime() - b!.getTime())[0]?.toISOString() ?? null,
      followupsDue: Number(fuDue?.n ?? 0),
      followupsSent: Number(fuSent?.n ?? 0),
      missingStatuses: mine.filter((m) => m.status === "no_status" && !m.unanswered && m.lastOutboundAt && m.lastInboundAt && m.lastOutboundAt >= m.lastInboundAt).length,
      leads,
    });
  }
  return out;
}

// Delivery over each number's last N finalized texts (the auto-pause window), looking back two weeks at most.
async function recentRates(db: Db, window: number): Promise<Map<string, { rate: number; count: number }>> {
  const rows = await db
    .select({ from: messages.fromNumber, status: messages.status })
    .from(messages)
    .where(and(eq(messages.direction, "outbound"), inArray(messages.status, ["delivered", "failed"]), gte(messages.createdAt, new Date(now().getTime() - 14 * 86400000))))
    .orderBy(desc(messages.id));
  const byNumber = new Map<string, string[]>();
  for (const r of rows) {
    const list = byNumber.get(r.from) ?? [];
    if (list.length < window) list.push(r.status);
    byNumber.set(r.from, list);
  }
  const out = new Map<string, { rate: number; count: number }>();
  for (const [phone, list] of byNumber) out.set(phone, { rate: list.filter((s) => s === "delivered").length / list.length, count: list.length });
  return out;
}

async function numberRows(db: Db, cfg: SettingsShape, from: Date, to: Date, hide: number[]): Promise<NumberAnalyticsRow[]> {
  const nums = await db.select().from(numbers).orderBy(desc(numbers.enabled), numbers.phone);
  const out = await db
    .select({ from: messages.fromNumber, status: messages.status, n: sql<number>`count(*)::int`, people: sql<number>`count(distinct ${messages.ownerId})::int` })
    .from(messages)
    .where(and(eq(messages.direction, "outbound"), gte(messages.createdAt, from), lte(messages.createdAt, to), hide.length ? notInArray(messages.ownerId, hide) : undefined))
    .groupBy(messages.fromNumber, messages.status);
  const stops = await db
    .select({ our: optOuts.ourNumber, n: sql<number>`count(distinct ${optOuts.phone})::int` })
    .from(optOuts)
    .where(and(sql`${optOuts.source} in ('keyword','ai','manual','telnyx_block','telnyx_refused')`, gte(optOuts.at, from), lte(optOuts.at, to)))
    .groupBy(optOuts.ourNumber);
  const texted = await db
    .select({ from: messages.fromNumber, n: sql<number>`count(distinct ${messages.ownerId})::int` })
    .from(messages)
    .where(and(eq(messages.direction, "outbound"), gte(messages.createdAt, from), lte(messages.createdAt, to), hide.length ? notInArray(messages.ownerId, hide) : undefined))
    .groupBy(messages.fromNumber);
  const recent = await recentRates(db, cfg.autoPauseWindow);
  const average = rate(stops.reduce((a, s) => a + s.n, 0), texted.reduce((a, t) => a + t.n, 0));
  return nums
    .map((n) => {
      const c = (status: string) => out.find((o) => o.from === n.phone && o.status === status)?.n ?? 0;
      const sent = out.filter((o) => o.from === n.phone).reduce((a, o) => a + o.n, 0);
      const optOutsN = stops.find((s) => s.our === n.phone)?.n ?? 0;
      const people = texted.find((t) => t.from === n.phone)?.n ?? 0;
      const optOutRate = rate(optOutsN, people);
      return {
        phone: n.phone,
        enabled: n.enabled,
        pausedReason: n.pausedReason,
        sent,
        delivered: c("delivered"),
        failed: c("failed"),
        deliveryRate: rate(c("delivered"), c("delivered") + c("failed")),
        recentRate: recent.get(n.phone)?.rate ?? null,
        recentCount: recent.get(n.phone)?.count ?? 0,
        optOuts: optOutsN,
        optOutRate,
        stopAlert: aboveAverage(people, optOutRate, average, cfg.stopAlertFactor),
      };
    })
    .filter((n) => n.sent > 0 || n.enabled);
}

const KNOWN: Record<string, { meaning: string; category: FailureRow["category"] }> = {
  "40010": { meaning: "Number not registered on a 10DLC campaign", category: "setup" },
  "40300": { meaning: "Blocked after an earlier stop request", category: "list" },
  "40301": { meaning: "Blocked as spam", category: "blocked" },
  "40305": { meaning: "Blocked by the carrier", category: "blocked" },
  "40001": { meaning: "Landline or cannot receive texts", category: "list" },
  "40002": { meaning: "Number not valid", category: "list" },
  "40012": { meaning: "Number not valid", category: "list" },
  "40003": { meaning: "Destination not reachable", category: "list" },
  "40011": { meaning: "Landline or non-mobile number", category: "list" },
  network: { meaning: "Could not reach Telnyx", category: "setup" },
  not_sent: { meaning: "Not sent: Telnyx has no record of it", category: "other" },
};

// What a Telnyx error code means in plain words; the raw detail when the code is not on the list.
export function failureMeaning(code: string | null | undefined, text?: string | null): string {
  return KNOWN[code ?? "unknown"]?.meaning ?? text ?? "Unknown";
}

async function failureRows(db: Db, from: Date, to: Date, hide: number[]): Promise<FailureRow[]> {
  const rows = await db
    .select({ code: messages.errorCode, text: messages.errorText, n: sql<number>`count(*)::int` })
    .from(messages)
    .where(and(eq(messages.direction, "outbound"), eq(messages.status, "failed"), gte(messages.createdAt, from), lte(messages.createdAt, to), hide.length ? notInArray(messages.ownerId, hide) : undefined))
    .groupBy(messages.errorCode, messages.errorText);
  const merged = new Map<string, FailureRow>();
  for (const r of rows) {
    const code = r.code ?? "unknown";
    const k = KNOWN[code];
    const cur = merged.get(code) ?? { code, meaning: k?.meaning ?? r.text ?? "Unknown", category: k?.category ?? "other", count: 0 };
    cur.count += r.n;
    merged.set(code, cur);
  }
  return [...merged.values()].sort((a, b) => b.count - a.count);
}

// What Telnyx charged in the range. Days the nightly check has covered come from Telnyx's own records; the other
// days (today, and days from before the check existed) are counted from the cost the platform holds, and the
// answer says how much of the total that is.
async function chargedCost(db: Db, cfg: SettingsShape, range: DateRange, hide: number[]): Promise<ChargedCost> {
  const checked = await chargedDays(db, range.from, range.to);
  const done = new Set(checked.map((c) => c.day));
  const { from, to } = bounds(range, cfg.timeZone);
  // The stretches of the range that no check covers, so the checked days are not read at all.
  const gaps: { start: Date; end: Date }[] = [];
  const [fy, fm, fd] = range.from.split("-").map(Number);
  for (let i = 0; i < 400; i++) {
    const probe = new Date(Date.UTC(fy, fm - 1, fd + i));
    const key = probe.toISOString().slice(0, 10);
    if (key > range.to) break;
    if (done.has(key)) continue;
    const start = zonedTimeToUtc(cfg.timeZone, probe.getUTCFullYear(), probe.getUTCMonth() + 1, probe.getUTCDate());
    const next = new Date(Date.UTC(fy, fm - 1, fd + i + 1));
    const end = zonedTimeToUtc(cfg.timeZone, next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
    const last = gaps[gaps.length - 1];
    if (last && last.end.getTime() === start.getTime()) last.end = end;
    else gaps.push({ start, end });
  }
  const own = gaps.length
    ? await db
        .select({ at: messages.createdAt, cost: messages.cost })
        .from(messages)
        .where(and(gte(messages.createdAt, from), lte(messages.createdAt, to), gt(messages.cost, "0"), or(...gaps.map((g) => and(gte(messages.createdAt, g.start), lt(messages.createdAt, g.end)))), hide.length ? notInArray(messages.ownerId, hide) : undefined))
    : [];
  const unchecked = own.reduce((a, m) => a + Number(m.cost), 0);
  const round = (n: number) => Math.round(n * 10000) / 10000;
  return {
    total: round(checked.reduce((a, c) => a + c.cost, 0) + unchecked),
    checkedDays: checked.length,
    uncheckedDays: new Set(own.map((m) => dateKeyInZone(cfg.timeZone, m.at))).size,
    unchecked: round(unchecked),
    lastCheckedDay: checked.length ? checked[checked.length - 1].day : null,
  };
}

// `vaFigures`: the per-VA rows. They are for admins only: a VA with "Full analytics" gets every other
// figure and no row, her own included.
export async function buildAnalytics(db: Db, cfg: SettingsShape, range: DateRange, opts: { admin: boolean; vaFigures?: boolean }): Promise<Analytics> {
  const { from, to } = bounds(range, cfg.timeZone);
  // In Live the practice contacts (samples, numbers nobody can own) are left out of every number.
  const hide = hidePractice(cfg) ? await practiceOwnerIds(db) : [];
  const agents = (opts.vaFigures ?? opts.admin) ? await agentRows(db, cfg, from, to, hide) : [];
  return {
    range,
    overview: await funnel(db, from, to, null, hide),
    charged: opts.admin ? await chargedCost(db, cfg, range, hide) : null,
    campaigns: opts.admin ? await campaignRows(db, from, to, hide) : [],
    templates: opts.admin ? await templateRows(db, cfg, from, to, hide) : [],
    agents,
    numbers: opts.admin ? await numberRows(db, cfg, from, to, hide) : null,
    failures: opts.admin ? await failureRows(db, from, to, hide) : [],
    leadReasons: opts.admin ? await leadReasonCounts(db, from, to) : [],
  };
}

// Rule S10: a number whose recent delivery fell below the line is switched off until someone turns it back on.
export async function autoPauseNumbers(db: Db, cfg: SettingsShape): Promise<string[]> {
  const recent = await recentRates(db, cfg.autoPauseWindow);
  const enabled = await db.select().from(numbers).where(eq(numbers.enabled, true));
  const paused: string[] = [];
  for (const n of enabled) {
    const r = recent.get(n.phone);
    if (!r || r.count < cfg.autoPauseMinSent) continue;
    if (r.rate < cfg.autoPauseMinDelivery) {
      await db
        .update(numbers)
        .set({ enabled: false, pausedReason: `auto-paused: ${Math.round(r.rate * 100)}% delivered over last ${r.count}` })
        .where(eq(numbers.id, n.id));
      paused.push(n.phone);
    }
  }
  return paused;
}

export { templateRows as templateAnalytics, funnel };
