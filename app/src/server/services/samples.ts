import crypto from "node:crypto";
import { and, asc, eq, inArray, like, notInArray, or } from "drizzle-orm";
import { campaignTargets, checkboxEvents, conversations, followups, leadDecisions, listMembers, messages, numbers, optOuts, owners, phones, properties, statusHistory, templates, users } from "../db/schema";
import type { Db } from "../db/client";
import type { Actor } from "./send";
import { now } from "./clock";
import { sendingAllowed, zonedTimeToUtc, zoneParts } from "./time";
import { SIM_TEST_NUMBER } from "../telnyx/simulated";
import { countSegments, renderTemplate } from "../../shared/sms";
import type { CheckboxId } from "../../shared/statuses";
import type { SettingsShape } from "../../shared/types";

// Sample contacts: made-up owners on numbers nobody can have, so a VA can practise the lists of My Tasks that
// first texts alone never fill (Replies, Follow-ups due, No Status, No-response follow-ups). Simulation only.
// "Reset test values" in Settings removes them and seeds them again as new, whatever was done to them in between.

export const SAMPLE_SOURCE = "sample";
// 555-100-xxxx: no US exchange starts with 0 or 1, so these numbers cannot belong to anyone. "Simulate reply" works on them.
const SAMPLE_PREFIX = "+1555100";
// Opt-out rows that came from Telnyx or previous tool are history and stay, even for a sample number.
const IMPORTED_OPT_OUTS = ["telnyx_import", "history_import"];

// Wording for a scripted reply when the library has no active quick reply for the step, or its placeholders cannot be filled.
const FALLBACK: Record<string, string> = {
  confirm: "Thanks for getting back to me. Am I speaking with {first_name}?",
  introduce: "My name is {va_name}. I work with a small local group that buys homes in the area.",
  timeline: "If you did sell, how soon would you want to be done with it?",
  condition: "How would you describe the condition of the home? Any big repairs it needs?",
  motivation: "What has you thinking about selling, if you don't mind me asking?",
};

// Removes contacts completely, in foreign-key order. Opt-out history is not touched: it is permanent and the importer reads it.
export async function deleteContacts(db: Db, ids: number[]): Promise<number> {
  if (!ids.length) return 0;
  const phoneIds = (await db.select({ id: phones.id }).from(phones).where(inArray(phones.ownerId, ids))).map((p) => p.id);
  await db.delete(campaignTargets).where(or(inArray(campaignTargets.ownerId, ids), phoneIds.length ? inArray(campaignTargets.phoneId, phoneIds) : undefined));
  await db.delete(followups).where(inArray(followups.ownerId, ids));
  await db.delete(messages).where(or(inArray(messages.ownerId, ids), phoneIds.length ? inArray(messages.phoneId, phoneIds) : undefined));
  await db.delete(conversations).where(or(inArray(conversations.ownerId, ids), phoneIds.length ? inArray(conversations.phoneId, phoneIds) : undefined));
  await db.delete(statusHistory).where(inArray(statusHistory.ownerId, ids));
  await db.delete(leadDecisions).where(inArray(leadDecisions.ownerId, ids));
  await db.delete(checkboxEvents).where(inArray(checkboxEvents.ownerId, ids));
  await db.delete(listMembers).where(inArray(listMembers.ownerId, ids));
  await db.delete(properties).where(inArray(properties.ownerId, ids));
  await db.delete(phones).where(inArray(phones.ownerId, ids));
  const gone = await db.delete(owners).where(inArray(owners.id, ids)).returning({ id: owners.id });
  return gone.length;
}

// Every sample contact, with its texts, follow-ups, history, and any opt-out a practice STOP produced.
export async function removeSamples(db: Db): Promise<number> {
  const ids = (await db.select({ id: owners.id }).from(owners).where(eq(owners.source, SAMPLE_SOURCE))).map((o) => o.id);
  if (!ids.length) return 0;
  const sampleNumbers = (await db.select({ phone: phones.phone }).from(phones).where(inArray(phones.ownerId, ids))).map((p) => p.phone);
  if (sampleNumbers.length) await db.delete(optOuts).where(and(inArray(optOuts.phone, sampleNumbers), notInArray(optOuts.source, IMPORTED_OPT_OUTS)));
  return deleteContacts(db, ids);
}

// ---- the sample set ----------------------------------------------------------------------------------------

interface Clock {
  ago: (minutes: number) => Date;
  slot: (daysBack: number, minutesAfterOpen: number) => Date;
}

// Event times. `slot(n, m)` is the n-th sending day before today (Sundays and holidays skipped), m minutes after
// opening time, so seeded texts sit inside sending hours and never count towards today's limits.
function makeClock(cfg: SettingsShape): Clock {
  const t0 = now();
  const z = zoneParts(cfg.timeZone, t0);
  const openH = Math.floor(cfg.quietHoursStart);
  const openM = Math.round((cfg.quietHoursStart - openH) * 60);
  const span = Math.max(1, Math.floor((cfg.quietHoursEnd - cfg.quietHoursStart) * 60) - 1);
  return {
    ago: (minutes) => new Date(t0.getTime() - minutes * 60000),
    slot: (daysBack, minutesAfterOpen) => {
      const offset = Math.min(Math.max(0, minutesAfterOpen), span);
      let found = 0;
      for (let i = 1; i <= 60; i++) {
        const probe = new Date(Date.UTC(z.year, z.month - 1, z.day - i, 12));
        const open = zonedTimeToUtc(cfg.timeZone, probe.getUTCFullYear(), probe.getUTCMonth() + 1, probe.getUTCDate(), openH, openM);
        const at = new Date(open.getTime() + offset * 60000);
        if (sendingAllowed(cfg, at).ok && ++found === daysBack) return at;
      }
      return new Date(t0.getTime() - daysBack * 86400000);
    },
  };
}

type Ev =
  | { t: "first"; at: Date }
  | { t: "them"; at: Date; text: string }
  | { t: "us"; at: Date; step?: string; text?: string }
  | { t: "nudge"; at: Date; text: string }
  | { t: "status"; to: string; by?: "platform" }
  | { t: "tick"; box: CheckboxId };

interface Sample {
  first: string;
  last: string;
  address: string;
  events: Ev[];
  // A follow-up still waiting for its click.
  due?: { kind: "conversation" | "no_response"; number: number; dueAt: Date };
}

// Twelve contacts, in the state each list of My Tasks expects. "first" = our first text, "them" = the owner wrote,
// "us" = our reply (the library's quick reply for the script step, when there is one), "nudge" = conversation
// follow-up 1, "status" and "tick" = what the VA did. Times only ever go forward.
function scenarios(c: Clock, cfg: SettingsShape): Sample[] {
  const opening = (day: number, first: string): Ev[] => [
    { t: "first", at: c.slot(day, 20) },
    { t: "them", at: c.slot(day, 95), text: "Yes it is." },
    { t: "us", at: c.slot(day, 101), step: "confirm" },
    { t: "them", at: c.slot(day, 108), text: `Yes, this is ${first}. Who is this?` },
    { t: "us", at: c.slot(day, 112), step: "introduce" },
  ];
  const nr = Math.min(10, Math.max(1, Math.round(cfg.noResponseFollowupDays) || 1));
  return [
    // 1 · Replies: four owners waiting for an answer. James has two answers already; Robert and Linda are for Exclude and Opted out.
    { first: "Maria", last: "Keller", address: "101 Sample St", events: [{ t: "first", at: c.slot(1, 40) }, { t: "them", at: c.ago(25), text: "Who is this? How did you get my number?" }] },
    {
      first: "James",
      last: "Porter",
      address: "102 Sample St",
      events: [
        ...opening(2, "James"),
        { t: "them", at: c.slot(2, 130), text: "Ok. I have thought about selling the place on Sample St." },
        { t: "us", at: c.slot(2, 134), step: "timeline" },
        { t: "them", at: c.slot(2, 150), text: "Maybe by spring, once my daughter moves out." },
        { t: "tick", box: "timeline" },
        { t: "status", to: "interested" },
        { t: "us", at: c.slot(2, 158), step: "condition" },
        { t: "them", at: c.slot(1, 60), text: "Roof is about five years old. The kitchen needs work." },
        { t: "tick", box: "condition" },
        { t: "us", at: c.slot(1, 70), step: "motivation" },
        { t: "them", at: c.ago(60), text: "Honestly the taxes keep going up and I am tired of being a landlord." },
      ],
    },
    { first: "Robert", last: "Hayes", address: "103 Sample St", events: [{ t: "first", at: c.slot(1, 50) }, { t: "them", at: c.ago(120), text: "Wrong number. There is no Robert here." }] },
    { first: "Linda", last: "Brooks", address: "104 Sample St", events: [{ t: "first", at: c.slot(1, 55) }, { t: "them", at: c.ago(180), text: "Please take me off your list and do not text me again." }] },
    // 2 · Follow-ups due: Daniel went quiet after our question (follow-up 1 due); Susan got follow-up 1 and stayed quiet (follow-up 2 due).
    {
      first: "Daniel",
      last: "Reyes",
      address: "105 Sample St",
      events: [
        ...opening(3, "Daniel"),
        { t: "them", at: c.slot(3, 125), text: "I might sell if the timing works." },
        { t: "us", at: c.slot(3, 130), step: "timeline" },
        { t: "them", at: c.slot(2, 45), text: "Probably this summer, after school lets out." },
        { t: "tick", box: "timeline" },
        { t: "status", to: "interested" },
        { t: "us", at: c.slot(2, 52), step: "condition" },
        { t: "status", to: "followup", by: "platform" },
      ],
      due: { kind: "conversation", number: 1, dueAt: c.ago(100) },
    },
    {
      first: "Susan",
      last: "Clark",
      address: "106 Sample St",
      events: [...opening(4, "Susan"), { t: "nudge", at: c.slot(3, 65), text: "Hi Susan, just checking that you saw my last message." }],
      due: { kind: "conversation", number: 2, dueAt: c.ago(90) },
    },
    // 3 · No Status: the conversation ended with our word and nobody has judged it (Not interested, Sold, Listed).
    { first: "Karen", last: "Mitchell", address: "107 Sample St", events: [...opening(2, "Karen"), { t: "them", at: c.slot(2, 140), text: "Not looking to sell right now, maybe next year." }, { t: "us", at: c.slot(2, 146), text: "Understood, Karen. Thank you for letting me know." }] },
    { first: "Thomas", last: "Reed", address: "108 Sample St", events: [...opening(2, "Thomas"), { t: "them", at: c.slot(2, 160), text: "We sold that house back in March." }, { t: "us", at: c.slot(2, 165), text: "Thank you for letting me know, Thomas. Have a good day." }] },
    { first: "Angela", last: "Foster", address: "109 Sample St", events: [...opening(2, "Angela"), { t: "them", at: c.slot(2, 175), text: "It is already listed with a realtor." }, { t: "us", at: c.slot(2, 180), text: "Thanks, Angela. Good luck with the sale." }] },
    // 4 · No-response follow-ups: a first text, no answer, the follow-up is due.
    { first: "Brian", last: "Walsh", address: "110 Sample St", events: [{ t: "first", at: c.slot(nr, 30) }], due: { kind: "no_response", number: 1, dueAt: c.ago(120) } },
    { first: "Nancy", last: "Cooper", address: "111 Sample St", events: [{ t: "first", at: c.slot(nr, 35) }], due: { kind: "no_response", number: 1, dueAt: c.ago(115) } },
    { first: "Kevin", last: "Price", address: "112 Sample St", events: [{ t: "first", at: c.slot(nr, 45) }], due: { kind: "no_response", number: 1, dueAt: c.ago(110) } },
  ];
}

interface Person {
  id: number;
  name: string;
  firstName: string | null;
}
type Template = typeof templates.$inferSelect;

// Writes one sample the way the platform itself would have left it: messages in order, status history,
// checkbox events, follow-ups, and the owner's workflow fields as of the last event.
async function seedOne(db: Db, cfg: SettingsShape, va: Person, s: Sample, phone: string, from: string, ourNumber: string | null, quick: Map<string, Template>): Promise<void> {
  const vaName = va.firstName || va.name;
  const vars = { first_name: s.first, va_name: vaName, agent_name: vaName };
  const optOut = cfg.optOutLines.find((l) => l.trim()) ?? "Reply STOP to opt out";
  const msgs: Omit<typeof messages.$inferInsert, "ownerId" | "phoneId">[] = [];
  const history: Omit<typeof statusHistory.$inferInsert, "ownerId">[] = [];
  const ticks: Omit<typeof checkboxEvents.$inferInsert, "ownerId">[] = [];
  const boxes: Partial<Record<CheckboxId, Date>> = {};
  const st = {
    status: "new",
    statusSetBy: null as string | null,
    statusSetAt: null as Date | null,
    firstTextAt: null as Date | null,
    lastIn: null as Date | null,
    lastOut: null as Date | null,
    lastMsg: null as Date | null,
    lastDir: null as "inbound" | "outbound" | null,
    prev: null as Date | null,
    nudgeId: null as string | null,
    nudgeAt: null as Date | null,
    beforeNudge: null as Date | null,
  };
  // Events keep their order even when their planned times would cross: at least a minute after the previous one.
  const stamp = (at: Date | null) => {
    const floor = st.prev ? st.prev.getTime() + 60000 : 0;
    const t = new Date(Math.max(at?.getTime() ?? 0, floor));
    st.prev = t;
    return t;
  };
  const move = (to: string, by: string, source: "platform" | "agent", reason: string | null, at: Date) => {
    history.push({ fromStatus: st.status, toStatus: to, byUser: by, source, reason, at });
    st.status = to;
    st.statusSetBy = by;
    st.statusSetAt = at;
  };
  const out = (at: Date, kind: string, text: string, tpl?: Template): string => {
    const telnyxId = "sim-seed-" + crypto.randomUUID();
    msgs.push({
      telnyxId,
      kind,
      direction: "outbound",
      fromNumber: from,
      toNumber: phone,
      text,
      status: "delivered",
      parts: countSegments(text).segments,
      lineType: "Wireless",
      templateId: tpl?.id ?? null,
      templateVersion: tpl?.version ?? null,
      sentBy: va.name,
      sentByUserId: va.id,
      sentAt: at,
      completedAt: at,
      createdAt: at,
    });
    st.lastOut = at;
    st.lastMsg = at;
    st.lastDir = "outbound";
    return telnyxId;
  };

  for (const ev of s.events) {
    if (ev.t === "first") {
      const at = stamp(ev.at);
      out(at, "first_text", `Hi ${s.first}, is this still the best number to reach you? ${optOut}`);
      st.firstTextAt ??= at;
      move("no_response", "platform", "platform", "first text sent", at);
    } else if (ev.t === "them") {
      const at = stamp(ev.at);
      msgs.push({
        telnyxId: "sim-seed-" + crypto.randomUUID(),
        kind: "inbound",
        direction: "inbound",
        fromNumber: phone,
        toNumber: from,
        text: ev.text,
        status: "received",
        parts: countSegments(ev.text).segments,
        lineType: "Wireless",
        sentAt: at,
        createdAt: at,
      });
      st.lastIn = at;
      st.lastMsg = at;
      st.lastDir = "inbound";
      if (["new", "no_response"].includes(st.status)) move("no_status", "platform", "platform", "owner replied", at);
    } else if (ev.t === "us") {
      const at = stamp(ev.at);
      const tpl = ev.step ? quick.get(ev.step) : undefined;
      const fromLibrary = tpl ? renderTemplate(tpl.body, vars) : null;
      if (fromLibrary && !fromLibrary.missing.length) out(at, "reply", fromLibrary.text, tpl);
      else out(at, "reply", renderTemplate(ev.text ?? FALLBACK[ev.step ?? ""] ?? "", vars).text);
    } else if (ev.t === "nudge") {
      st.beforeNudge = st.lastOut;
      const at = stamp(ev.at);
      st.nudgeId = out(at, "conversation_followup", ev.text);
      st.nudgeAt = at;
      move("followup", "platform", "platform", "follow-up 1 sent", at);
    } else if (ev.t === "status") {
      // The platform's own moves (the day's close) or the VA's choice.
      if (ev.by === "platform") move(ev.to, "platform", "platform", st.status === "no_status" ? "no status by end of day" : "went quiet", stamp(null));
      else move(ev.to, va.name, "agent", null, stamp(null));
    } else {
      const at = stamp(null);
      boxes[ev.box] = at;
      ticks.push({ box: ev.box, ticked: true, byUser: va.name, at });
    }
  }

  const [o] = await db
    .insert(owners)
    .values({
      fullName: `${s.first} ${s.last} (sample)`,
      firstName: s.first,
      lastName: s.last,
      mailingAddress: s.address,
      mailingCity: "Testville",
      mailingState: "PA",
      mailingZip: "00000",
      createdAt: st.firstTextAt ?? now(),
      status: st.status,
      statusSetBy: st.statusSetBy,
      statusSetAt: st.statusSetAt,
      assignedUserId: va.id,
      firstTextAt: st.firstTextAt,
      ourNumber,
      cbTimelineAt: boxes.timeline ?? null,
      cbConditionAt: boxes.condition ?? null,
      cbMotivationAt: boxes.motivation ?? null,
      cbPriceAt: boxes.price ?? null,
      unread: st.lastDir === "inbound",
      unanswered: st.lastDir === "inbound",
      unansweredSince: st.lastDir === "inbound" ? st.lastIn : null,
      lastInboundAt: st.lastIn,
      lastOutboundAt: st.lastOut,
      lastMessageAt: st.lastMsg,
      source: SAMPLE_SOURCE,
    })
    .returning({ id: owners.id });
  await db.insert(properties).values({ ownerId: o.id, address: s.address, city: "Testville", state: "PA", zip: "00000" });
  const [p] = await db.insert(phones).values({ ownerId: o.id, phone, status: "active", position: 1, lineType: "Wireless" }).returning({ id: phones.id });
  const inserted = msgs.length
    ? await db
        .insert(messages)
        .values(msgs.map((m) => ({ ...m, ownerId: o.id, phoneId: p.id })))
        .returning({ id: messages.id, telnyxId: messages.telnyxId })
    : [];
  if (history.length) await db.insert(statusHistory).values(history.map((h) => ({ ...h, ownerId: o.id })));
  if (ticks.length) await db.insert(checkboxEvents).values(ticks.map((t) => ({ ...t, ownerId: o.id })));
  if (st.nudgeId && st.nudgeAt) {
    const nudge = inserted.find((m) => m.telnyxId === st.nudgeId);
    await db.insert(followups).values({ ownerId: o.id, kind: "conversation", number: 1, dueAt: st.nudgeAt, sentAt: st.nudgeAt, messageId: nudge?.id ?? null, createdAt: st.beforeNudge ?? st.nudgeAt });
  }
  if (s.due) await db.insert(followups).values({ ownerId: o.id, kind: s.due.kind, number: s.due.number, dueAt: s.due.dueAt, createdAt: st.lastOut ?? s.due.dueAt });
}

// One set of twelve for every active VA login; with no VA login yet, one set for the admin who clicked.
// Sample numbers are handed out from 555-100-0001 up, skipping any already in the database.
export async function seedSamples(db: Db, cfg: SettingsShape, fallback: Pick<Actor, "id" | "name" | "firstName">): Promise<{ samples: number; people: number }> {
  const vas = await db
    .select({ id: users.id, name: users.name, firstName: users.firstName })
    .from(users)
    .where(and(eq(users.role, "agent"), eq(users.active, true)))
    .orderBy(asc(users.id));
  const people: Person[] = vas.length ? vas : [{ id: fallback.id, name: fallback.name, firstName: fallback.firstName }];
  const nums = await db.select({ phone: numbers.phone, enabled: numbers.enabled }).from(numbers).orderBy(asc(numbers.phone));
  // The thread's number must be one that is switched on (rule S9), or none, so the first real click picks one.
  const ourNumber = nums.find((n) => n.enabled)?.phone ?? null;
  const from = ourNumber ?? nums[0]?.phone ?? SIM_TEST_NUMBER.phone;
  const quick = new Map<string, Template>();
  for (const t of await db.select().from(templates).where(and(eq(templates.kind, "quick_reply"), eq(templates.active, true))).orderBy(asc(templates.id))) {
    if (t.scriptStep && !quick.has(t.scriptStep)) quick.set(t.scriptStep, t);
  }
  const taken = new Set((await db.select({ phone: phones.phone }).from(phones).where(like(phones.phone, SAMPLE_PREFIX + "%"))).map((p) => p.phone));
  let n = 0;
  const nextPhone = () => {
    do {
      if (++n > 9999) throw new Error("No sample numbers left");
    } while (taken.has(SAMPLE_PREFIX + String(n).padStart(4, "0")));
    return SAMPLE_PREFIX + String(n).padStart(4, "0");
  };
  const set = scenarios(makeClock(cfg), cfg);
  let samples = 0;
  for (const va of people) {
    for (const s of set) {
      await seedOne(db, cfg, va, s, nextPhone(), from, ourNumber, quick);
      samples++;
    }
  }
  return { samples, people: people.length };
}
