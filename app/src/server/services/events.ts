import { and, asc, desc, eq, gte, isNull, sql } from "drizzle-orm";
import { campaignTargets, events, messages, optOuts, owners, phones, statusHistory } from "../db/schema";
import type { Db } from "../db/client";
import type { TelnyxEvent } from "../telnyx/types";
import { classifyKeyword } from "../../shared/keywords";
import { formatPhone } from "../../shared/phone";
import { NEVER_TEXT } from "../../shared/statuses";
import { cancelFollowups, changeStatus } from "./status";
import { afterFailedText } from "./send";
import { now } from "./clock";

function num(v: unknown): string | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : null;
}

function when(v: unknown): Date | null {
  if (!v) return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function summarizeEvent(evt: TelnyxEvent): string {
  const d = evt?.data;
  if (!d) return "(no data)";
  const p = d.payload ?? {};
  const from = p.from?.phone_number ?? p.from ?? "";
  const to = Array.isArray(p.to) ? p.to.map((t: any) => `${t.phone_number}:${t.status}`).join(",") : (p.to ?? "");
  const err = Array.isArray(p.errors) && p.errors.length ? ` error ${p.errors[0]?.code ?? ""}` : "";
  return `${d.event_type} ${from} -> ${to}${p.text ? ` "${String(p.text).slice(0, 60)}"` : ""}${err}`;
}

// The server's log line for an event: what it was and which stored text it belongs to. No phone number and no
// wording, so the hosting company's log holds nothing about an owner.
export function eventLogLine(evt: TelnyxEvent, messageId: number | null = null): string {
  const d = evt?.data;
  if (!d) return "(no data)";
  const p = d.payload ?? {};
  const status = Array.isArray(p.to) && p.to[0]?.status ? ` ${p.to[0].status}` : "";
  const err = Array.isArray(p.errors) && p.errors.length ? ` error ${p.errors[0]?.code ?? ""}` : "";
  return `${d.event_type}${status}${err} · message ${messageId ?? "?"} · telnyx ${p.id ?? "?"}`;
}

// Stores every event, then applies it. Called by the webhook route and by the simulator.
// `messageId` is the stored text the event belongs to, when there is one.
export async function handleTelnyxEvent(
  db: Db,
  evt: TelnyxEvent,
  opts: { signatureValid: boolean | null; simulated: boolean },
): Promise<{ stored: boolean; duplicate: boolean; messageId: number | null }> {
  const d = evt?.data;
  if (!d?.event_type) throw new Error("not a Telnyx event");
  const inserted = await db
    .insert(events)
    .values({
      telnyxEventId: d.id ?? null,
      eventType: d.event_type,
      payload: evt as object,
      signatureValid: opts.signatureValid,
      simulated: opts.simulated,
    })
    .onConflictDoNothing({ target: events.telnyxEventId })
    .returning({ id: events.id });
  if (!inserted.length) return { stored: false, duplicate: true, messageId: null };
  const eventId = inserted[0].id;
  let messageId: number | null = null;
  try {
    messageId = await applyEvent(db, evt);
    await db.update(events).set({ processed: true }).where(eq(events.id, eventId));
  } catch (e) {
    await db
      .update(events)
      .set({ processed: false, error: e instanceof Error ? e.message : String(e) })
      .where(eq(events.id, eventId));
    throw e;
  }
  return { stored: true, duplicate: false, messageId };
}

async function applyEvent(db: Db, evt: TelnyxEvent): Promise<number | null> {
  const type = evt.data.event_type;
  const p = evt.data.payload ?? {};
  if (type === "message.received") return applyInbound(db, p);
  if (type === "message.sent" || type === "message.finalized") return applyOutboundStatus(db, type, p);
  return null;
}

// A text Telnyx never confirmed to us ("not confirmed") that did go out: Telnyx's report for it carries an id we do
// not know. The report is matched to the open text by our number, their number and the exact wording, and the text
// takes Telnyx's id. Only a "not confirmed" text is ever matched this way.
async function adoptUnconfirmed(db: Db, telnyxId: string, p: Record<string, any>): Promise<{ id: number; status: string } | null> {
  const from: string | undefined = p.from?.phone_number;
  const to: string | undefined = Array.isArray(p.to) ? p.to[0]?.phone_number : undefined;
  if (!from || !to || typeof p.text !== "string") return null;
  const [open] = await db
    .select({ id: messages.id, status: messages.status })
    .from(messages)
    .where(
      and(
        eq(messages.direction, "outbound"),
        eq(messages.status, "unconfirmed"),
        isNull(messages.telnyxId),
        eq(messages.fromNumber, from),
        eq(messages.toNumber, to),
        eq(messages.text, p.text),
        gte(messages.createdAt, new Date(now().getTime() - 86400000)),
      ),
    )
    .orderBy(desc(messages.id))
    .limit(1);
  if (!open) return null;
  await db.update(messages).set({ telnyxId, errorText: null }).where(eq(messages.id, open.id));
  console.log(`[send] message ${open.id} was confirmed by Telnyx's report (telnyx ${telnyxId})`);
  return open;
}

export async function applyOutboundStatus(db: Db, type: string, p: Record<string, any>): Promise<number | null> {
  const telnyxId: string | undefined = p.id;
  if (!telnyxId) return null;
  const [known] = await db.select({ id: messages.id, status: messages.status }).from(messages).where(eq(messages.telnyxId, telnyxId));
  const before = known ?? (await adoptUnconfirmed(db, telnyxId, p));
  if (!before) return null;
  const to0 = Array.isArray(p.to) ? p.to[0] : null;
  const carrierStatus: string = to0?.status ?? "";
  let status: string | null = null;
  if (type === "message.sent") status = before.status === "delivered" || before.status === "failed" ? null : "sent";
  else if (carrierStatus === "delivered") status = "delivered";
  else if (carrierStatus === "delivery_failed" || carrierStatus === "sending_failed") status = "failed";
  else if (carrierStatus) status = before.status === "delivered" ? null : "sent";
  const err = Array.isArray(p.errors) && p.errors.length ? p.errors[0] : null;
  await db
    .update(messages)
    .set({
      ...(status ? { status } : {}),
      errorCode: err?.code ? String(err.code) : undefined,
      errorText: err ? (err.detail || err.title || null) : undefined,
      carrier: to0?.carrier || undefined,
      lineType: to0?.line_type || undefined,
      parts: p.parts ?? undefined,
      cost: num(p.cost?.amount) ?? undefined,
      sentAt: when(p.sent_at) ?? undefined,
      completedAt: when(p.completed_at) ?? undefined,
    })
    .where(eq(messages.id, before.id));
  if (status === "failed" && before.status !== "failed") await afterFailedText(db, before.id, err?.code ? String(err.code) : null);
  return before.id;
}

// A text from an owner. The contact becomes unread and unanswered, pending follow-ups are dropped,
// and the status moves by itself: opt-out words close the contact for good; anything else is a reply.
export async function applyInbound(db: Db, p: Record<string, any>): Promise<number | null> {
  const from: string | undefined = p.from?.phone_number;
  const our: string | undefined = Array.isArray(p.to) ? p.to[0]?.phone_number : undefined;
  const text: string = p.text ?? "";
  if (!from) return null;
  const at = when(p.received_at) ?? now();

  let [phone] = await db.select().from(phones).where(eq(phones.phone, from));
  if (!phone) {
    [phone] = await db.insert(phones).values({ phone: from, status: "active", position: 1 }).returning();
  }
  if (phone.ownerId == null) {
    // A number we never imported texted one of ours: it still gets a contact, so nothing is lost.
    const [o] = await db.insert(owners).values({ fullName: formatPhone(from), status: "new", source: "unknown" }).returning({ id: owners.id });
    [phone] = await db.update(phones).set({ ownerId: o.id }).where(eq(phones.id, phone.id)).returning();
  }
  const ownerId = phone.ownerId!;
  const [owner] = await db.select().from(owners).where(eq(owners.id, ownerId));

  const inserted = await db
    .insert(messages)
    .values({
      telnyxId: p.id ?? null,
      ownerId,
      phoneId: phone.id,
      kind: "inbound",
      direction: "inbound",
      fromNumber: from,
      toNumber: our ?? "",
      text,
      status: "received",
      carrier: p.from?.carrier ?? null,
      lineType: p.from?.line_type ?? null,
      parts: p.parts ?? null,
      sentAt: at,
      createdAt: at,
    })
    .onConflictDoNothing({ target: messages.telnyxId })
    .returning({ id: messages.id });
  if (!inserted.length) return null;
  const messageId = inserted[0].id;

  const kw = classifyKeyword(text);
  await cancelFollowups(db, ownerId, kw?.kind === "stop" ? "opted out" : "owner replied");

  if (kw?.kind === "stop") {
    await db.insert(optOuts).values({ phone: from, source: "keyword", keyword: kw.word, ourNumber: our ?? null, at });
    await db
      .update(owners)
      .set({ lastInboundAt: at, lastMessageAt: at, ourNumber: owner.ourNumber ?? our ?? null, unanswered: false, unansweredSince: null, unread: false })
      .where(eq(owners.id, ownerId));
    if (owner.status !== "opted_out") await changeStatus(db, ownerId, "opted_out", { by: "platform", source: "platform", reason: `replied ${kw.word}` });
    return messageId;
  }
  if (kw?.kind === "start") {
    // Recorded, but Opted Out stays until an admin reverses it with a reason (workflow plan §5.7).
    await db.insert(optOuts).values({ phone: from, source: "start", keyword: kw.word, ourNumber: our ?? null, note: "owner replied START", at });
    await db.update(owners).set({ lastInboundAt: at, lastMessageAt: at }).where(eq(owners.id, ownerId));
    return messageId;
  }

  const closed = NEVER_TEXT.includes(owner.status);
  await db
    .update(owners)
    .set({
      lastInboundAt: at,
      lastMessageAt: at,
      ourNumber: owner.ourNumber ?? our ?? null,
      unread: true,
      // Opted-out and excluded contacts never come back into My Tasks.
      unanswered: closed || kw?.kind === "help" ? owner.unanswered : true,
      unansweredSince: closed || kw?.kind === "help" ? owner.unansweredSince : (owner.unanswered ? owner.unansweredSince : at) ?? at,
      snoozeUntil: null,
    })
    .where(eq(owners.id, ownerId));
  if (kw?.kind === "help") return messageId;

  // A reply ends first-text attempts on the contact's other phones, in every campaign.
  await db
    .update(campaignTargets)
    .set({ state: "skipped", reason: "owner replied", updatedAt: now() })
    .where(and(eq(campaignTargets.ownerId, ownerId), eq(campaignTargets.state, "pending")));

  if (["new", "no_response"].includes(owner.status)) {
    await changeStatus(db, ownerId, "no_status", { by: "platform", source: "platform", reason: "owner replied" });
  } else if (owner.status === "followup") {
    // Back in the conversation during the nudges: Interested stays Interested, anyone else is judged afresh.
    const [prev] = await db
      .select({ from: statusHistory.fromStatus })
      .from(statusHistory)
      .where(and(eq(statusHistory.ownerId, ownerId), sql`${statusHistory.toStatus} = 'followup'`))
      .orderBy(desc(statusHistory.id))
      .limit(1);
    const back = prev?.from === "interested" ? "interested" : "no_status";
    await changeStatus(db, ownerId, back, { by: "platform", source: "platform", reason: "owner replied again" });
  } else if (owner.status === "no_response_quiet") {
    await changeStatus(db, ownerId, "no_status", { by: "platform", source: "platform", reason: "owner replied again" });
  }
  return messageId;
}

export { asc };
