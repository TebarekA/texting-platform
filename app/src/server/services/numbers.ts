import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { messages, numbers } from "../db/schema";
import type { Db } from "../db/client";
import type { TelnyxClient, TelnyxNumber } from "../telnyx/types";
import type { NumberRow, SettingsShape } from "../../shared/types";
import { startOfDayInZone } from "./time";

const NOT_ELIGIBLE = "not eligible";

// The guardrail from the account review: a number may send only when it is active, on one of the
// platform's own messaging profiles (never the previous tool's), and ASSIGNED on an approved 10DLC campaign.
export function eligibility(n: TelnyxNumber, cfg: SettingsShape): { ok: boolean; reason: string | null } {
  if (n.status !== "active") return { ok: false, reason: `${NOT_ELIGIBLE}: Telnyx status ${n.status ?? "unknown"}` };
  if (!n.profileId || !cfg.platformProfileIds.includes(n.profileId))
    return { ok: false, reason: `${NOT_ELIGIBLE}: on profile ${n.profileName ?? "none"}` };
  if (n.campaignStatus !== "ASSIGNED") return { ok: false, reason: `${NOT_ELIGIBLE}: campaign ${n.campaignStatus ?? "none"}` };
  if (!n.campaignTcrId || !cfg.approvedCampaigns.includes(n.campaignTcrId))
    return { ok: false, reason: `${NOT_ELIGIBLE}: campaign ${n.campaignTcrId} not approved` };
  return { ok: true, reason: null };
}

export async function syncNumbers(db: Db, client: TelnyxClient, cfg: SettingsShape) {
  const remote = await client.listNumbers();
  const local = await db.select().from(numbers);
  const byId = new Map(local.map((n) => [n.id, n]));
  const seen = new Set<string>();
  let inserted = 0;
  let updated = 0;
  let eligible = 0;
  const newEligible: string[] = [];
  const now = new Date();

  for (const n of remote) {
    seen.add(n.id);
    const e = eligibility(n, cfg);
    if (e.ok) eligible++;
    const prev = byId.get(n.id);
    const base = {
      phone: n.phone,
      status: n.status,
      profileId: n.profileId,
      profileName: n.profileName,
      campaignTcrId: n.campaignTcrId,
      campaignStatus: n.campaignStatus,
      tags: n.tags,
      health: n.health,
      syncedAt: now,
    };
    if (!prev) {
      await db.insert(numbers).values({ id: n.id, ...base, enabled: e.ok, pausedReason: e.reason });
      inserted++;
      if (e.ok) newEligible.push(n.id);
    } else {
      const wasAuto = !prev.pausedReason || prev.pausedReason.startsWith(NOT_ELIGIBLE);
      await db
        .update(numbers)
        .set({
          ...base,
          enabled: e.ok ? prev.enabled : false,
          pausedReason: e.ok ? (wasAuto ? null : prev.pausedReason) : e.reason,
        })
        .where(eq(numbers.id, n.id));
      updated++;
    }
  }
  for (const n of local) {
    if (!seen.has(n.id) && n.status !== "released") {
      await db
        .update(numbers)
        .set({ status: "released", enabled: false, pausedReason: `${NOT_ELIGIBLE}: no longer in Telnyx`, syncedAt: now })
        .where(eq(numbers.id, n.id));
    }
  }
  // A new number that can send gets the company's call forwarding straight away, when one is set.
  if (cfg.callForwardTo && newEligible.length) await applyCallForwarding(db, client, cfg.callForwardTo, newEligible);
  return { total: remote.length, inserted, updated, eligible, syncedAt: now.toISOString() };
}

// Calls to the texting numbers forward to the company's phone system. Applied through Telnyx to
// every number that can send; a Telnyx write, so it runs when an admin saves the setting or enables a number, or
// when a sync finds a new eligible number while a forwarding number is set. null switches forwarding off.
export async function applyCallForwarding(db: Db, client: TelnyxClient, forwardsTo: string | null, onlyIds?: string[]): Promise<{ applied: number; failed: string[] }> {
  if (onlyIds && !onlyIds.length) return { applied: 0, failed: [] };
  const rows = await db
    .select()
    .from(numbers)
    .where(and(eq(numbers.enabled, true), onlyIds ? inArray(numbers.id, onlyIds) : undefined));
  const failed: string[] = [];
  let applied = 0;
  for (const n of rows) {
    try {
      await client.setCallForwarding(n.id, forwardsTo);
      applied++;
    } catch {
      failed.push(n.phone);
    }
  }
  return { applied, failed };
}

export async function listNumbers(db: Db, cfg: SettingsShape): Promise<NumberRow[]> {
  const rows = await db.select().from(numbers).orderBy(numbers.phone);
  const since = startOfDayInZone(cfg.timeZone);
  const counts = await db
    .select({ from: messages.fromNumber, n: sql<number>`count(*)::int` })
    .from(messages)
    .where(and(eq(messages.direction, "outbound"), gte(messages.createdAt, since)))
    .groupBy(messages.fromNumber);
  const sent = new Map(counts.map((c) => [c.from, c.n]));
  return rows.map((r) => ({
    id: r.id,
    phone: r.phone,
    status: r.status,
    profileId: r.profileId,
    profileName: r.profileName,
    campaignTcrId: r.campaignTcrId,
    campaignStatus: r.campaignStatus,
    tags: r.tags,
    enabled: r.enabled,
    pausedReason: r.pausedReason,
    dailyCap: r.dailyCap ?? cfg.perNumberDailyCap,
    sentToday: sent.get(r.phone) ?? 0,
    syncedAt: r.syncedAt ? r.syncedAt.toISOString() : null,
  }));
}

export async function setNumberEnabled(db: Db, id: string, enabled: boolean, by: string) {
  const [row] = await db.select().from(numbers).where(eq(numbers.id, id));
  if (!row) throw new Error("number not found");
  if (enabled && row.pausedReason?.startsWith(NOT_ELIGIBLE)) throw new Error(row.pausedReason);
  await db
    .update(numbers)
    .set({ enabled, pausedReason: enabled ? null : `paused by ${by}` })
    .where(eq(numbers.id, id));
}
