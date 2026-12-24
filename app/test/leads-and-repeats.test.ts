import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server/app";
import { campaignTargets, leadDecisions, numbers } from "../src/server/db/schema";
import { buildAnalytics, defaultRange } from "../src/server/services/analytics";
import { addListsToCampaign, createCampaign, releaseWaitingTargets, requeueRepeatCampaigns } from "../src/server/services/campaigns";
import { setClock } from "../src/server/services/clock";
import { getContact, setStatusByUser } from "../src/server/services/contacts";
import { dailyEmail } from "../src/server/services/emails";
import { applyCallForwarding, syncNumbers } from "../src/server/services/numbers";
import { decideLead, flushWaitingLeads, handOffLead, waitingLeadsCsv } from "../src/server/services/crm";
import { nextFirstText, sendCounters } from "../src/server/services/send";
import { excludeContact, setCheckbox } from "../src/server/services/status";
import { getTasks } from "../src/server/services/tasks";
import type { TelnyxClient } from "../src/server/telnyx/types";
import { clickFirstText, csvOf, et, firstTextTemplateIds, importList, inbound, makeWorld, OUR, owner, ownerByPhone, PASSWORD, settle, startCampaign, type World } from "./helpers";

const fakePost = () => {
  const state: { posted: any } = { posted: null };
  const fetcher = (async (url: any, init: any) => {
    state.posted = { url, body: JSON.parse(init.body) };
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  return { state, fetcher };
};

// Sending a lead to the CRM is the VA's act, with a reason; holding one needs a reason too.
describe("leads are sent by the VA, with a reason", () => {
  let w: World;
  let app: FastifyInstance;
  let admin = "";
  let lea = 0;
  let caller = 0;
  const cfg = () => w.ctx.settings.get();

  beforeAll(async () => {
    w = await makeWorld();
    app = await buildServer(w.ctx);
    admin = (await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "lee@test.local", password: PASSWORD } })).json().token;
    const listId = await importList(w, "L", csvOf([["Lea Downer", "5 B St", "555-300-0020"], ["Call Me", "6 B St", "555-300-0021"], ["Fake Lead", "7 B St", "555-010-0021"]]));
    await startCampaign(w, "C", [listId], [w.ana]);
    for (let i = 0; i < 3; i++) await clickFirstText(w, w.ana);
    await settle();
    lea = (await ownerByPhone(w, "+15553000020")).id;
    caller = (await ownerByPhone(w, "+15553000021")).id;
    await inbound(w, "+15553000020", "Maybe, depends on the price");
    await inbound(w, "+15553000021", "Call me please");
  });
  afterAll(async () => {
    await app.close();
    await w.close();
  });

  it("3 of 4 answers make a Lead that waits in Leads to send and goes nowhere by itself", async () => {
    const s = await cfg();
    await setCheckbox(w.db, s, lea, "timeline", true, "Ana");
    await setCheckbox(w.db, s, lea, "condition", true, "Ana");
    expect((await setCheckbox(w.db, s, lea, "price", true, "Ana")).becameLead).toBe(true);
    expect((await getTasks(w.ctx, w.ana)).leadsToSend.map((r) => r.id)).toEqual([lea]);
    const { state, fetcher } = fakePost();
    expect(await handOffLead(w.db, { ...s, crmEnabled: true, crmWebhookUrl: "https://hooks.test/x" }, lea, fetcher)).toBe("waiting");
    expect(state.posted).toBeNull();
  });

  it("holding needs a reason and takes the lead off the list; the decision is on the contact", async () => {
    const s = await cfg();
    await expect(decideLead(w.db, s, lea, { decision: "hold", reason: "other" }, "Ana", "agent")).rejects.toThrow("Say why");
    expect((await app.inject({ method: "POST", url: `/api/contacts/${lea}/lead`, headers: { authorization: `Bearer ${admin}` }, payload: { decision: "hold", reason: "other" } })).statusCode).toBe(400);
    await decideLead(w.db, s, lea, { decision: "hold", reason: "other", note: "wants to think until spring" }, "Ana", "agent");
    expect((await getTasks(w.ctx, w.ana)).leadsToSend).toEqual([]);
    expect((await owner(w, lea)).status).toBe("lead");
    expect((await getContact(w.db, s, w.ana, lea)).leadDecision).toMatchObject({ decision: "hold", reason: "other", note: "wants to think until spring", by: "Ana" });
  });

  it("sending without the CRM connected: the lead waits with its reason, counted in the email; a flush sends it once connected", async () => {
    const s = await cfg();
    const r = await decideLead(w.db, s, lea, { decision: "send", reason: "three_of_four" }, "Ana", "agent");
    expect(r).toEqual({ status: "lead", handOff: "waiting" });
    const csv = await waitingLeadsCsv(w.db);
    expect(csv).toContain("Lea Downer");
    expect(csv).toContain("Answered 3 of 4");
    expect((await dailyEmail(w.ctx)).text).toContain("waiting for the the CRM connection: 1");
    await w.ctx.settings.update({ crmEnabled: true, crmWebhookUrl: "https://hooks.test/catch" });
    const { state, fetcher } = fakePost();
    expect(await flushWaitingLeads(w.ctx, fetcher)).toEqual({ sent: 1, failed: 0 });
    expect((await owner(w, lea)).status).toBe("sent_to_crm");
    expect(state.posted.body.sentBy).toEqual({ by: "Ana", reason: "Answered 3 of 4", note: null });
    expect(state.posted.body.answers).toEqual({ timeline: true, condition: true, motivation: false, price: true });
  });

  it("a phone-call lead is sent from the conversation with its reason; a practice contact never", async () => {
    const s = await cfg();
    const { state, fetcher } = fakePost();
    const r = await decideLead(w.db, s, caller, { decision: "send", reason: "phone_call" }, "Ana", "agent", fetcher);
    expect(r).toEqual({ status: "sent_to_crm", handOff: "sent" });
    expect(state.posted.body.contact.fullName).toBe("Call Me");
    expect((await w.db.select().from(leadDecisions).where(eq(leadDecisions.ownerId, caller)))[0]).toMatchObject({ decision: "send", reason: "phone_call" });
    await expect(decideLead(w.db, s, caller, { decision: "send", reason: "phone_call" }, "Ana", "agent", fetcher)).rejects.toThrow("Already sent");
    const fake = await ownerByPhone(w, "+15550100021");
    await expect(decideLead(w.db, s, fake.id, { decision: "send", reason: "phone_call" }, "Ana", "agent", fetcher)).rejects.toThrow("Practice contacts are never sent");
    const a = await buildAnalytics(w.db, s, defaultRange(s.timeZone), { admin: true });
    expect(a.leadReasons).toEqual(expect.arrayContaining([{ decision: "send", reason: "Answered 3 of 4", count: 1 }, { decision: "send", reason: "Phone-call lead", count: 1 }, { decision: "hold", reason: "Other (say why)", count: 1 }]));
  });
});

// An evergreen campaign re-texts its own people when their gap has passed; new data can be added to it.
describe("evergreen campaigns and adding lists", () => {
  let w: World;
  let campaignId = 0;
  let quiet = 0;
  let no = 0;
  const cfg = () => w.ctx.settings.get();

  beforeAll(async () => {
    w = await makeWorld();
    const s = await cfg();
    const listId = await importList(w, "Ever", csvOf([["Quiet One", "1 E St", "555-300-0031"], ["Said No", "2 E St", "555-300-0032"]]));
    campaignId = (await createCampaign(w.db, { name: "Ever", listIds: [listId], templateIds: await firstTextTemplateIds(w, 6), agentIds: [w.ana.id], createdBy: "Lee", repeat: true }, s)).id;
    await clickFirstText(w, w.ana, campaignId);
    await clickFirstText(w, w.ana, campaignId);
    await settle();
    quiet = (await ownerByPhone(w, "+15553000031")).id;
    no = (await ownerByPhone(w, "+15553000032")).id;
    await inbound(w, "+15553000032", "No thanks");
    await setStatusByUser(w.db, w.ana, no, "not_interested");
  });
  afterAll(() => w.close());

  it("re-queues No Response after 60 days and Not interested after 180, in the same campaign", async () => {
    expect(await requeueRepeatCampaigns(w.db, await cfg())).toBe(0);
    setClock(et(8 + 62, 12)); // Monday, February 8, 2027
    expect(await requeueRepeatCampaigns(w.db, await cfg())).toBe(1);
    const [t] = await w.db.select().from(campaignTargets).where(eq(campaignTargets.ownerId, quiet));
    expect(t).toMatchObject({ campaignId, state: "pending", reason: "repeat" });
    const n = await nextFirstText(w.ctx, w.ana, campaignId);
    expect(n.next?.ownerId).toBe(quiet);
    await clickFirstText(w, w.ana, campaignId);
    expect((await owner(w, quiet)).status).toBe("no_response");
    expect(await requeueRepeatCampaigns(w.db, await cfg())).toBe(0);
    setClock(new Date(Date.UTC(2027, 5, 7, 16))); // Monday, June 7, 2027: Not interested is past 180 days, and Quiet One past 60 again
    expect(await requeueRepeatCampaigns(w.db, await cfg())).toBe(2);
    const pending = await w.db.select().from(campaignTargets).where(eq(campaignTargets.state, "pending"));
    expect(pending.map((t) => t.ownerId).sort()).toEqual([quiet, no].sort());
  });

  it("a running campaign takes another list; the same list twice is refused", async () => {
    const more = await importList(w, "More", csvOf([["New Person", "3 E St", "555-300-0033"]]));
    const row = await addListsToCampaign(w.db, campaignId, [more], await cfg());
    expect(row.lists).toEqual(["Ever", "More"]);
    expect(row.pending).toBe(3);
    await expect(addListsToCampaign(w.db, campaignId, [more], await cfg())).rejects.toThrow("Already in this campaign");
  });
});

// Only a real opt-out closes a contact for good; a hostile one may be texted again after the gap.
describe("exclusions return after the gap; opt-outs never", () => {
  let w: World;
  let listId = 0;
  const cfg = () => w.ctx.settings.get();

  beforeAll(async () => {
    w = await makeWorld();
    listId = await importList(w, "L", csvOf([["Hostile Harry", "1 H St", "555-300-0041"], ["Stop Sam", "2 H St", "555-300-0042"]]));
    await startCampaign(w, "First", [listId], [w.ana]);
    await clickFirstText(w, w.ana);
    await clickFirstText(w, w.ana);
    await settle();
    await inbound(w, "+15553000041", "Screw you");
    await inbound(w, "+15553000042", "STOP");
  });
  afterAll(() => w.close());

  it("Excluded: hostile ends the conversation but comes back after 180 days; STOP is forever", async () => {
    const harry = await ownerByPhone(w, "+15553000041");
    await excludeContact(w.db, harry.id, "hostile", "Ana", "agent");
    expect((await owner(w, harry.id)).status).toBe("excluded_hostile");
    expect((await getContact(w.db, await cfg(), w.ana, harry.id)).canText).toEqual({ ok: false, reason: "Excluded" });
    const again = await startCampaign(w, "Again", [listId], [w.ana]);
    const targets = await w.db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, again.id));
    expect(targets.find((t) => t.ownerId === harry.id)).toMatchObject({ state: "waiting", reason: "waiting until 2027-06-06" });
    expect(targets.find((t) => t.ownerId !== harry.id)).toMatchObject({ state: "suppressed", reason: "opted out" });
    setClock(new Date(Date.UTC(2027, 5, 7, 16)));
    expect(await releaseWaitingTargets(w.db, await cfg())).toBe(1);
    expect((await nextFirstText(w.ctx, w.ana, again.id)).next?.ownerId).toBe(harry.id);
  });
});

// Pacing counts the time actually taken, and each VA has their own window.
describe("pacing is a rolling window per VA", () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld();
    await w.ctx.settings.update({ burstSize: 3, cooldownMinutes: 10 });
    const rows = Array.from({ length: 8 }, (_x, i) => [`Owner ${i + 1}`, `${i + 1} P St`, `555-300-00${50 + i}`]);
    const listId = await importList(w, "P", csvOf(rows));
    await startCampaign(w, "C", [listId], [w.ana, w.ben]);
  });
  afterAll(() => w.close());

  it("Ana's three clicks start her break; Ben still sends; ten minutes later Ana is free again", async () => {
    for (let i = 0; i < 3; i++) await clickFirstText(w, w.ana);
    const s = await w.ctx.settings.get();
    expect((await sendCounters(w.db, s, w.ana)).burstRemaining).toBe(0);
    expect((await nextFirstText(w.ctx, w.ana, null)).blockers.some((b) => b.startsWith("Cool-down"))).toBe(true);
    expect((await sendCounters(w.db, s, w.ben)).burstRemaining).toBe(3);
    expect((await nextFirstText(w.ctx, w.ben, null)).blockers).toEqual([]);
    setClock(et(8, 12, 11));
    expect((await sendCounters(w.db, s, w.ana)).burstRemaining).toBe(3);
    expect((await nextFirstText(w.ctx, w.ana, null)).blockers).toEqual([]);
  });
});

// Calls to the texting numbers forward to the company's phone system, through Telnyx.
describe("call forwarding through Telnyx", () => {
  let w: World;
  let app: FastifyInstance;
  let admin = "";
  const calls: [string, string | null][] = [];
  const fake = {
    setCallForwarding: async (id: string, to: string | null) => {
      calls.push([id, to]);
    },
  };

  beforeAll(async () => {
    w = await makeWorld();
    app = await buildServer(w.ctx);
    admin = (await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "lee@test.local", password: PASSWORD } })).json().token;
    await w.db.insert(numbers).values([
      { id: "n2", phone: "+15555550130", status: "active", enabled: true, campaignTcrId: "CEXAMPL", campaignStatus: "ASSIGNED" },
      { id: "n3", phone: "+15555550131", status: "active", enabled: false, pausedReason: "paused by Lee", campaignTcrId: "CEXAMPL", campaignStatus: "ASSIGNED" },
    ]);
  });
  afterAll(async () => {
    await app.close();
    await w.close();
  });

  it("applies to every number that can send, and switches off with null", async () => {
    expect(await applyCallForwarding(w.db, fake as unknown as TelnyxClient, "+15555550100")).toEqual({ applied: 2, failed: [] });
    expect(calls.map(([id]) => id).sort()).toEqual(["n1", "n2"]);
    expect(await applyCallForwarding(w.db, fake as unknown as TelnyxClient, null, ["n2"])).toEqual({ applied: 1, failed: [] });
    expect(calls[calls.length - 1]).toEqual(["n2", null]);
    calls.length = 0;
  });

  it("saving the setting applies it, a bad number is refused, and an enabled number gets it too", async () => {
    const liveBefore = w.ctx.live;
    w.ctx.live = fake as any;
    try {
      const call = (method: string, url: string, payload: unknown) => app.inject({ method: method as any, url, headers: { authorization: `Bearer ${admin}` }, payload: payload as any });
      expect((await call("PUT", "/api/settings", { callForwardTo: "12345" })).json().error).toContain("Forward calls to");
      const r = await call("PUT", "/api/settings", { callForwardTo: "(555) 555-0100" });
      expect(r.statusCode).toBe(200);
      expect(r.json().callForwardTo).toBe("+15555550100");
      expect(calls).toEqual(expect.arrayContaining([["n1", "+15555550100"], ["n2", "+15555550100"]]));
      expect(calls.some(([id]) => id === "n3")).toBe(false);
      expect((await call("PATCH", "/api/numbers/n3", { enabled: true })).statusCode).toBe(200);
      expect(calls[calls.length - 1]).toEqual(["n3", "+15555550100"]);
      // A new eligible number found by a sync gets it as well.
      const remote = (await w.db.select().from(numbers)).map((n) => ({ id: n.id, phone: n.phone, status: "active", profileId: "00000000-0000-4000-8000-000000000000", profileName: "Platform test", campaignTcrId: "CEXAMPL", campaignStatus: "ASSIGNED", tags: [], health: null }));
      remote.push({ id: "n9", phone: "+15555550139", status: "active", profileId: "00000000-0000-4000-8000-000000000000", profileName: "Platform test", campaignTcrId: "CEXAMPL", campaignStatus: "ASSIGNED", tags: [], health: null });
      const sync = await syncNumbers(w.db, { ...fake, listNumbers: async () => remote } as unknown as TelnyxClient, await w.ctx.settings.get());
      expect(sync.inserted).toBe(1);
      expect(calls[calls.length - 1]).toEqual(["n9", "+15555550100"]);
      expect(OUR).toBe("+15555550100");
    } finally {
      w.ctx.live = liveBefore;
      await w.ctx.settings.update({ callForwardTo: "" });
    }
  });
});
