import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { campaigns, followups, owners, settings as settingsTable } from "../db/schema";
import type { Db } from "../db/client";
import type { AppContext } from "../app";
import { changeStatus, type StatusChange } from "./status";
import { settingsForOwner } from "./restrictions";
import { now } from "./clock";
import { dateKeyInZone, hourInZone, sendingDayOpen, startOfDayInZone } from "./time";
import { FOLLOWUP_CANDIDATES } from "../../shared/statuses";
import { effectiveSettings } from "../../shared/restrictions";
import type { SettingsShape } from "../../shared/types";

// the team's follow-up flow. A contact who replied and was
// answered but has no outcome by the day's close moves to Follow-Up: nudge 1 is due at the next sending day's
// opening, nudge 2 the sending day after it, and a day after nudge 2 with no reply the contact becomes
// "No Response · went quiet". Nudges are VA clicks from Follow-ups due, never automatic sends (rule S2).

// The nudges sent during the current silence (after the owner's last text).
async function nudgesSince(db: Db, ownerId: number, since: Date | null) {
  return db
    .select({ id: followups.id, number: followups.number, sentAt: followups.sentAt })
    .from(followups)
    .where(and(eq(followups.ownerId, ownerId), eq(followups.kind, "conversation"), sql`${followups.sentAt} is not null`, since ? sql`${followups.sentAt} > ${since}` : undefined))
    .orderBy(asc(followups.sentAt));
}

async function pendingNudge(db: Db, ownerId: number) {
  const [row] = await db
    .select({ id: followups.id })
    .from(followups)
    .where(and(eq(followups.ownerId, ownerId), eq(followups.kind, "conversation"), isNull(followups.sentAt), isNull(followups.cancelledAt)))
    .limit(1);
  return row ?? null;
}

// A nudge row the VA will click, due at the opening of a later sending day: the next one for nudge 1, the
// setting's number of days after nudge 1 for nudge 2.
export async function scheduleNudge(db: Db, cfg: SettingsShape, ownerId: number, number: number, from: Date = now()): Promise<Date> {
  const dueAt = sendingDayOpen(cfg, from, number >= 2 ? cfg.conversationFollowup2Days : 1);
  await db.insert(followups).values({ ownerId, kind: "conversation", number, dueAt, createdAt: from });
  return dueAt;
}

// Follow-Up by hand (the VA): the status, plus the next nudge unless one is already waiting. The timing follows
// the campaign the contact is in.
export async function enterFollowup(db: Db, cfg: SettingsShape, ownerId: number, change: StatusChange, at: Date = now()): Promise<void> {
  await changeStatus(db, ownerId, "followup", change);
  if (await pendingNudge(db, ownerId)) return;
  const [o] = await db.select({ lastInboundAt: owners.lastInboundAt }).from(owners).where(eq(owners.id, ownerId));
  const sent = await nudgesSince(db, ownerId, o?.lastInboundAt ?? null);
  if (sent.length < 2) await scheduleNudge(db, await settingsForOwner(db, cfg, ownerId), ownerId, sent.length + 1, at);
}

// The day's close (7pm Eastern): every replied and answered contact without an outcome gets the next step.
export async function endOfDay(ctx: AppContext, at: Date = now()): Promise<{ followup: number; nudges: number; quiet: number }> {
  const { db } = ctx;
  const cfg = await ctx.settings.get();
  const dayStart = startOfDayInZone(cfg.timeZone, at);
  const rows = await db
    .select()
    .from(owners)
    .where(
      and(
        inArray(owners.status, FOLLOWUP_CANDIDATES),
        eq(owners.unanswered, false),
        sql`${owners.lastInboundAt} is not null`,
        sql`${owners.lastOutboundAt} >= ${owners.lastInboundAt}`,
        or(isNull(owners.snoozeUntil), lte(owners.snoozeUntil, at)),
      ),
    );
  let followup = 0;
  let nudges = 0;
  let quiet = 0;
  // Each contact follows the timing of their own campaign.
  const camps = new Map((await db.select({ id: campaigns.id, restrictions: campaigns.restrictions }).from(campaigns)).map((c) => [c.id, c.restrictions]));
  for (const o of rows) {
    if (await pendingNudge(db, o.id)) continue;
    const eff = effectiveSettings(cfg, o.firstCampaignId != null ? (camps.get(o.firstCampaignId) ?? null) : null);
    const sent = await nudgesSince(db, o.id, o.lastInboundAt);
    if (sent.length >= 2) {
      // Both nudges out: went quiet once the setting's number of days has passed since the last one.
      const cutoff = new Date(dayStart.getTime() - (eff.quietAfterFollowup2Days - 1) * 86400000);
      if (sent[sent.length - 1].sentAt!.getTime() < cutoff.getTime()) {
        await changeStatus(db, o.id, "no_response_quiet", { by: "platform", source: "platform", reason: "no reply after 2 follow-ups" });
        quiet++;
      }
      continue;
    }
    // No Status is cleared the same day. Interested was judged already: it is nudged after a day of silence.
    if (o.status === "interested" && o.lastInboundAt!.getTime() >= dayStart.getTime()) continue;
    if (o.status !== "followup") {
      await changeStatus(db, o.id, "followup", { by: "platform", source: "platform", reason: o.status === "no_status" ? "no status by end of day" : "went quiet" });
      followup++;
    }
    await scheduleNudge(db, eff, o.id, sent.length + 1, at);
    nudges++;
  }
  return { followup, nudges, quiet };
}

const RUN_KEY = "dayCloseRun";

// Runs the close once per day, after sending hours end; a day missed while the server was down is run on the next start.
export async function closeDayIfDue(ctx: AppContext): Promise<boolean> {
  const cfg = await ctx.settings.get();
  const at = now();
  const today = dateKeyInZone(cfg.timeZone, at);
  const [row] = await ctx.db.select({ value: settingsTable.value }).from(settingsTable).where(eq(settingsTable.key, RUN_KEY));
  const last = typeof row?.value === "string" ? row.value : null;
  if (last === today) return false;
  const yesterday = dateKeyInZone(cfg.timeZone, new Date(at.getTime() - 86400000));
  const missed = last != null && last < yesterday;
  if (!missed && hourInZone(cfg.timeZone, at) < cfg.quietHoursEnd) return false;
  await endOfDay(ctx, at);
  await ctx.db
    .insert(settingsTable)
    .values({ key: RUN_KEY, value: today })
    .onConflictDoUpdate({ target: settingsTable.key, set: { value: today, updatedAt: new Date() } });
  return true;
}
