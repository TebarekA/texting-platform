import { and, asc, eq, gte, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import type { AppContext } from "../app";
import type { Db } from "../db/client";
import { auditLog, messages, owners, phones, statusHistory, telnyxDaily } from "../db/schema";
import type { TelnyxClient, TelnyxMessageRecord } from "../telnyx/types";
import type { SettingsShape } from "../../shared/types";
import { applyInbound, applyOutboundStatus } from "./events";
import { markNotSent, markStaleQueued } from "./send";
import { markOptedOut } from "./status";
import { now } from "./clock";
import { dateKeyInZone, hourInZone, startOfDayInZone, zonedTimeToUtc } from "./time";

// The platform against Telnyx's own message records. Three uses, all read-only on Telnyx's side:
//   the nightly check   one Eastern day, after it has ended: the cost Telnyx charged, the people Telnyx blocked
//                       after a stop request the platform did not catch, replies the platform never received, texts
//                       Telnyx sent that the platform does not know, and "not confirmed" texts that never went out
//   the minute settle   a "not confirmed" text that Telnyx did send takes Telnyx's id and status
//   the restart catch-up  replies and reports that arrived while the server was restarting
// Telnyx's records carry no wording, so a missing reply is read once more by its id (GET /messages/{id}).

export type RecordsReader = Pick<TelnyxClient, "listMessageRecords" | "getMessage">;

export interface CheckResult {
  day: string;
  cost: number;
  outbound: number;
  inbound: number;
  autoReplies: number;
  unknownOutbound: number;
  replayedInbound: number;
  optedOut: number;
  notSent: number;
  adopted: number;
}

const CHUNK = 500;
const MAX_REPLAYS = 300;

function chunks<T>(list: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function platformRecords(reader: RecordsReader, cfg: SettingsShape, since: Date, until: Date): Promise<TelnyxMessageRecord[]> {
  const all = await reader.listMessageRecords(since, until);
  return all.filter((r) => r.profileId != null && cfg.platformProfileIds.includes(r.profileId));
}

async function knownIds(db: Db, ids: string[]): Promise<Set<string>> {
  const known = new Set<string>();
  for (const part of chunks(ids)) {
    const rows = await db.select({ telnyxId: messages.telnyxId }).from(messages).where(inArray(messages.telnyxId, part));
    for (const r of rows) if (r.telnyxId) known.add(r.telnyxId);
  }
  return known;
}

// A record as the delivery report Telnyx would have sent for it.
function reportOf(r: TelnyxMessageRecord): Record<string, unknown> {
  return {
    id: r.id,
    from: { phone_number: r.from },
    to: [{ phone_number: r.to, status: r.status === "delivered" ? "delivered" : r.status === "failed" ? "delivery_failed" : "sent", carrier: r.network ?? r.carrier ?? undefined }],
    errors: r.errors.map((code) => ({ code })),
    cost: { amount: r.cost + r.fee },
    parts: r.parts ?? undefined,
    sent_at: r.sentAt,
    completed_at: r.completedAt,
  };
}

// A text of ours in Telnyx's records under an id the platform does not hold: it belongs to a "not confirmed" text
// when our number, their number and the time agree. Telnyx's record is made within seconds of the platform's row.
async function adopt(db: Db, r: TelnyxMessageRecord): Promise<boolean> {
  const at = new Date(r.createdAt);
  if (Number.isNaN(at.getTime())) return false;
  const [open] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.direction, "outbound"),
        eq(messages.status, "unconfirmed"),
        isNull(messages.telnyxId),
        eq(messages.fromNumber, r.from),
        eq(messages.toNumber, r.to),
        gte(messages.createdAt, new Date(at.getTime() - 90_000)),
        lte(messages.createdAt, new Date(at.getTime() + 5_000)),
      ),
    )
    .orderBy(asc(messages.id))
    .limit(1);
  if (!open) return false;
  await db.update(messages).set({ telnyxId: r.id, errorText: null }).where(eq(messages.id, open.id));
  await applyOutboundStatus(db, "message.finalized", reportOf(r));
  console.log(`[records] message ${open.id} was confirmed by Telnyx's records (telnyx ${r.id})`);
  return true;
}

// Texts of ours the platform has no id for: adopted where they match a "not confirmed" text, listed otherwise.
async function settleOutbound(db: Db, records: TelnyxMessageRecord[], known: Set<string>): Promise<{ adopted: number; unknown: string[] }> {
  let adopted = 0;
  const unknown: string[] = [];
  for (const r of records) {
    if (r.direction !== "outbound" || !r.ours || known.has(r.id)) continue;
    if (await adopt(db, r)) adopted++;
    else unknown.push(r.id);
  }
  return { adopted, unknown };
}

// Replies in Telnyx's records that never reached the platform: read by id and stored like any reply.
async function replayInbound(db: Db, reader: RecordsReader, records: TelnyxMessageRecord[], known: Set<string>): Promise<number> {
  let replayed = 0;
  const missing = records.filter((r) => r.direction === "inbound" && !known.has(r.id)).slice(0, MAX_REPLAYS);
  for (const r of missing) {
    const d = (await reader.getMessage(r.id).catch(() => null)) as Record<string, any> | null;
    if (!d || d.direction !== "inbound" || typeof d.text !== "string" || !d.from?.phone_number) {
      console.warn(`[records] reply ${r.id} is in Telnyx's records but could not be read`);
      continue;
    }
    const id = await applyInbound(db, { ...d, id: r.id, received_at: d.received_at ?? r.createdAt });
    if (id != null) {
      replayed++;
      console.log(`[records] reply added from Telnyx's records: message ${id} (telnyx ${r.id})`);
    }
  }
  return replayed;
}

// What Telnyx charged per text, written onto the texts the platform holds.
async function writeCosts(db: Db, records: TelnyxMessageRecord[], known: Set<string>): Promise<void> {
  const rows = records.filter((r) => known.has(r.id));
  for (const part of chunks(rows)) {
    const values = sql.join(part.map((r) => sql`(${r.id}, ${String(r.cost + r.fee)})`), sql`, `);
    await db.execute(sql`update messages m set cost = v.cost::numeric from (values ${values}) as v(id, cost) where m.telnyx_id = v.id`);
  }
}

// People Telnyx blocked after a stop request (a keyword or its AI detection) whom the platform still holds as open.
// The last STOP or START of the pair decides; an Opted Out an admin reversed afterwards stays reversed.
async function closeBlocked(db: Db, records: TelnyxMessageRecord[]): Promise<number> {
  const last = new Map<string, TelnyxMessageRecord>();
  for (const r of [...records].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (r.direction === "inbound" && (r.autoresponse === "STOP" || r.autoresponse === "START")) last.set(`${r.from}|${r.to}`, r);
  }
  let closed = 0;
  for (const r of last.values()) {
    if (r.autoresponse !== "STOP") continue;
    const [p] = await db.select({ ownerId: phones.ownerId }).from(phones).where(eq(phones.phone, r.from));
    if (p?.ownerId == null) continue;
    const [o] = await db.select({ status: owners.status }).from(owners).where(eq(owners.id, p.ownerId));
    if (!o || o.status === "opted_out") continue;
    const [reversed] = await db
      .select({ id: statusHistory.id })
      .from(statusHistory)
      .where(and(eq(statusHistory.ownerId, p.ownerId), eq(statusHistory.fromStatus, "opted_out"), gte(statusHistory.at, new Date(r.createdAt))))
      .limit(1);
    if (reversed) continue;
    await markOptedOut(db, p.ownerId, "platform", "platform", "blocked at Telnyx after a stop request", null, r.to, r.from, "telnyx_block");
    closed++;
  }
  return closed;
}

function dayBounds(tz: string, day: string): { start: Date; end: Date } {
  const [y, m, d] = day.split("-").map(Number);
  const start = zonedTimeToUtc(tz, y, m, d, 0, 0);
  // Noon of the next calendar day, then back to that day's start: right across a clock change.
  const end = startOfDayInZone(tz, new Date(start.getTime() + 36 * 3600_000));
  return { start, end };
}

// The nightly check of one Eastern day ("YYYY-MM-DD"). Always leaves a row in telnyx_daily, zeros included.
export async function checkDay(ctx: AppContext, day: string, reader: RecordsReader | null = ctx.live): Promise<CheckResult | null> {
  if (!reader) return null;
  const { db } = ctx;
  const cfg = await ctx.settings.get();
  const { start, end } = dayBounds(cfg.timeZone, day);
  const records = await platformRecords(reader, cfg, start, end);
  let known = await knownIds(db, records.map((r) => r.id));

  const replayedInbound = await replayInbound(db, reader, records, known);
  const out = await settleOutbound(db, records, known);
  if (replayedInbound || out.adopted) known = await knownIds(db, records.map((r) => r.id));
  await writeCosts(db, records, known);
  const optedOut = await closeBlocked(db, records);

  // A "not confirmed" text of that day with no record at Telnyx an hour later did not go out.
  const open = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.direction, "outbound"), eq(messages.status, "unconfirmed"), isNull(messages.telnyxId), gte(messages.createdAt, start), lt(messages.createdAt, end), lt(messages.createdAt, new Date(now().getTime() - 3600_000))));
  for (const m of open) await markNotSent(db, m.id);

  const result: CheckResult = {
    day,
    cost: Math.round(records.reduce((n, r) => n + r.cost + r.fee, 0) * 100000) / 100000,
    outbound: records.filter((r) => r.direction === "outbound" && r.ours).length,
    inbound: records.filter((r) => r.direction === "inbound").length,
    autoReplies: records.filter((r) => r.direction === "outbound" && !r.ours).length,
    unknownOutbound: out.unknown.length,
    replayedInbound,
    optedOut,
    notSent: open.length,
    adopted: out.adopted,
  };
  const row = {
    cost: String(result.cost),
    outbound: result.outbound,
    inbound: result.inbound,
    autoReplies: result.autoReplies,
    unknownOutbound: result.unknownOutbound,
    replayedInbound: result.replayedInbound,
    optedOut: result.optedOut,
    notSent: result.notSent,
    checkedAt: now(),
  };
  await db.insert(telnyxDaily).values({ day, ...row }).onConflictDoUpdate({ target: telnyxDaily.day, set: row });
  await db.insert(auditLog).values({ userName: "platform", action: "records.check", detail: { ...result, unknownIds: out.unknown.slice(0, 50) } });
  if (out.unknown.length) console.warn(`[records] ${day}: ${out.unknown.length} text(s) at Telnyx that the platform does not know: ${out.unknown.slice(0, 20).join(", ")}`);
  console.log(`[records] ${day}: charged $${result.cost.toFixed(2)} · ${result.outbound} out, ${result.inbound} in, ${result.autoReplies} automatic · replies added ${replayedInbound} · opted out ${optedOut} · not sent ${open.length} · unknown ${out.unknown.length}`);
  return result;
}

let lastTry = 0;

// Runs from a minute job: each of the last three Eastern days that has ended and has no row yet is checked, oldest
// first, one per run. A day is checked from half past midnight Eastern, when Telnyx's records for it are complete
//. A failed read is tried again ten minutes later.
export async function checkRecordsIfDue(ctx: AppContext, reader: RecordsReader | null = ctx.live): Promise<CheckResult | null> {
  if (!reader) return null;
  const cfg = await ctx.settings.get();
  if (cfg.activation === "simulation") return null;
  const at = now();
  if (at.getTime() - lastTry < 10 * 60_000) return null;
  const today = dateKeyInZone(cfg.timeZone, at);
  const days: string[] = [];
  for (let back = 3; back >= 1; back--) {
    const day = dateKeyInZone(cfg.timeZone, new Date(startOfDayInZone(cfg.timeZone, at).getTime() - (back * 24 - 12) * 3600_000));
    if (day < today && !days.includes(day)) days.push(day);
  }
  if (!days.length) return null;
  if (hourInZone(cfg.timeZone, at) < 0.5) days.pop();
  const done = new Set((await ctx.db.select({ day: telnyxDaily.day }).from(telnyxDaily).where(inArray(telnyxDaily.day, days.length ? days : [today]))).map((r) => r.day));
  const due = days.find((d) => !done.has(d));
  if (!due) return null;
  lastTry = at.getTime();
  const result = await checkDay(ctx, due, reader);
  lastTry = 0;
  return result;
}

// Every minute: a text the server lost track of in mid-send becomes "not confirmed", and a "not confirmed" text that
// Telnyx did send is found in its records. Nothing is declared "not sent" here; the nightly check does that.
export async function settleUnconfirmed(ctx: AppContext, reader: RecordsReader | null = ctx.live): Promise<number> {
  await markStaleQueued(ctx.db);
  if (!reader) return 0;
  const cfg = await ctx.settings.get();
  if (cfg.activation === "simulation") return 0;
  const at = now().getTime();
  const open = await ctx.db
    .select({ createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.direction, "outbound"), eq(messages.status, "unconfirmed"), isNull(messages.telnyxId), gte(messages.createdAt, new Date(at - 2 * 3600_000)), lt(messages.createdAt, new Date(at - 45_000))))
    .orderBy(asc(messages.createdAt))
    .limit(1);
  if (!open.length) return 0;
  const records = await platformRecords(reader, cfg, new Date(open[0].createdAt.getTime() - 10_000), new Date(at + 60_000));
  const known = await knownIds(ctx.db, records.map((r) => r.id));
  return (await settleOutbound(ctx.db, records, known)).adopted;
}

// After a restart: the replies and texts of the last minutes, read from Telnyx's records, so a deploy during sending
// hours loses nothing. Telnyx does not send a report again once the address has failed.
export async function catchUpAfterRestart(ctx: AppContext, minutes = 45, reader: RecordsReader | null = ctx.live): Promise<{ replies: number; adopted: number } | null> {
  if (!reader) return null;
  const cfg = await ctx.settings.get();
  if (cfg.activation === "simulation") return null;
  const at = now().getTime();
  const records = await platformRecords(reader, cfg, new Date(at - minutes * 60_000), new Date(at + 60_000));
  if (!records.length) return { replies: 0, adopted: 0 };
  const known = await knownIds(ctx.db, records.map((r) => r.id));
  const replies = await replayInbound(ctx.db, reader, records, known);
  const { adopted } = await settleOutbound(ctx.db, records, known);
  if (replies || adopted) {
    await ctx.db.insert(auditLog).values({ userName: "platform", action: "records.replayed", detail: { replies, adopted, minutes } });
    console.log(`[records] after the restart: ${replies} reply(ies) added, ${adopted} text(s) confirmed from Telnyx's records`);
  }
  return { replies, adopted };
}

// The cost Telnyx charged for the days already checked, by Eastern day.
export async function chargedDays(db: Db, from: string, to: string): Promise<{ day: string; cost: number; unknownOutbound: number }[]> {
  const rows = await db.select({ day: telnyxDaily.day, cost: telnyxDaily.cost, unknownOutbound: telnyxDaily.unknownOutbound }).from(telnyxDaily).where(and(gte(telnyxDaily.day, from), lte(telnyxDaily.day, to))).orderBy(asc(telnyxDaily.day));
  return rows.map((r) => ({ day: r.day, cost: Number(r.cost), unknownOutbound: r.unknownOutbound }));
}
