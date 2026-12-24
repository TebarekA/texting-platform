import { and, asc, desc, eq, gte, lte, sql } from "drizzle-orm";
import { leadDecisions, messages, owners, phones, properties } from "../db/schema";
import type { Db } from "../db/client";
import type { AppContext } from "../app";
import { isPracticeSource } from "./practice";
import { changeStatus, type StatusSource } from "./status";
import { now } from "./clock";
import { LEAD_REASONS } from "../../shared/statuses";
import type { LeadDecisionRow, SettingsShape } from "../../shared/types";

// The hand-off of a Lead to the acquisitions CRM. Sending is the VA's act, never the platform's.
// A contact with 3 of 4 answers becomes a Lead and waits in "Leads to send"; the VA sends it (reason pre-filled)
// or holds it with a reason; any other contact can be sent from the conversation with a reason. Every decision is
// kept, so the team can see why leads were sent or held. While the CRM is not connected, a sent lead waits here
// (status Lead, decision send) and goes out the moment the connection exists.

const reasonLabel = (id: string) => LEAD_REASONS.find((r) => r.id === id)?.label ?? id;

async function payload(db: Db, ownerId: number) {
  const [o] = await db.select().from(owners).where(eq(owners.id, ownerId));
  const ph = await db.select().from(phones).where(eq(phones.ownerId, ownerId)).orderBy(asc(phones.position));
  const pr = await db.select().from(properties).where(eq(properties.ownerId, ownerId)).orderBy(asc(properties.id));
  const ms = await db.select().from(messages).where(eq(messages.ownerId, ownerId)).orderBy(asc(messages.id));
  const decision = await latestDecision(db, ownerId);
  return {
    contact: { id: o.id, fullName: o.fullName, firstName: o.firstName, lastName: o.lastName, mailingAddress: o.mailingAddress, mailingCity: o.mailingCity, mailingState: o.mailingState, mailingZip: o.mailingZip },
    phones: ph.map((p) => ({ phone: p.phone, status: p.status })),
    properties: pr.map((p) => ({ address: p.address, city: p.city, state: p.state, zip: p.zip })),
    answers: { timeline: Boolean(o.cbTimelineAt), condition: Boolean(o.cbConditionAt), motivation: Boolean(o.cbMotivationAt), price: Boolean(o.cbPriceAt) },
    sentBy: decision ? { by: decision.by, reason: reasonLabel(decision.reason), note: decision.note } : null,
    conversation: ms.map((m) => ({ at: (m.sentAt ?? m.createdAt).toISOString(), direction: m.direction, text: m.text, by: m.sentBy })),
  };
}

export async function latestDecision(db: Db, ownerId: number): Promise<LeadDecisionRow | null> {
  const [d] = await db.select().from(leadDecisions).where(eq(leadDecisions.ownerId, ownerId)).orderBy(desc(leadDecisions.id)).limit(1);
  return d ? { decision: d.decision as "send" | "hold", reason: d.reason, note: d.note, by: d.byUser, at: d.at.toISOString() } : null;
}

// The VA's decision. "send" makes the contact a Lead if it is not one yet, then hands it off when the CRM is connected.
export async function decideLead(
  db: Db,
  cfg: SettingsShape,
  ownerId: number,
  input: { decision: "send" | "hold"; reason: string; note?: string | null },
  by: string,
  source: StatusSource,
  fetcher: typeof fetch = fetch,
): Promise<{ status: string; handOff: "sent" | "waiting" | "failed" | null }> {
  if (input.decision !== "send" && input.decision !== "hold") throw new Error("Send or hold");
  if (!LEAD_REASONS.some((r) => r.id === input.reason)) throw new Error("Pick a reason");
  const note = input.note?.trim() || null;
  if (input.reason === "other" && !note) throw new Error("Say why");
  const [o] = await db.select().from(owners).where(eq(owners.id, ownerId));
  if (!o) throw new Error("Contact not found");
  if (o.status === "opted_out" || o.status.startsWith("excluded_")) throw new Error("This contact is closed");
  if (o.status === "sent_to_crm") throw new Error("Already sent to the CRM");
  if (isPracticeSource(o.source)) throw new Error("Practice contacts are never sent");
  if (input.decision === "hold" && o.status !== "lead") throw new Error("Only a Lead can be held");
  await db.insert(leadDecisions).values({ ownerId, decision: input.decision, reason: input.reason, note, byUser: by, at: now() });
  if (input.decision === "hold") return { status: o.status, handOff: null };
  if (o.status !== "lead") await changeStatus(db, ownerId, "lead", { by, source, reason: `sent as a lead: ${reasonLabel(input.reason)}${note ? ` (${note})` : ""}` });
  const handOff = await handOffLead(db, cfg, ownerId, fetcher);
  const [after] = await db.select({ status: owners.status }).from(owners).where(eq(owners.id, ownerId));
  return { status: after.status, handOff };
}

// Sends one lead the VA decided to send, when the CRM is connected; otherwise it waits.
export async function handOffLead(db: Db, cfg: SettingsShape, ownerId: number, fetcher: typeof fetch = fetch): Promise<"sent" | "waiting" | "failed"> {
  if (!cfg.crmEnabled || !cfg.crmWebhookUrl) return "waiting";
  const [o] = await db.select({ status: owners.status, source: owners.source }).from(owners).where(eq(owners.id, ownerId));
  // A sample or practice contact never leaves the platform; an undecided or held lead stays with the VA.
  if (!o || o.status !== "lead" || isPracticeSource(o.source)) return "waiting";
  const d = await latestDecision(db, ownerId);
  if (d?.decision !== "send") return "waiting";
  try {
    const res = await fetcher(cfg.crmWebhookUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(await payload(db, ownerId)) });
    if (!res.ok) return "failed";
  } catch {
    return "failed";
  }
  await changeStatus(db, ownerId, "sent_to_crm", { by: "platform", source: "platform", reason: `sent by ${d.by ?? "the VA"}: ${reasonLabel(d.reason)}` });
  return "sent";
}

// Leads the VA sent while the CRM was not connected go out as soon as it is (job every 5 minutes).
export async function flushWaitingLeads(ctx: AppContext, fetcher: typeof fetch = fetch): Promise<{ sent: number; failed: number }> {
  const cfg = await ctx.settings.get();
  const waiting = await ctx.db.select({ id: owners.id }).from(owners).where(eq(owners.status, "lead"));
  let sent = 0;
  let failed = 0;
  for (const w of waiting) {
    const r = await handOffLead(ctx.db, cfg, w.id, fetcher);
    if (r === "sent") sent++;
    else if (r === "failed") failed++;
  }
  return { sent, failed };
}

// Leads the VA sent that still wait for the connection (status Lead, latest decision send).
export async function approvedWaitingLeads(db: Db): Promise<{ id: number; fullName: string; statusSetAt: Date | null }[]> {
  const rows = await db
    .select({ id: owners.id, fullName: owners.fullName, statusSetAt: owners.statusSetAt })
    .from(owners)
    .where(and(eq(owners.status, "lead"), sql`(${owners.source} is null or ${owners.source} not in ('sample', 'practice'))`))
    .orderBy(asc(owners.statusSetAt));
  const out: { id: number; fullName: string; statusSetAt: Date | null }[] = [];
  for (const r of rows) if ((await latestDecision(db, r.id))?.decision === "send") out.push(r);
  return out;
}

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

// "Waiting for the CRM": the leads the VA sent, for the admin to pass on by hand while the connection is not there.
export async function waitingLeadsCsv(db: Db): Promise<string> {
  const waiting = await approvedWaitingLeads(db);
  const lines = [["Name", "Phones", "Properties", "Timeline", "Condition", "Motivation", "Price", "Lead since", "Sent by", "Reason", "Conversation"].map(csvCell).join(",")];
  for (const o of waiting) {
    const p = await payload(db, o.id);
    lines.push(
      [
        o.fullName,
        p.phones.map((x) => x.phone).join(" | "),
        p.properties.map((x) => [x.address, x.city, x.state, x.zip].filter(Boolean).join(" ")).join(" | "),
        p.answers.timeline ? "yes" : "",
        p.answers.condition ? "yes" : "",
        p.answers.motivation ? "yes" : "",
        p.answers.price ? "yes" : "",
        o.statusSetAt?.toISOString() ?? "",
        p.sentBy?.by ?? "",
        p.sentBy ? `${p.sentBy.reason}${p.sentBy.note ? `: ${p.sentBy.note}` : ""}` : "",
        p.conversation.map((m) => `${m.direction === "inbound" ? "Owner" : m.by || "Us"}: ${m.text}`).join("\n"),
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return lines.join("\r\n");
}

// Why leads were sent or held, counted, for Analytics.
export async function leadReasonCounts(db: Db, from: Date, to: Date): Promise<{ decision: string; reason: string; count: number }[]> {
  const rows = await db
    .select({ decision: leadDecisions.decision, reason: leadDecisions.reason, count: sql<number>`count(*)::int` })
    .from(leadDecisions)
    .where(and(gte(leadDecisions.at, from), lte(leadDecisions.at, to)))
    .groupBy(leadDecisions.decision, leadDecisions.reason);
  return rows.map((r) => ({ decision: r.decision, reason: reasonLabel(r.reason), count: r.count })).sort((a, b) => b.count - a.count);
}
