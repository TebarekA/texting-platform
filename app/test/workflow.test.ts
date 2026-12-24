import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, isNull, sql } from "drizzle-orm";
import { campaignTargets, followups, messages, phones, statusHistory } from "../src/server/db/schema";
import { createCampaign, releaseWaitingTargets } from "../src/server/services/campaigns";
import { setClock } from "../src/server/services/clock";
import { getContact, listInbox, setStatusByUser } from "../src/server/services/contacts";
import { closeDayIfDue, endOfDay } from "../src/server/services/followups";
import { decideLead, handOffLead, waitingLeadsCsv } from "../src/server/services/crm";
import { nextFirstText, nextNoResponseFollowup, sendText } from "../src/server/services/send";
import { changeStatus, excludeContact, markOptedOut, setCheckbox } from "../src/server/services/status";
import { getTasks } from "../src/server/services/tasks";
import { createTemplate } from "../src/server/services/templates";
import { clickFirstText, csvOf, et, firstTextTemplateIds, importList, inbound, makeWorld, owner, ownerByPhone, settle, startCampaign, type World } from "./helpers";

const cfg = (w: World) => w.ctx.settings.get();

describe("templates and rotation (§5.3, C8)", () => {
  let w: World;
  let listId: number;
  beforeAll(async () => {
    w = await makeWorld();
    const rows = Array.from({ length: 60 }, (_x, i) => [`Owner ${i + 1}`, `${i + 1} Main St`, `555-300-${String(i + 1).padStart(4, "0")}`]);
    listId = await importList(w, "Sixty", csvOf(rows));
  });
  afterAll(() => w.close());

  it("a campaign with 4 or 11 templates cannot start", async () => {
    const s = await cfg(w);
    const four = await firstTextTemplateIds(w, 4);
    await expect(createCampaign(w.db, { name: "Too few", listIds: [listId], templateIds: four, agentIds: [w.ana.id], createdBy: "Lee" }, s)).rejects.toThrow("Needs 5 to 10 active first-text templates, has 4");
    const extra: number[] = [];
    for (let i = 0; i < 5; i++) extra.push((await createTemplate(w.db, { name: `Extra ${i}`, kind: "first_text", body: `Hello {first_name}, extra wording ${"abcde"[i]}. {opt_out}` }, s, "Lee")).id);
    const eleven = [...(await firstTextTemplateIds(w, 6)), ...extra];
    expect(eleven).toHaveLength(11);
    await expect(createCampaign(w.db, { name: "Too many", listIds: [listId], templateIds: eleven, agentIds: [w.ana.id], createdBy: "Lee" }, s)).rejects.toThrow("has 11");
  });

  it("6 templates over 60 sends get 10 each, and the opt-out lines rotate evenly too", async () => {
    const c = await startCampaign(w, "Even", [listId], [w.ana], 6);
    expect(c.pending).toBe(60);
    for (let i = 0; i < 60; i++) await clickFirstText(w, w.ana, c.id);
    const perTemplate = await w.db
      .select({ t: messages.templateId, n: sql<number>`count(*)::int` })
      .from(messages)
      .where(eq(messages.kind, "first_text"))
      .groupBy(messages.templateId);
    expect(perTemplate).toHaveLength(6);
    expect(perTemplate.every((r) => r.n === 10)).toBe(true);
    const perLine = await w.db.select({ l: messages.optOutLine, n: sql<number>`count(*)::int` }).from(messages).where(eq(messages.kind, "first_text")).groupBy(messages.optOutLine);
    expect(perLine).toHaveLength(4);
    expect(perLine.every((r) => r.n === 15)).toBe(true);
    const texts = await w.db.select({ text: messages.text }).from(messages).where(eq(messages.kind, "first_text"));
    expect(texts.every((m) => /\b(STOP|QUIT|END)\b/.test(m.text) && !/\{/.test(m.text))).toBe(true);
    const done = await nextFirstText(w.ctx, w.ana, c.id);
    expect(done.next).toBeNull();
    expect(done.blockers).toContain("Campaign done");
  });
});

describe("no reply to the first text (§5.4)", () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld();
    const listId = await importList(w, "L", csvOf([["Quiet Owner", "1 A St", "555-300-0001", "555-300-0002"]]));
    await startCampaign(w, "C", [listId], [w.ana]);
  });
  afterAll(() => w.close());

  it("one follow-up on day 3, sent once, never offered again, and silence never moves to phone 2", async () => {
    const sent = await clickFirstText(w, w.ana);
    await settle();
    expect(sent.phone).toBe("+15553000001");
    expect((await owner(w, sent.ownerId)).status).toBe("no_response");
    expect((await owner(w, sent.ownerId)).assignedUserId).toBe(w.ana.id);

    setClock(et(10, 12)); // Thursday: not due yet
    expect((await nextNoResponseFollowup(w.ctx, w.ana)).next).toBeNull();
    expect((await getTasks(w.ctx, w.ana)).noResponseFollowups.count).toBe(0);

    setClock(et(11, 12, 5)); // Friday, three days later
    expect((await getTasks(w.ctx, w.ana)).noResponseFollowups.count).toBe(1);
    expect((await getTasks(w.ctx, w.ben)).noResponseFollowups.count).toBe(0);
    const fu = await nextNoResponseFollowup(w.ctx, w.ana);
    expect(fu.blockers).toEqual([]);
    expect(fu.next).toMatchObject({ kind: "no_response_followup", ownerId: sent.ownerId, phone: "+15553000001", from: "+15555550100" });
    expect(fu.next!.text).toMatch(/\b(STOP|QUIT|END)\b/);
    await sendText(w.ctx, w.ana, { ownerId: sent.ownerId, kind: "no_response_followup", text: fu.next!.text, templateId: fu.next!.template!.id, followupId: fu.next!.followupId });
    await settle();
    // The status stays No Response; the follow-up row records that it went out.
    expect((await owner(w, sent.ownerId)).status).toBe("no_response");

    setClock(et(18, 12)); // a week later: nothing more, ever
    expect((await nextNoResponseFollowup(w.ctx, w.ana)).next).toBeNull();
    const again = await nextFirstText(w.ctx, w.ana, null);
    expect(again.next).toBeNull();
    const t = await getTasks(w.ctx, w.ana);
    expect([t.replies.length, t.followupsDue.length, t.noResponseFollowups.count, t.newFirstTexts.count]).toEqual([0, 0, 0, 0]);
    const sentTo = await w.db.select({ to: messages.toNumber }).from(messages).where(eq(messages.direction, "outbound"));
    expect(new Set(sentTo.map((m) => m.to))).toEqual(new Set(["+15553000001"]));
  });

  it("a follow-up that would land on a Sunday waits for Monday morning", async () => {
    const w2 = await makeWorld();
    const listId = await importList(w2, "L", csvOf([["Thursday Owner", "1 A St", "555-300-0005"]]));
    await startCampaign(w2, "C", [listId], [w2.ana]);
    setClock(et(10, 12)); // Thursday
    const sent = await clickFirstText(w2, w2.ana);
    const [f] = await w2.db.select().from(followups).where(eq(followups.ownerId, sent.ownerId));
    expect(f.dueAt.toISOString()).toBe(et(14, 9).toISOString());
    await w2.close();
  });
});

describe("they replied, then went quiet (§5.5, §5.6)", () => {
  let w: World;
  let id: number;
  beforeAll(async () => {
    w = await makeWorld();
    const listId = await importList(w, "L", csvOf([["Talk Ative", "1 A St", "555-300-0010"], ["Next Person", "2 A St", "555-300-0011"]]));
    await startCampaign(w, "C", [listId], [w.ana, w.ben]);
  });
  afterAll(() => w.close());

  it("a reply becomes No Status, in the owning VA's Replies only", async () => {
    id = (await clickFirstText(w, w.ana)).ownerId;
    await settle();
    setClock(et(8, 12, 30));
    await inbound(w, "+15553000010", "Yes, who is this?");
    const o = await owner(w, id);
    expect(o.status).toBe("no_status");
    expect([o.unread, o.unanswered]).toEqual([true, true]);
    expect((await getTasks(w.ctx, w.ana)).replies.map((r) => r.id)).toEqual([id]);
    expect((await getTasks(w.ctx, w.ben)).replies).toEqual([]);
    expect((await listInbox(w.db, w.ben, {})).map((r) => r.id)).not.toContain(id);
    expect((await listInbox(w.db, w.admin, {})).map((r) => r.id)).toContain(id);
    await expect(getContact(w.db, await cfg(w), w.ben, id)).rejects.toThrow("another VA");
    await expect(sendText(w.ctx, w.ben, { ownerId: id, kind: "reply", text: "Hi there" })).rejects.toThrow("another VA");
    // The pending no-response follow-up is gone the moment they reply.
    const fus = await w.db.select().from(followups).where(eq(followups.ownerId, id));
    expect(fus.every((f) => f.cancelledAt)).toBe(true);
  });

  it("new first texts stay available while replies are waiting", async () => {
    const t = await getTasks(w.ctx, w.ana);
    expect(t.replies.length).toBe(1);
    expect(t.newFirstTexts.count).toBe(1);
    const n = await nextFirstText(w.ctx, w.ana, null);
    expect(n.blockers).toEqual([]);
    expect(n.next?.name).toBe("Next Person");
  });

  it("opening it clears unread; unanswered stays until the VA replies", async () => {
    const d = await getContact(w.db, await cfg(w), w.ana, id);
    expect(d.nextStep).toBe("confirm");
    expect(d.canText.ok).toBe(true);
    let o = await owner(w, id);
    expect([o.unread, o.unanswered]).toEqual([false, true]);
    await sendText(w.ctx, w.ana, { ownerId: id, kind: "reply", text: "Thanks for getting back to me. My name is Ana." });
    await settle();
    o = await owner(w, id);
    expect(o.unanswered).toBe(false);
    expect((await getTasks(w.ctx, w.ana)).replies).toEqual([]);
    const [last] = await w.db.select().from(messages).where(eq(messages.ownerId, id)).orderBy(sql`id desc`).limit(1);
    expect(last).toMatchObject({ kind: "reply", fromNumber: "+15555550100", toNumber: "+15553000010", status: "delivered", sentBy: "Ana" });
  });

  it("an answered conversation with no judgement shows under No Status", async () => {
    const t = await getTasks(w.ctx, w.ana);
    expect(t.missingStatuses.map((m) => m.id)).toEqual([id]);
  });

  it("the day's close moves an unjudged conversation to Follow-Up, nudge 1 due the next morning", async () => {
    expect((await getTasks(w.ctx, w.ana)).followupsDue).toEqual([]);
    setClock(et(8, 19, 5)); // Tuesday, 7:05pm: sending hours are over
    expect(await endOfDay(w.ctx)).toEqual({ followup: 1, nudges: 1, quiet: 0 });
    expect((await owner(w, id)).status).toBe("followup");
    expect((await getTasks(w.ctx, w.ana)).followupsDue).toEqual([]); // due at 9am, not before
    setClock(et(9, 9, 5)); // Wednesday morning
    const due = (await getTasks(w.ctx, w.ana)).followupsDue;
    expect(due.map((d) => [d.id, d.followupNumber])).toEqual([[id, 1]]);
    await sendText(w.ctx, w.ana, { ownerId: id, kind: "conversation_followup", text: "Just checking in, any thoughts?", followupId: due[0].followupId });
    await settle();
    expect((await owner(w, id)).status).toBe("followup");
    expect((await getTasks(w.ctx, w.ana)).followupsDue).toEqual([]);
  });

  it("nudge 2 the next sending day, then went quiet a day after it", async () => {
    setClock(et(9, 18)); // still Wednesday: not yet
    expect((await getTasks(w.ctx, w.ana)).followupsDue).toEqual([]);
    setClock(et(10, 9, 5)); // Thursday morning
    const due = (await getTasks(w.ctx, w.ana)).followupsDue;
    expect(due.map((d) => d.followupNumber)).toEqual([2]);
    await sendText(w.ctx, w.ana, { ownerId: id, kind: "conversation_followup", text: "Last check from me. Still open to talking?", followupId: due[0].followupId });
    await settle();
    expect((await owner(w, id)).status).toBe("followup");
    setClock(et(10, 19, 5)); // Thursday's close: nudge 2 went out today, so not yet
    expect((await endOfDay(w.ctx)).quiet).toBe(0);
    expect((await owner(w, id)).status).toBe("followup");
    setClock(et(11, 19, 5)); // Friday's close: a day of silence after nudge 2
    expect((await endOfDay(w.ctx)).quiet).toBe(1);
    expect((await owner(w, id)).status).toBe("no_response_quiet");
    const t = await getTasks(w.ctx, w.ana);
    expect([t.replies.length, t.followupsDue.length, t.missingStatuses.length]).toEqual([0, 0, 0]);
    const all = await w.db.select().from(followups).where(and(eq(followups.ownerId, id), eq(followups.kind, "conversation")));
    expect(all.filter((f) => f.sentAt).length).toBe(2);
    expect(all.filter((f) => !f.sentAt && !f.cancelledAt).length).toBe(0);
  });

  it("when the owner writes again they are back in Replies, as No Status", async () => {
    setClock(et(14, 10)); // Monday
    await inbound(w, "+15553000010", "Sorry, was away. Still here.");
    expect((await owner(w, id)).status).toBe("no_status");
    expect((await getTasks(w.ctx, w.ana)).replies.map((r) => r.id)).toEqual([id]);
  });

  it("Interested takes the same road when silent, and comes back as Interested on a reply", async () => {
    await setStatusByUser(w.db, w.ana, id, "interested");
    await sendText(w.ctx, w.ana, { ownerId: id, kind: "reply", text: "Good to hear from you." });
    setClock(et(14, 19, 5)); // Monday's close: they wrote today, so Interested waits
    expect((await endOfDay(w.ctx)).followup).toBe(0);
    expect((await owner(w, id)).status).toBe("interested");
    setClock(et(15, 19, 5)); // Tuesday's close: a day of silence
    expect((await endOfDay(w.ctx)).followup).toBe(1);
    expect((await owner(w, id)).status).toBe("followup");
    setClock(et(16, 9, 5));
    const due = (await getTasks(w.ctx, w.ana)).followupsDue;
    expect(due.map((d) => d.followupNumber)).toEqual([1]);
    await sendText(w.ctx, w.ana, { ownerId: id, kind: "conversation_followup", text: "Any update on your side?", followupId: due[0].followupId });
    await inbound(w, "+15553000010", "Yes still thinking");
    expect((await owner(w, id)).status).toBe("interested");
  });

  it("the VA can put a contact in Follow-Up by hand; the close runs once a day", async () => {
    await sendText(w.ctx, w.ana, { ownerId: id, kind: "reply", text: "Take your time." });
    await setStatusByUser(w.db, w.ana, id, "followup", undefined, await cfg(w));
    expect((await owner(w, id)).status).toBe("followup");
    const pending = await w.db.select().from(followups).where(and(eq(followups.ownerId, id), eq(followups.kind, "conversation"), isNull(followups.sentAt), isNull(followups.cancelledAt)));
    expect(pending.map((f) => [f.number, f.dueAt.toISOString()])).toEqual([[1, et(17, 9).toISOString()]]);
    setClock(et(16, 19, 5));
    expect(await closeDayIfDue(w.ctx)).toBe(true);
    expect(await closeDayIfDue(w.ctx)).toBe(false);
  });

  it("snooze hides a contact from My Tasks until the chosen day", async () => {
    const { snooze } = await import("../src/server/services/contacts");
    await inbound(w, "+15553000010", "One more question for you.");
    expect((await getTasks(w.ctx, w.ana)).replies.map((r) => r.id)).toEqual([id]);
    await snooze(w.db, w.ana, id, et(22, 9).toISOString());
    expect((await getTasks(w.ctx, w.ana)).replies).toEqual([]);
    setClock(et(22, 10));
    expect((await getTasks(w.ctx, w.ana)).replies.map((r) => r.id)).toEqual([id]);
  });
});

describe("checkboxes, Lead and the the CRM hand-off (§5.5)", () => {
  let w: World;
  let id: number;
  beforeAll(async () => {
    w = await makeWorld();
    const listId = await importList(w, "L", csvOf([["Lea Downer", "5 B St", "555-300-0020"]]));
    await startCampaign(w, "C", [listId], [w.ana]);
    id = (await clickFirstText(w, w.ana)).ownerId;
    await inbound(w, "+15553000020", "Maybe, depends on the price");
  });
  afterAll(() => w.close());

  it("3 of 4 answers make a Lead by itself; with the hand-off off it waits and exports", async () => {
    const s = await cfg(w);
    expect((await setCheckbox(w.db, s, id, "timeline", true, "Ana")).becameLead).toBe(false);
    expect((await setCheckbox(w.db, s, id, "condition", true, "Ana")).becameLead).toBe(false);
    expect((await owner(w, id)).status).toBe("no_status");
    const third = await setCheckbox(w.db, s, id, "price", true, "Ana");
    expect(third).toEqual({ count: 3, becameLead: true });
    expect((await owner(w, id)).status).toBe("lead");
    expect(await handOffLead(w.db, s, id)).toBe("waiting");
    expect((await owner(w, id)).status).toBe("lead");
    // The CSV holds the leads the VA sent while the CRM was not connected; this one is not sent yet.
    expect(await waitingLeadsCsv(w.db)).not.toContain("Lea Downer");
    const hist = await w.db.select().from(statusHistory).where(eq(statusHistory.ownerId, id));
    expect(hist.map((h) => [h.toStatus, h.source])).toEqual([
      ["no_response", "platform"],
      ["no_status", "platform"],
      ["lead", "platform"],
    ]);
  });

  it("with the CRM connected, the lead goes out once the VA sends it, with contact, answers and conversation", async () => {
    await w.ctx.settings.update({ crmEnabled: true, crmWebhookUrl: "https://hooks.test/catch" });
    let posted: any = null;
    const fake = (async (url: any, init: any) => {
      posted = { url, body: JSON.parse(init.body) };
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    // Nothing leaves by itself; the VA sends it, with a reason.
    expect(await handOffLead(w.db, await cfg(w), id, fake)).toBe("waiting");
    expect(posted).toBeNull();
    expect(await decideLead(w.db, await cfg(w), id, { decision: "send", reason: "three_of_four" }, "Ana", "agent", fake)).toEqual({ status: "sent_to_crm", handOff: "sent" });
    expect((await owner(w, id)).status).toBe("sent_to_crm");
    expect(posted.url).toBe("https://hooks.test/catch");
    expect(posted.body.contact.fullName).toBe("Lea Downer");
    expect(posted.body.answers).toEqual({ timeline: true, condition: true, motivation: false, price: true });
    expect(posted.body.conversation.length).toBe(2);
    expect((await getTasks(w.ctx, w.ana)).replies).toEqual([]);
    // A new reply from a handed-off lead still lands in Replies.
    await inbound(w, "+15553000020", "When will someone call?");
    expect((await owner(w, id)).status).toBe("sent_to_crm");
    expect((await getTasks(w.ctx, w.ana)).replies.map((r) => r.id)).toEqual([id]);
  });
});

describe("failed delivery and wrong numbers move to the next phone (§5.2)", () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld();
    // The simulator fails every 555 number, like a dead line would.
    const listId = await importList(
      w,
      "L",
      csvOf([
        ["All Dead", "1 C St", "555-555-0101", "555-555-0102"],
        ["One Dead", "2 C St", "555-555-0103", "555-300-0031"],
        ["Wrong First", "3 C St", "555-300-0032", "555-300-0033"],
      ]),
    );
    await startCampaign(w, "C", [listId], [w.ana]);
  });
  afterAll(() => w.close());

  it("every phone fails: Failed Text", async () => {
    const a = await clickFirstText(w, w.ana);
    expect(a.phone).toBe("+15555550101");
    await settle();
    expect((await owner(w, a.ownerId)).status).toBe("new");
    const again = await nextFirstText(w.ctx, w.ana, null);
    // The retry is at the back of nothing: same contact, phone 2, offered again in its turn.
    const all = [];
    for (let i = 0; i < 3; i++) {
      const n = await nextFirstText(w.ctx, w.ana, null);
      if (!n.next) break;
      all.push(n.next);
      if (n.next.ownerId === a.ownerId) break;
      break;
    }
    expect(again.next).not.toBeNull();
    const [t] = await w.db.select().from(campaignTargets).where(eq(campaignTargets.ownerId, a.ownerId));
    expect(t.state).toBe("pending");
    const b = await sendText(w.ctx, w.ana, {
      ownerId: a.ownerId,
      kind: "first_text",
      text: a.text,
      templateId: a.template!.id,
      campaignId: a.campaignId,
    });
    expect(b.status).toBe("queued");
    await settle();
    expect((await owner(w, a.ownerId)).status).toBe("failed_text");
    const ph = await w.db.select().from(phones).where(eq(phones.ownerId, a.ownerId));
    expect(ph.map((p) => p.status)).toEqual(["failed", "failed"]);
  });

  it("phone 1 fails, phone 2 is queued and works", async () => {
    const o = await ownerByPhone(w, "+15555550103");
    const n1 = await nextFirstText(w.ctx, w.ana, null);
    expect(n1.next).toMatchObject({ ownerId: o.id, phone: "+15555550103" });
    await sendText(w.ctx, w.ana, { ownerId: o.id, kind: "first_text", text: n1.next!.text, templateId: n1.next!.template!.id, campaignId: n1.next!.campaignId });
    await settle();
    expect((await owner(w, o.id)).status).toBe("new");
    const n2 = await nextFirstText(w.ctx, w.ana, null);
    expect(n2.next).toMatchObject({ ownerId: o.id, phone: "+15553000031" });
    await sendText(w.ctx, w.ana, { ownerId: o.id, kind: "first_text", text: n2.next!.text, templateId: n2.next!.template!.id, campaignId: n2.next!.campaignId });
    await settle();
    expect((await owner(w, o.id)).status).toBe("no_response");
  });

  it("wrong number: Excluded: wrong number, and phone 2 is queued", async () => {
    const o = await ownerByPhone(w, "+15553000032");
    const n1 = await nextFirstText(w.ctx, w.ana, null);
    expect(n1.next).toMatchObject({ ownerId: o.id, phone: "+15553000032" });
    await sendText(w.ctx, w.ana, { ownerId: o.id, kind: "first_text", text: n1.next!.text, templateId: n1.next!.template!.id, campaignId: n1.next!.campaignId });
    await inbound(w, "+15553000032", "You have the wrong person");
    const r = await excludeContact(w.db, o.id, "wrong_number", "Ana", "agent");
    expect(r.nextPhone).toBe("+15553000033");
    expect((await owner(w, o.id)).status).toBe("excluded_wrong_number");
    expect((await getTasks(w.ctx, w.ana)).replies).toEqual([]);
    const n2 = await nextFirstText(w.ctx, w.ana, null);
    expect(n2.next).toMatchObject({ ownerId: o.id, phone: "+15553000033" });
    await sendText(w.ctx, w.ana, { ownerId: o.id, kind: "first_text", text: n2.next!.text, templateId: n2.next!.template!.id, campaignId: n2.next!.campaignId });
    expect((await owner(w, o.id)).status).toBe("no_response");
    const ph = await w.db.select().from(phones).where(eq(phones.ownerId, o.id));
    expect(ph.map((p) => [p.phone, p.status])).toEqual([
      ["+15553000032", "wrong_number"],
      ["+15553000033", "active"],
    ]);
  });
});

describe("opt-outs (S4, S5, §5.7)", () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld();
    const listId = await importList(
      w,
      "L",
      csvOf([
        ["Revoke Person", "1 D St", "555-300-0041"],
        ["Optout Person", "2 D St", "555-300-0042", "555-300-0052"],
        ["Stop Person", "3 D St", "555-300-0043"],
        ["Words Person", "4 D St", "555-300-0044"],
      ]),
    );
    await startCampaign(w, "C", [listId], [w.ana]);
    for (let i = 0; i < 4; i++) await clickFirstText(w, w.ana);
    await settle();
  });
  afterAll(() => w.close());

  it("REVOKE, OPT OUT and STOP each opt the contact out, out of My Tasks, untextable from any number", async () => {
    for (const [phone, word] of [
      ["+15553000041", "Revoke"],
      ["+15553000042", "opt out"],
      ["+15553000043", "STOP"],
    ]) {
      await inbound(w, phone, word);
      const o = await ownerByPhone(w, phone);
      expect(o.status).toBe("opted_out");
      expect(o.unanswered).toBe(false);
      await expect(sendText(w.ctx, w.ana, { ownerId: o.id, kind: "reply", text: "Sorry to bother you" })).rejects.toThrow("Opted out");
      await expect(sendText(w.ctx, w.admin, { ownerId: o.id, kind: "reply", text: "Sorry to bother you" })).rejects.toThrow("Opted out");
    }
    const t = await getTasks(w.ctx, w.ana);
    expect([t.replies.length, t.followupsDue.length, t.noResponseFollowups.count]).toEqual([0, 0, 0]);
    setClock(et(11, 12, 30));
    expect((await getTasks(w.ctx, w.ana)).noResponseFollowups.count).toBe(1); // only the one who did not opt out
    // Company-wide: the second phone of an opted-out contact is blocked as well.
    const two = await w.db.select().from(phones).where(eq(phones.phone, "+15553000052"));
    expect(two[0].status).toBe("opted_out");
    expect((await listInbox(w.db, w.ana, { filter: "opted_out" })).length).toBe(3);
    expect((await listInbox(w.db, w.ana, {})).every((r) => r.status !== "opted_out")).toBe(true);
  });

  it("an opt-out in the owner's own words is marked by the VA, with the same effect", async () => {
    await inbound(w, "+15553000044", "please leave me alone");
    const o = await ownerByPhone(w, "+15553000044");
    expect(o.status).toBe("no_status");
    await markOptedOut(w.db, o.id, "Ana", "agent", "asked to be left alone");
    expect((await owner(w, o.id)).status).toBe("opted_out");
    expect((await getTasks(w.ctx, w.ana)).replies).toEqual([]);
  });

  it("a VA cannot reverse Opted Out; an admin can, with a reason that is kept", async () => {
    const o = await ownerByPhone(w, "+15553000043");
    await expect(setStatusByUser(w.db, w.ana, o.id, "interested")).rejects.toThrow("Only an admin can reverse Opted Out");
    await expect(changeStatus(w.db, o.id, "no_status", { by: "Lee", source: "admin" })).rejects.toThrow("Give a reason");
    // START from the owner is recorded but does not reverse it by itself.
    await inbound(w, "+15553000043", "START");
    expect((await owner(w, o.id)).status).toBe("opted_out");
    const d = await getContact(w.db, await cfg(w), w.admin, o.id);
    expect(d.optedOutNote).toContain("Owner replied START");
    await changeStatus(w.db, o.id, "no_status", { by: "Lee", source: "admin", reason: "owner texted START and confirmed by phone" });
    const after = await owner(w, o.id);
    expect(after.status).toBe("no_status");
    const [p] = await w.db.select().from(phones).where(eq(phones.phone, "+15553000043"));
    expect(p.status).toBe("active");
    const [h] = await w.db.select().from(statusHistory).where(eq(statusHistory.ownerId, o.id)).orderBy(sql`id desc`).limit(1);
    expect(h).toMatchObject({ fromStatus: "opted_out", toStatus: "no_status", byUser: "Lee", source: "admin", reason: "owner texted START and confirmed by phone" });
  });
});

describe("no text of any kind outside the allowed hours (S1)", () => {
  let w: World;
  let replied: number;
  let waitingFollowup: number;
  beforeAll(async () => {
    w = await makeWorld();
    const listId = await importList(w, "L", csvOf([["Re Plied", "1 E St", "555-300-0061"], ["No Reply", "2 E St", "555-300-0062"], ["Not Yet", "3 E St", "555-300-0063"]]));
    await startCampaign(w, "C", [listId], [w.ana]);
    replied = (await clickFirstText(w, w.ana)).ownerId;
    waitingFollowup = (await clickFirstText(w, w.ana)).ownerId;
    await inbound(w, "+15553000061", "Hello?");
    await sendText(w.ctx, w.ana, { ownerId: replied, kind: "reply", text: "Hi, thanks for replying." });
    await inbound(w, "+15553000061", "ok");
  });
  afterAll(() => w.close());

  const cases: [string, Date, string][] = [
    ["7:00pm", et(14, 19), "Texts go out 9:00 AM to 7:00 PM Eastern"],
    ["a Sunday", et(13, 12), "No texts on Sundays"],
    ["a legal holiday", et(25, 12), "No texts on Christmas"],
  ];

  for (const [label, at, reason] of cases) {
    it(`blocks first texts, follow-ups and replies at ${label}`, async () => {
      setClock(at);
      const first = await nextFirstText(w.ctx, w.ana, null);
      expect(first.blockers).toContain(reason);
      await expect(sendText(w.ctx, w.ana, { ownerId: first.next!.ownerId, kind: "first_text", text: first.next!.text, templateId: first.next!.template!.id, campaignId: first.next!.campaignId })).rejects.toThrow(reason);
      const fu = await nextNoResponseFollowup(w.ctx, w.ana);
      expect(fu.blockers).toContain(reason);
      await expect(sendText(w.ctx, w.ana, { ownerId: waitingFollowup, kind: "no_response_followup", text: fu.next!.text, templateId: fu.next!.template!.id, followupId: fu.next!.followupId })).rejects.toThrow(reason);
      await expect(sendText(w.ctx, w.ana, { ownerId: replied, kind: "reply", text: "Good evening" })).rejects.toThrow(reason);
      const t = await getTasks(w.ctx, w.ana);
      expect(t.sending).toMatchObject({ ok: false, reason });
      expect(t.replies.length).toBe(1); // the reply waits for the next shift; nothing automatic is sent
    });
  }

  it("the same clicks work on Monday morning", async () => {
    setClock(et(14, 9, 1));
    expect((await getTasks(w.ctx, w.ana)).sending.ok).toBe(true);
    const r = await sendText(w.ctx, w.ana, { ownerId: replied, kind: "reply", text: "Good morning, following up on your note." });
    expect(r.status).toBe("queued");
    const outside = await w.db.select({ n: sql<number>`count(*)::int` }).from(messages).where(and(eq(messages.direction, "outbound"), sql`${messages.clickedAt} in (${et(14, 19)}, ${et(13, 12)}, ${et(25, 12)})`));
    expect(outside[0].n).toBe(0);
  });
});

describe("repeat campaigns", () => {
  let w: World;
  let listId: number;
  let quietId: number;
  let noId: number;
  let interestedId: number;
  let againId: number;
  beforeAll(async () => {
    w = await makeWorld();
    listId = await importList(w, "L", csvOf([["Never Replied", "1 R St", "555-300-0071"], ["Said No", "2 R St", "555-300-0072"], ["Keen Owner", "3 R St", "555-300-0073"]]));
    await startCampaign(w, "First", [listId], [w.ana]);
    for (let i = 0; i < 3; i++) await clickFirstText(w, w.ana);
    await settle();
    quietId = (await ownerByPhone(w, "+15553000071")).id;
    noId = (await ownerByPhone(w, "+15553000072")).id;
    interestedId = (await ownerByPhone(w, "+15553000073")).id;
    await inbound(w, "+15553000072", "No thanks");
    await setStatusByUser(w.db, w.ana, noId, "not_interested");
    await inbound(w, "+15553000073", "Maybe");
    await setStatusByUser(w.db, w.ana, interestedId, "interested");
  });
  afterAll(() => w.close());

  it("a second campaign on the same list waits for the gaps and never takes Interested", async () => {
    const c = await startCampaign(w, "Again", [listId], [w.ana]);
    againId = c.id;
    expect([c.pending, c.waiting, c.suppressed]).toEqual([0, 2, 1]);
    const targets = await w.db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, c.id));
    const by = (id: number) => targets.find((t) => t.ownerId === id)!;
    expect(by(quietId)).toMatchObject({ state: "waiting", reason: "waiting until 2027-02-06" }); // 60 days
    expect(by(noId)).toMatchObject({ state: "waiting", reason: "waiting until 2027-06-06" }); // 180 days
    expect(by(interestedId)).toMatchObject({ state: "suppressed", reason: "interested" });
    expect((await getTasks(w.ctx, w.ana)).newFirstTexts.count).toBe(0);
    expect(await releaseWaitingTargets(w.db, await cfg(w))).toBe(0);
  });

  it("after the gap the job releases them, and a new first text restarts the cycle in the new campaign", async () => {
    setClock(et(8 + 62, 12)); // Monday, February 8, 2027
    expect(await releaseWaitingTargets(w.db, await cfg(w))).toBe(1);
    expect((await getTasks(w.ctx, w.ana)).newFirstTexts.count).toBe(1);
    const sent = await clickFirstText(w, w.ana);
    expect(sent.ownerId).toBe(quietId);
    const o = await owner(w, quietId);
    expect([o.status, o.firstCampaignId]).toEqual(["no_response", againId]);
    const [m] = await w.db.select().from(messages).where(and(eq(messages.ownerId, quietId), eq(messages.kind, "first_text"))).orderBy(sql`id desc`).limit(1);
    expect(m.campaignId).toBe(againId);

    setClock(new Date(Date.UTC(2027, 5, 7, 16))); // Monday, June 7, 2027, noon Eastern
    expect(await releaseWaitingTargets(w.db, await cfg(w))).toBe(1);
    const n = await nextFirstText(w.ctx, w.ana, null);
    expect(n.next?.ownerId).toBe(noId);
    await sendText(w.ctx, w.ana, { ownerId: noId, kind: "first_text", text: n.next!.text, templateId: n.next!.template!.id, campaignId: n.next!.campaignId });
    expect((await owner(w, noId)).status).toBe("no_response");
    const [h] = await w.db.select().from(statusHistory).where(eq(statusHistory.ownerId, noId)).orderBy(sql`id desc`).limit(1);
    expect(h).toMatchObject({ fromStatus: "not_interested", toStatus: "no_response", reason: "first text sent again (repeat campaign)" });
  });
});
