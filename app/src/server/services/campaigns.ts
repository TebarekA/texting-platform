import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { campaignLists, campaignTargets, campaigns, listMembers, lists, messages, owners, phones, templates, users } from "../db/schema";
import type { Db } from "../db/client";
import { dateKeyInZone, startOfDayInZone } from "./time";
import { now } from "./clock";
import { REENTRY_GAP_SETTING, statusLabel } from "../../shared/statuses";
import { effectiveSettings } from "../../shared/restrictions";
import { validateCampaignRestrictions } from "./restrictions";
import type { CampaignRestrictions, CampaignRow, SettingsShape } from "../../shared/types";

export interface CampaignInput {
  name: string;
  listIds: number[];
  templateIds: number[];
  agentIds: number[];
  dailyTarget?: number;
  areaCode?: string;
  restrictions?: CampaignRestrictions | null;
  // Evergreen: re-queues its own contacts when their repeat gap has passed.
  repeat?: boolean;
  createdBy: string;
}

// Rule C8: a campaign runs on 5 to 10 first-text templates (the range is a setting).
export async function templateProblems(db: Db, templateIds: number[], cfg: SettingsShape): Promise<string[]> {
  const rows = templateIds.length ? await db.select().from(templates).where(inArray(templates.id, templateIds)) : [];
  const usable = rows.filter((t) => t.kind === "first_text" && t.active);
  const problems: string[] = [];
  if (usable.length < cfg.minTemplatesPerCampaign || usable.length > cfg.maxTemplatesPerCampaign)
    problems.push(`Needs ${cfg.minTemplatesPerCampaign} to ${cfg.maxTemplatesPerCampaign} active first-text templates, has ${usable.length}`);
  return problems;
}

export async function createCampaign(db: Db, input: CampaignInput, cfg: SettingsShape): Promise<CampaignRow> {
  if (!input.name?.trim()) throw new Error("Name the campaign");
  if (!input.listIds?.length) throw new Error("Choose at least one list");
  const restrictions = input.restrictions ? validateCampaignRestrictions(input.restrictions, cfg) : null;
  const eff = effectiveSettings(cfg, restrictions);
  const problems = await templateProblems(db, input.templateIds ?? [], eff);
  if (problems.length) throw new Error(problems[0]);
  const [c] = await db
    .insert(campaigns)
    .values({
      name: input.name.trim(),
      areaCode: input.areaCode?.trim() || "555",
      dailyTarget: Math.max(1, Number(input.dailyTarget) || cfg.targetFirstTextsPerDay),
      hoursStart: eff.quietHoursStart,
      hoursEnd: eff.quietHoursEnd,
      templateIds: input.templateIds,
      agentIds: input.agentIds ?? [],
      restrictions,
      repeat: Boolean(input.repeat),
      createdBy: input.createdBy,
    })
    .returning();
  await db.insert(campaignLists).values(input.listIds.map((listId) => ({ campaignId: c.id, listId })));
  await buildTargets(db, c.id, input.listIds, eff);
  const [row] = await listCampaigns(db, cfg, { onlyId: c.id });
  return row;
}

type OwnerRow = typeof owners.$inferSelect;
type Eligibility = { ok: true } | { ok: false; reason: string; waitUntil?: Date };

// Who may get a first text: new contacts; and contacts
// in No Response, No Response · went quiet or Not interested once the setting's gap since their last text has
// passed. Everyone else (Interested, Lead, in the CRM's hands, Sold, Listed, Opted out, Excluded, Failed text)
// never gets another first text.
export function firstTextEligibility(o: Pick<OwnerRow, "status" | "lastMessageAt" | "statusSetAt" | "firstTextAt">, cfg: SettingsShape, at: Date = now()): Eligibility {
  if (o.status === "new" || o.status === "excluded_wrong_number") return { ok: true };
  const key = (REENTRY_GAP_SETTING as Record<string, keyof SettingsShape | undefined>)[o.status];
  if (!key) return { ok: false, reason: statusLabel(o.status).toLowerCase() };
  const since = o.lastMessageAt ?? o.statusSetAt ?? o.firstTextAt;
  if (!since) return { ok: true };
  const waitUntil = new Date(since.getTime() + Number(cfg[key]) * 86400000);
  if (waitUntil.getTime() <= at.getTime()) return { ok: true };
  return { ok: false, reason: `waiting until ${dateKeyInZone(cfg.timeZone, waitUntil)}`, waitUntil };
}

// Only contacts who may get a first text enter a campaign's queue; the rest of the lists are stored with the reason,
// so the numbers add up. A contact still inside a repeat gap waits, and a job releases them when it has passed.
// A contact is queued by one campaign at a time.
async function buildTargets(db: Db, campaignId: number, listIds: number[], cfg: SettingsShape) {
  const members = await db.selectDistinct({ ownerId: listMembers.ownerId }).from(listMembers).where(inArray(listMembers.listId, listIds));
  const ownerIds = members.map((m) => m.ownerId);
  if (!ownerIds.length) return;
  const at = now();
  const rows = await db.select().from(owners).where(inArray(owners.id, ownerIds));
  const elsewhere = new Set(
    (
      await db
        .select({ ownerId: campaignTargets.ownerId })
        .from(campaignTargets)
        .where(and(inArray(campaignTargets.ownerId, ownerIds), inArray(campaignTargets.state, ["pending", "waiting"])))
    ).map((t) => t.ownerId),
  );
  const active = await db
    .select({ ownerId: phones.ownerId, n: sql<number>`count(*)::int` })
    .from(phones)
    .where(and(inArray(phones.ownerId, ownerIds), eq(phones.status, "active")))
    .groupBy(phones.ownerId);
  const activeBy = new Map(active.map((a) => [a.ownerId, a.n]));
  const values = rows.map((o) => {
    const e = firstTextEligibility(o, cfg, at);
    let state = "pending";
    let reason: string | null = null;
    let waitUntil: Date | null = null;
    if (!e.ok && e.waitUntil) {
      state = "waiting";
      reason = e.reason;
      waitUntil = e.waitUntil;
    } else if (!e.ok) {
      state = "suppressed";
      reason = e.reason;
    } else if (elsewhere.has(o.id)) {
      state = "suppressed";
      reason = "in another campaign";
    } else if (!activeBy.get(o.id)) {
      state = "suppressed";
      reason = "no usable phone";
    }
    return { campaignId, ownerId: o.id, state, reason, waitUntil, updatedAt: at };
  });
  for (let i = 0; i < values.length; i += 500) await db.insert(campaignTargets).values(values.slice(i, i + 500)).onConflictDoNothing();
}

// Repeat-campaign targets whose gap has passed go into the queue, if the contact still qualifies (hourly job).
export async function releaseWaitingTargets(db: Db, cfg: SettingsShape, at: Date = now()): Promise<number> {
  const due = await db
    .select()
    .from(campaignTargets)
    .where(and(eq(campaignTargets.state, "waiting"), lte(campaignTargets.waitUntil, at)));
  let released = 0;
  const camps = new Map((await db.select({ id: campaigns.id, restrictions: campaigns.restrictions }).from(campaigns)).map((c) => [c.id, c.restrictions]));
  for (const t of due) {
    const [o] = await db.select().from(owners).where(eq(owners.id, t.ownerId));
    const eff = effectiveSettings(cfg, camps.get(t.campaignId) ?? null);
    const e: Eligibility = o ? firstTextEligibility(o, eff, at) : { ok: false, reason: "contact removed" };
    if (!e.ok) {
      // The gap moved (they were texted again elsewhere) or the contact no longer qualifies.
      await db
        .update(campaignTargets)
        .set(e.waitUntil ? { reason: e.reason, waitUntil: e.waitUntil, updatedAt: at } : { state: "suppressed", reason: e.reason, waitUntil: null, updatedAt: at })
        .where(eq(campaignTargets.id, t.id));
      continue;
    }
    const [elsewhere] = await db
      .select({ id: campaignTargets.id })
      .from(campaignTargets)
      .where(and(eq(campaignTargets.ownerId, t.ownerId), eq(campaignTargets.state, "pending")))
      .limit(1);
    await db
      .update(campaignTargets)
      .set(elsewhere ? { state: "suppressed", reason: "in another campaign", waitUntil: null, updatedAt: at } : { state: "pending", reason: null, waitUntil: null, updatedAt: at })
      .where(eq(campaignTargets.id, t.id));
    if (!elsewhere) released++;
  }
  return released;
}

export async function listCampaigns(db: Db, cfg: SettingsShape, opts: { onlyId?: number; agentId?: number } = {}): Promise<CampaignRow[]> {
  let rows = await db
    .select()
    .from(campaigns)
    .where(opts.onlyId ? eq(campaigns.id, opts.onlyId) : undefined)
    .orderBy(desc(campaigns.id));
  if (opts.agentId != null) rows = rows.filter((c) => c.agentIds.includes(opts.agentId!));
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  // Six independent reads, asked together: one wait instead of six (each trip to the database costs the same time).
  const [counts, today, realness, listNames, people, tpl] = await Promise.all([
    db
      .select({ campaignId: campaignTargets.campaignId, state: campaignTargets.state, n: sql<number>`count(*)::int` })
      .from(campaignTargets)
      .where(inArray(campaignTargets.campaignId, ids))
      .groupBy(campaignTargets.campaignId, campaignTargets.state),
    db
      .select({ campaignId: messages.campaignId, n: sql<number>`count(*)::int` })
      .from(messages)
      .where(and(inArray(messages.campaignId, ids), eq(messages.kind, "first_text"), gte(messages.createdAt, startOfDayInZone(cfg.timeZone))))
      .groupBy(messages.campaignId),
    // A campaign is practice when every contact in it is a sample or a number nobody can own: hidden in Live.
    db
      .select({ campaignId: campaignTargets.campaignId, total: sql<number>`count(*)::int`, real: sql<number>`count(*) filter (where ${owners.source} is null or ${owners.source} not in ('sample', 'practice'))::int` })
      .from(campaignTargets)
      .innerJoin(owners, eq(owners.id, campaignTargets.ownerId))
      .where(inArray(campaignTargets.campaignId, ids))
      .groupBy(campaignTargets.campaignId),
    db
      .select({ campaignId: campaignLists.campaignId, name: lists.name })
      .from(campaignLists)
      .innerJoin(lists, eq(lists.id, campaignLists.listId))
      .where(inArray(campaignLists.campaignId, ids)),
    db.select({ id: users.id, name: users.name, firstName: users.firstName }).from(users),
    db.select({ id: templates.id, kind: templates.kind, active: templates.active }).from(templates),
  ]);

  return rows.map((c) => {
    const get = (state: string) => counts.find((x) => x.campaignId === c.id && x.state === state)?.n ?? 0;
    const sent = get("sent");
    const pending = get("pending");
    const waiting = get("waiting");
    const suppressed = get("suppressed");
    const skipped = get("skipped");
    const eff = effectiveSettings(cfg, c.restrictions ?? null);
    const usable = tpl.filter((t) => c.templateIds.includes(t.id) && t.kind === "first_text" && t.active).length;
    const problems: string[] = [];
    if (usable < eff.minTemplatesPerCampaign || usable > eff.maxTemplatesPerCampaign)
      problems.push(`Needs ${eff.minTemplatesPerCampaign} to ${eff.maxTemplatesPerCampaign} active first-text templates, has ${usable}`);
    if (!c.agentIds.length) problems.push("No VA assigned");
    return {
      id: c.id,
      name: c.name,
      status: c.status,
      areaCode: c.areaCode,
      dailyTarget: c.dailyTarget,
      templateIds: c.templateIds,
      agentIds: c.agentIds,
      agents: c.agentIds.map((id) => people.find((p) => p.id === id)).filter(Boolean).map((p) => p!.firstName || p!.name),
      lists: listNames.filter((l) => l.campaignId === c.id).map((l) => l.name),
      total: sent + pending + waiting + suppressed + skipped,
      sent,
      pending,
      waiting,
      suppressed,
      skipped,
      sentToday: today.find((t) => t.campaignId === c.id)?.n ?? 0,
      daysLeft: pending > 0 ? Math.ceil(pending / Math.max(1, c.dailyTarget)) : 0,
      createdAt: c.createdAt.toISOString(),
      problems,
      restrictions: c.restrictions ?? null,
      repeat: c.repeat,
      practice: (() => {
        const r = realness.find((x) => x.campaignId === c.id);
        return Boolean(r && r.total > 0 && r.real === 0);
      })(),
    };
  });
}

export async function updateCampaign(
  db: Db,
  id: number,
  patch: { status?: string; dailyTarget?: number; templateIds?: number[]; agentIds?: number[]; areaCode?: string; name?: string; restrictions?: CampaignRestrictions | null; repeat?: boolean },
  cfg: SettingsShape,
): Promise<CampaignRow> {
  if (patch.status && !["active", "paused", "done"].includes(patch.status)) throw new Error("Unknown campaign status");
  const [cur] = await db.select().from(campaigns).where(eq(campaigns.id, id));
  if (!cur) throw new Error("Campaign not found");
  // restrictions: undefined = unchanged, null = back to the defaults, an object = this campaign's own values.
  const restrictions = patch.restrictions === undefined ? undefined : patch.restrictions === null ? null : validateCampaignRestrictions(patch.restrictions, cfg);
  const eff = effectiveSettings(cfg, restrictions === undefined ? (cur.restrictions ?? null) : restrictions);
  if (patch.templateIds || restrictions !== undefined) {
    const problems = await templateProblems(db, patch.templateIds ?? cur.templateIds, eff);
    if (problems.length) throw new Error(problems[0]);
  }
  await db
    .update(campaigns)
    .set({
      status: patch.status,
      dailyTarget: patch.dailyTarget != null ? Math.max(1, Number(patch.dailyTarget)) : undefined,
      templateIds: patch.templateIds,
      agentIds: patch.agentIds,
      areaCode: patch.areaCode?.trim() || undefined,
      name: patch.name?.trim() || undefined,
      restrictions,
      repeat: patch.repeat,
    })
    .where(eq(campaigns.id, id));
  const [row] = await listCampaigns(db, cfg, { onlyId: id });
  if (!row) throw new Error("Campaign not found");
  return row;
}

// Removes the campaign and its queue. Texts already sent keep their history (they lose only the campaign label).
export async function deleteCampaign(db: Db, id: number): Promise<void> {
  const [c] = await db.select({ id: campaigns.id }).from(campaigns).where(eq(campaigns.id, id));
  if (!c) throw new Error("Campaign not found");
  await db.update(messages).set({ campaignId: null }).where(eq(messages.campaignId, id));
  await db.delete(campaignTargets).where(eq(campaignTargets.campaignId, id));
  await db.delete(campaignLists).where(eq(campaignLists.campaignId, id));
  await db.delete(campaigns).where(eq(campaigns.id, id));
}

// A running campaign can take more lists: the new contacts join its queue under its own rules.
export async function addListsToCampaign(db: Db, id: number, listIds: number[], cfg: SettingsShape): Promise<CampaignRow> {
  const [c] = await db.select().from(campaigns).where(eq(campaigns.id, id));
  if (!c) throw new Error("Campaign not found");
  if (!listIds.length) throw new Error("Choose at least one list");
  const have = new Set((await db.select({ listId: campaignLists.listId }).from(campaignLists).where(eq(campaignLists.campaignId, id))).map((l) => l.listId));
  const fresh = listIds.filter((l) => !have.has(l));
  if (!fresh.length) throw new Error("Already in this campaign");
  await db.insert(campaignLists).values(fresh.map((listId) => ({ campaignId: id, listId })));
  await buildTargets(db, id, fresh, effectiveSettings(cfg, c.restrictions ?? null));
  const [row] = await listCampaigns(db, cfg, { onlyId: id });
  return row;
}

// Evergreen campaigns: a campaign set to repeat queues its own contacts again once their repeat gap
// has passed, with no new list and no new campaign. Until then a texted contact stays counted as sent. Hourly.
export async function requeueRepeatCampaigns(db: Db, cfg: SettingsShape, at: Date = now()): Promise<number> {
  const camps = await db.select().from(campaigns).where(and(eq(campaigns.repeat, true), eq(campaigns.status, "active")));
  let n = 0;
  for (const c of camps) {
    const eff = effectiveSettings(cfg, c.restrictions ?? null);
    const rows = await db
      .select({ t: campaignTargets, o: owners })
      .from(campaignTargets)
      .innerJoin(owners, eq(owners.id, campaignTargets.ownerId))
      .where(and(eq(campaignTargets.campaignId, c.id), inArray(campaignTargets.state, ["sent", "suppressed", "skipped"])));
    for (const { t, o } of rows) {
      if (o.status === "new" || !firstTextEligibility(o, eff, at).ok) continue;
      const [elsewhere] = await db
        .select({ id: campaignTargets.id })
        .from(campaignTargets)
        .where(and(eq(campaignTargets.ownerId, o.id), inArray(campaignTargets.state, ["pending", "waiting"])))
        .limit(1);
      if (elsewhere) continue;
      await db.update(campaignTargets).set({ state: "pending", reason: "repeat", waitUntil: null, phoneId: null, messageId: null, updatedAt: at }).where(eq(campaignTargets.id, t.id));
      n++;
    }
  }
  return n;
}
