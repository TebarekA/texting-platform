import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server/app";
import { messages, numbers, phones, telnyxDaily } from "../src/server/db/schema";
import { buildAnalytics } from "../src/server/services/analytics";
import { setClock } from "../src/server/services/clock";
import { checkDay, type RecordsReader } from "../src/server/services/reconcile";
import { nextFirstText, sendText } from "../src/server/services/send";
import { getTasks } from "../src/server/services/tasks";
import { TelnyxError } from "../src/server/telnyx/live";
import type { SendRequest, TelnyxClient, TelnyxMessageRecord } from "../src/server/telnyx/types";
import { clickFirstText, csvOf, et, importList, inbound, makeWorld, OUR, owner, ownerByPhone, PASSWORD, settle, startCampaign, type World } from "./helpers";

const PROFILE = "00000000-0000-4000-8000-000000000000";

// A Telnyx client that behaves like the simulator until told otherwise, and counts every send it is asked for.
async function switchable(w: World) {
  const real = await w.ctx.telnyx();
  const state = { calls: 0, fail: null as null | (() => Error) };
  const client = Object.create(real) as TelnyxClient;
  client.sendMessage = async (req: SendRequest) => {
    state.calls++;
    if (state.fail) throw state.fail();
    return real.sendMessage(req);
  };
  w.ctx.telnyx = async () => client;
  return state;
}

const record = (over: Partial<TelnyxMessageRecord> & { id: string }): TelnyxMessageRecord => ({
  direction: "outbound",
  status: "delivered",
  from: OUR,
  to: "+15559990000",
  carrier: "T-Mobile USA",
  network: "T-Mobile",
  errors: [],
  cost: 0.004,
  fee: 0.003,
  parts: 1,
  createdAt: et(8, 12).toISOString(),
  sentAt: null,
  completedAt: null,
  profileId: PROFILE,
  ours: true,
  autoresponse: null,
  ...over,
});

const lastMessage = async (w: World, ownerId: number) => (await w.db.select().from(messages).where(eq(messages.ownerId, ownerId))).sort((a, b) => b.id - a.id)[0];

// One owner got the same text twice because a send was repeated after an unclear answer, and the cost shown
// was the platform's guess. Now Telnyx's own records are the judge.
describe("a text is handed to Telnyx once, and Telnyx's records settle what is unclear", () => {
  let w: World;
  let net: Awaited<ReturnType<typeof switchable>>;

  beforeAll(async () => {
    w = await makeWorld();
    net = await switchable(w);
    const listId = await importList(w, "L", csvOf([["Ann One", "1 A St", "555-300-0001"], ["Bob Two", "2 A St", "555-300-0002"], ["Cy Three", "3 A St", "555-300-0003"], ["Di Four", "4 A St", "555-300-0004"]]));
    await startCampaign(w, "C", [listId], [w.ana]);
  });
  afterAll(() => w.close());

  it("an unclear answer leaves the text not confirmed: one request, no second try, and the next owner is offered", async () => {
    const fine = await clickFirstText(w, w.ana);
    await settle();
    expect((await lastMessage(w, fine.ownerId)).status).toBe("delivered");

    net.fail = () => new Error("socket hang up");
    const before = net.calls;
    const a = await clickFirstText(w, w.ana);
    expect(a.result).toMatchObject({ status: "unconfirmed", errorCode: null });
    expect(net.calls).toBe(before + 1);
    const m = await lastMessage(w, a.ownerId);
    expect(m).toMatchObject({ status: "unconfirmed", telnyxId: null });
    // The owner counts as texted, so the same person is not offered again.
    const after = await nextFirstText(w.ctx, w.ana, null);
    expect(after.next!.ownerId).not.toBe(a.ownerId);
    expect(after.next!.ownerId).not.toBe(fine.ownerId);
    net.fail = null;
  });

  it("the day's check takes Telnyx's cost, confirms what went out, returns what did not, and closes the people Telnyx blocked", async () => {
    net.fail = () => new Error("socket hang up");
    const lost = await clickFirstText(w, w.ana);
    net.fail = null;
    expect(lost.result.status).toBe("unconfirmed");

    const all = await w.db.select().from(messages);
    const delivered = all.find((m) => m.status === "delivered")!;
    const unconfirmed = all.filter((m) => m.status === "unconfirmed").sort((a, b) => a.id - b.id);
    expect(unconfirmed).toHaveLength(2);
    const [wentOut] = unconfirmed;
    expect(unconfirmed[1].ownerId).toBe(lost.ownerId);

    const records: TelnyxMessageRecord[] = [
      record({ id: delivered.telnyxId!, to: delivered.toNumber }),
      // Telnyx did send the first unclear one: same numbers, made two seconds after the platform's row.
      record({ id: "rec-went-out", to: wentOut.toNumber, createdAt: new Date(wentOut.createdAt.getTime() + 2000).toISOString() }),
      // A text from our number that the platform never made.
      record({ id: "rec-stranger", to: "+15559990000" }),
      // The first owner asked to stop in words Telnyx understood and the platform did not; the reply never arrived.
      record({ id: "rec-stop", direction: "inbound", status: "delivered", from: delivered.toNumber, to: OUR, cost: 0, fee: 0, ours: false, autoresponse: "STOP", createdAt: et(8, 12, 30).toISOString() }),
    ];
    const reader: RecordsReader = {
      listMessageRecords: async () => records,
      getMessage: async (id: string) => (id === "rec-stop" ? { direction: "inbound", text: "take me off your list", from: { phone_number: delivered.toNumber }, to: [{ phone_number: OUR }], received_at: et(8, 12, 30).toISOString() } : null),
    };

    setClock(et(8, 14)); // two hours later: a text with no record by now did not go out
    const r = await checkDay(w.ctx, "2026-12-08", reader);
    expect(r).toMatchObject({ day: "2026-12-08", outbound: 3, inbound: 1, adopted: 1, unknownOutbound: 1, replayedInbound: 1, optedOut: 1, notSent: 1 });
    expect(r!.cost).toBeCloseTo(0.021, 5);

    const confirmed = (await w.db.select().from(messages).where(eq(messages.id, wentOut.id)))[0];
    expect(confirmed).toMatchObject({ telnyxId: "rec-went-out", status: "delivered" });
    expect(Number(confirmed.cost)).toBeCloseTo(0.007, 5);
    expect(Number((await w.db.select().from(messages).where(eq(messages.id, delivered.id)))[0].cost)).toBeCloseTo(0.007, 5);

    const gone = (await w.db.select().from(messages).where(eq(messages.id, unconfirmed[1].id)))[0];
    expect(gone).toMatchObject({ status: "failed", errorCode: "not_sent" });
    expect((await owner(w, lost.ownerId)).status).toBe("new");
    expect((await owner(w, delivered.ownerId!)).status).toBe("opted_out");
    expect((await w.db.select().from(messages).where(eq(messages.telnyxId, "rec-stop")))[0]).toMatchObject({ direction: "inbound", text: "take me off your list" });

    // The owner whose text never went out is back on the VA's list, with the one nobody texted yet.
    expect((await getTasks(w.ctx, w.ana)).newFirstTexts.count).toBe(2);

    // A second run finds nothing new to do.
    const again = await checkDay(w.ctx, "2026-12-08", reader);
    expect(again).toMatchObject({ adopted: 0, replayedInbound: 0, optedOut: 0, notSent: 0, unknownOutbound: 1 });
    expect(await w.db.select().from(telnyxDaily)).toHaveLength(1);
  });

  it("Analytics shows what Telnyx charged for a checked day", async () => {
    const a = await buildAnalytics(w.db, await w.ctx.settings.get(), { from: "2026-12-08", to: "2026-12-08" }, { admin: true });
    expect(a.charged).toMatchObject({ checkedDays: 1, uncheckedDays: 0, unchecked: 0, lastCheckedDay: "2026-12-08" });
    expect(a.charged!.total).toBeCloseTo(0.021, 4);
    expect((await buildAnalytics(w.db, await w.ctx.settings.get(), { from: "2026-12-08", to: "2026-12-08" }, { admin: false })).charged).toBeNull();
  });
});

describe("limits, refusals and the two reply figures", () => {
  let w: World;
  let net: Awaited<ReturnType<typeof switchable>>;

  beforeAll(async () => {
    w = await makeWorld();
    net = await switchable(w);
    const listId = await importList(
      w,
      "L",
      csvOf([["Ann One", "1 A St", "555-300-0001"], ["Bob Two", "2 A St", "555-300-0002"], ["Cy Three", "3 A St", "555-300-0003", "555-300-0013"], ["Di Four", "4 A St", "555-300-0004"], ["Ed Five", "5 A St", "555-300-0005"]]),
    );
    await startCampaign(w, "C", [listId], [w.ana]);
  });
  afterAll(() => w.close());

  it("a refusal because the number asked to stop earlier (40300) is an opt-out, and the next phone is not tried", async () => {
    const target = await ownerByPhone(w, "+15553000003");
    // Bring this owner to the front by texting them directly.
    const offer = await nextFirstText(w.ctx, w.ana, null);
    net.fail = () => new TelnyxError(400, "40300", "Blocked due to STOP message", null);
    const r = await sendText(w.ctx, w.ana, { ownerId: target.id, kind: "first_text", text: offer.next!.text.replace(offer.next!.name.split(" ")[0], "Cy"), templateId: offer.next!.template!.id, campaignId: offer.next!.campaignId });
    net.fail = null;
    expect(r).toMatchObject({ status: "failed", errorCode: "40300" });
    expect((await owner(w, target.id)).status).toBe("opted_out");
    const sentTo = (await w.db.select().from(messages).where(eq(messages.ownerId, target.id))).map((m) => m.toNumber);
    expect(sentTo).toEqual(["+15553000003"]);
    const p2 = (await w.db.select().from(phones).where(eq(phones.phone, "+15553000013")))[0];
    expect(p2.ownerId).toBe(target.id);
    // Nobody offers this owner again, on any phone.
    for (let i = 0; i < 6; i++) {
      const n = await nextFirstText(w.ctx, w.ana, null);
      if (!n.next) break;
      expect(n.next.ownerId).not.toBe(target.id);
      break;
    }
  });

  it("a VA's reply goes out when its number is at the daily limit; a first text does not", async () => {
    const one = await clickFirstText(w, w.ana);
    await settle();
    await inbound(w, one.phone, "who is this?");
    await settle();
    const used = (await w.db.select().from(messages).where(eq(messages.direction, "outbound"))).filter((m) => m.fromNumber === OUR && m.status !== "failed").length;
    await w.db.update(numbers).set({ dailyCap: used }).where(eq(numbers.phone, OUR));
    const blocked = await nextFirstText(w.ctx, w.ana, null);
    expect(blocked.blockers.join(" ")).toMatch(/daily limit/);
    const reply = await sendText(w.ctx, w.ana, { ownerId: one.ownerId, kind: "reply", text: "This is Ana, I work with a local home buyer." });
    expect(reply.status).toBe("queued");
    await w.db.update(numbers).set({ dailyCap: null }).where(eq(numbers.phone, OUR));
  });

  it("first texts stay available while no-response follow-ups are due", async () => {
    const quiet = await clickFirstText(w, w.ana);
    await settle();
    setClock(et(11, 12, 5)); // Friday, three days later
    const t = await getTasks(w.ctx, w.ana);
    expect(t.noResponseFollowups.count).toBeGreaterThan(0);
    expect(t.newFirstTexts.count).toBeGreaterThan(0);
    const first = await nextFirstText(w.ctx, w.ana, null);
    expect(first.blockers).toEqual([]);
    expect(first.next).not.toBeNull();
    expect(first.next!.ownerId).not.toBe(quiet.ownerId);
    setClock(et(8, 12, 20));
  });

  it("Analytics counts replies with and without the people who opted out", async () => {
    const stopper = await clickFirstText(w, w.ana);
    await settle();
    await inbound(w, stopper.phone, "STOP");
    await settle();
    expect((await owner(w, stopper.ownerId)).status).toBe("opted_out");
    const a = await buildAnalytics(w.db, await w.ctx.settings.get(), { from: "2026-12-08", to: "2026-12-08" }, { admin: true });
    // Replied in words: the "who is this?" owner. Replied at all: that owner and the STOP.
    expect(a.overview.replied).toBe(2);
    expect(a.overview.repliedNoOptOut).toBe(1);
    const used = a.templates.filter((t) => t.sent > 0);
    expect(used.length).toBeGreaterThan(0);
    for (const t of used) expect(t.responseRateAll! >= t.responseRate!).toBe(true);
    expect(used.some((t) => t.responseRateAll! > t.responseRate!)).toBe(true);
  });
});

describe("pages, the search by contact number, the send's answer and the change signal", () => {
  let w: World;
  let app: FastifyInstance;
  let admin = "";
  let ana = "";
  const call = (method: string, url: string, token: string, payload?: unknown) => app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}` }, payload: payload as any });

  beforeAll(async () => {
    w = await makeWorld();
    app = await buildServer(w.ctx);
    const rows = Array.from({ length: 205 }, (_, i) => [`Owner ${String(i + 1).padStart(3, "0")}`, `${i + 1} Page St`, `555-30${String(10000 + i).slice(1, 2)}-${String(10000 + i).slice(1)}`]);
    const listId = await importList(w, "Big", csvOf(rows));
    await startCampaign(w, "C", [listId], [w.ana]);
    admin = (await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "lee@test.local", password: PASSWORD } })).json().token;
    ana = (await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "ana@test.local", password: PASSWORD } })).json().token;
  }, 60000);
  afterAll(async () => {
    await app.close();
    await w.close();
  });

  it("Contacts and Inbox come in pages of 200 with a Next", async () => {
    const p1 = (await call("GET", "/api/contacts?page=1", admin)).json();
    expect(p1).toMatchObject({ page: 1, size: 200, more: true });
    expect(p1.items).toHaveLength(200);
    const p2 = (await call("GET", "/api/contacts?page=2", admin)).json();
    expect(p2).toMatchObject({ page: 2, size: 200, more: false });
    expect(p2.items).toHaveLength(5);
    const ids = new Set([...p1.items, ...p2.items].map((c: { id: number }) => c.id));
    expect(ids.size).toBe(205);
    // Without a page the answer is the plain list, as before.
    expect(Array.isArray((await call("GET", "/api/contacts", admin)).json())).toBe(true);
    expect((await call("GET", "/api/inbox?page=1", admin)).json()).toMatchObject({ items: [], page: 1, size: 200, more: false });
  });

  it("#number finds one contact by its number", async () => {
    const some = (await call("GET", "/api/contacts?page=2", admin)).json().items[2];
    const found = (await call("GET", `/api/contacts?search=${encodeURIComponent("#" + some.id)}`, admin)).json();
    expect(found.map((c: { id: number }) => c.id)).toEqual([some.id]);
    expect((await call("GET", `/api/contacts?search=${encodeURIComponent("#999999")}`, admin)).json()).toEqual([]);
  });

  it("a click-through send answers with the next contact, and only what others must see moves the signal", async () => {
    const pulse = async () => (await call("GET", "/api/pulse", ana)).json().pulse as number;
    const first = (await nextFirstText(w.ctx, w.ana, null)).next!;
    const start = await pulse();
    const sent = (await call("POST", "/api/texts/send", ana, { ownerId: first.ownerId, kind: "first_text", text: first.text, templateId: first.template!.id, campaignId: first.campaignId, wantNext: true })).json();
    expect(sent.status).toBe("queued");
    expect(sent.blockers).toEqual([]);
    expect(sent.next.ownerId).not.toBe(first.ownerId);
    expect(sent.next.kind).toBe("first_text");
    // The sender's own screen follows its own sends, so a click-through text is no signal.
    expect(await pulse()).toBe(start);
    await settle();

    await inbound(w, first.phone, "maybe, what is your offer?");
    await settle();
    const afterReply = await pulse();
    expect(afterReply).toBeGreaterThan(start);

    const answer = (await call("POST", "/api/texts/send", ana, { ownerId: first.ownerId, kind: "reply", text: "Thanks for getting back to me." })).json();
    expect(answer.status).toBe("queued");
    expect(answer.next).toBeUndefined();
    expect(await pulse()).toBeGreaterThan(afterReply);
  });
});
