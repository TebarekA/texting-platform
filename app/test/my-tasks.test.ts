import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { buildServer } from "../src/server/app";
import { numbers } from "../src/server/db/schema";
import { setClock } from "../src/server/services/clock";
import { nextNoResponseFollowup, sendText } from "../src/server/services/send";
import { getTasks } from "../src/server/services/tasks";
import { clickFirstText, csvOf, et, importList, inbound, makeWorld, OUR, PASSWORD, settle, startCampaign, type World } from "./helpers";

const SECOND = "+15555550130";
const addSecondNumber = (w: World) => w.db.insert(numbers).values({ id: "n2", phone: SECOND, status: "active", enabled: true, campaignTcrId: "CEXAMPL", campaignStatus: "ASSIGNED" });
const sendFollowup = (w: World, n: NonNullable<Awaited<ReturnType<typeof nextNoResponseFollowup>>["next"]>) =>
  sendText(w.ctx, w.ana, { ownerId: n.ownerId, kind: "no_response_followup", text: n.text, templateId: n.template!.id, followupId: n.followupId });

// A VA can have no-response follow-ups from several campaigns. My Tasks divides them by campaign and
// the VA works one campaign at a time, as with new first texts.
describe("no-response follow-ups by campaign", () => {
  let w: World;
  let app: FastifyInstance;
  let a = 0;
  let b = 0;
  beforeAll(async () => {
    w = await makeWorld();
    app = await buildServer(w.ctx);
    const la = await importList(w, "A", csvOf([["A One", "1 A St", "555-300-0001"], ["A Two", "2 A St", "555-300-0002"]]));
    const lb = await importList(w, "B", csvOf([["B One", "1 B St", "555-300-0011"], ["B Two", "2 B St", "555-300-0012"], ["B Three", "3 B St", "555-300-0013"]]));
    a = (await startCampaign(w, "Campaign A", [la], [w.ana])).id;
    b = (await startCampaign(w, "Campaign B", [lb], [w.ana])).id;
    for (let i = 0; i < 2; i++) await clickFirstText(w, w.ana, a); // Tuesday noon
    setClock(et(8, 13));
    for (let i = 0; i < 3; i++) await clickFirstText(w, w.ana, b); // an hour later
    await settle();
    setClock(et(11, 14)); // Friday afternoon: all five follow-ups are due
  });
  afterAll(async () => {
    await app.close();
    await w.close();
  });

  it("My Tasks lists the due follow-ups per campaign, longest waiting first", async () => {
    expect((await getTasks(w.ctx, w.ana)).noResponseFollowups).toEqual({
      count: 5,
      campaigns: [
        { id: a, name: "Campaign A", due: 2 },
        { id: b, name: "Campaign B", due: 3 },
      ],
    });
    expect((await getTasks(w.ctx, w.ben)).noResponseFollowups).toEqual({ count: 0, campaigns: [] });
  });

  it("the route takes the picked campaign, and a send's answer carries the next contact of that campaign", async () => {
    const token = (await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "ana@test.local", password: PASSWORD } })).json().token;
    const call = (method: "GET" | "POST", url: string, payload?: unknown) => app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: payload as any });
    expect((await call("GET", "/api/texts/next-followup")).json().next).toMatchObject({ campaignId: a, remaining: 2 });
    const n = (await call("GET", `/api/texts/next-followup?campaignId=${b}`)).json().next;
    expect(n).toMatchObject({ campaignId: b, campaignName: "Campaign B", name: "B One", remaining: 3 });
    const sent = (await call("POST", "/api/texts/send", { ownerId: n.ownerId, kind: "no_response_followup", text: n.text, templateId: n.template.id, followupId: n.followupId, wantNext: true, nextCampaignId: b })).json();
    expect(sent.next).toMatchObject({ campaignId: b, name: "B Two", remaining: 2 });
    // A screen opened before this change sends no campaign: it gets the longest-waiting one, as before.
    expect((await call("GET", "/api/texts/next-followup")).json().next).toMatchObject({ campaignId: a });
  });

  it("a picked campaign is worked alone to its end; the others stay due", async () => {
    for (let left = 2; left > 0; left--) {
      const fu = await nextNoResponseFollowup(w.ctx, w.ana, b);
      expect(fu.blockers).toEqual([]);
      expect(fu.next).toMatchObject({ campaignId: b, remaining: left });
      await sendFollowup(w, fu.next!);
    }
    await settle();
    expect(await nextNoResponseFollowup(w.ctx, w.ana, b)).toEqual({ next: null, blockers: ["No follow-ups due in this campaign"] });
    expect((await getTasks(w.ctx, w.ana)).noResponseFollowups).toEqual({ count: 2, campaigns: [{ id: a, name: "Campaign A", due: 2 }] });
    expect((await nextNoResponseFollowup(w.ctx, w.ana)).next).toMatchObject({ campaignId: a, name: "A One", remaining: 2 });
  });
});

// Rule S9 keeps a thread on its number. A number at its daily limit must not stop the whole list.
describe("a follow-up whose number is at its daily limit waits, and the next one is offered", () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld();
    await addSecondNumber(w);
  });
  afterAll(() => w.close());

  it("offers the first due follow-up whose number has room, never another number, and shows the limit when none can go", async () => {
    const rows = ["One", "Two", "Three", "Four"].map((n, i) => [n, `${i + 1} A St`, `555-300-002${i + 1}`]);
    await startCampaign(w, "C", [await importList(w, "L", csvOf(rows))], [w.ana]);
    const from: string[] = [];
    for (let i = 0; i < 4; i++) from.push((await clickFirstText(w, w.ana)).from!);
    expect(from).toEqual([OUR, SECOND, OUR, SECOND]); // the least-used number takes each new contact
    await settle();
    setClock(et(11, 14));
    expect((await nextNoResponseFollowup(w.ctx, w.ana)).next).toMatchObject({ name: "One", from: OUR, remaining: 4 });

    await w.db.update(numbers).set({ dailyCap: 0 }).where(eq(numbers.phone, OUR));
    for (const name of ["Two", "Four"]) {
      const fu = await nextNoResponseFollowup(w.ctx, w.ana);
      expect(fu.blockers).toEqual([]);
      expect(fu.next).toMatchObject({ name, from: SECOND });
      await sendFollowup(w, fu.next!);
    }
    await settle();
    const stuck = await nextNoResponseFollowup(w.ctx, w.ana);
    expect(stuck.next).toMatchObject({ name: "One", from: null, remaining: 2 });
    expect(stuck.blockers.join(" ")).toMatch(/reached its daily limit/);
    await expect(sendFollowup(w, stuck.next!)).rejects.toThrow(/daily limit/);

    await w.db.update(numbers).set({ dailyCap: null }).where(eq(numbers.phone, OUR)); // the next day
    const freed = await nextNoResponseFollowup(w.ctx, w.ana);
    expect(freed.blockers).toEqual([]);
    expect(freed.next).toMatchObject({ name: "One", from: OUR });
  });

  it("looks past the first twenty when all of them wait for a full number", async () => {
    setClock(et(14, 10)); // Monday
    await w.db.update(numbers).set({ enabled: false }).where(eq(numbers.phone, SECOND));
    const rows = Array.from({ length: 23 }, (_x, i) => [`Deep ${String(i + 1).padStart(2, "0")}`, `${i + 1} D St`, `555-300-01${String(i + 1).padStart(2, "0")}`]);
    const c = await startCampaign(w, "Deep", [await importList(w, "Deep", csvOf(rows))], [w.ana]);
    for (let i = 0; i < 21; i++) await clickFirstText(w, w.ana, c.id);
    await w.db.update(numbers).set({ enabled: true }).where(eq(numbers.phone, SECOND));
    for (let i = 0; i < 2; i++) expect((await clickFirstText(w, w.ana, c.id)).from).toBe(SECOND);
    await settle();
    setClock(et(17, 14)); // Thursday: all 23 are due
    await w.db.update(numbers).set({ dailyCap: 0 }).where(eq(numbers.phone, OUR));
    const fu = await nextNoResponseFollowup(w.ctx, w.ana, c.id);
    expect(fu.blockers).toEqual([]);
    expect(fu.next).toMatchObject({ name: "Deep 22", from: SECOND, remaining: 23 });
  });
});

// My Tasks is a login's own work, for an admin too. The switch on top shows an admin a VA's lists.
describe("an admin's My Tasks is their own, with a switch to a VA's", () => {
  let w: World;
  let app: FastifyInstance;
  const token: Record<string, string> = {};
  const get = async (url: string, who: string) => {
    const r = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token[who]}` } });
    return { code: r.statusCode, body: r.json() };
  };
  const sizes = (t: any) => [t.replies.length, t.noResponseFollowups.count, t.newFirstTexts.count];

  beforeAll(async () => {
    w = await makeWorld();
    app = await buildServer(w.ctx);
    const rows = ["One", "Two", "Three"].map((n, i) => [n, `${i + 1} A St`, `555-300-003${i + 1}`]);
    await startCampaign(w, "C", [await importList(w, "L", csvOf(rows))], [w.ana]);
    const one = await clickFirstText(w, w.ana);
    await clickFirstText(w, w.ana);
    await settle();
    await inbound(w, one.phone, "who is this?");
    await settle();
    for (const who of ["lee", "ana", "ben"]) token[who] = (await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: `${who}@test.local`, password: PASSWORD } })).json().token;
    setClock(et(11, 14)); // Friday: One wrote back and waits for an answer, Two's follow-up is due, Three was never texted
  });
  afterAll(async () => {
    await app.close();
    await w.close();
  });

  it("shows an admin nothing of a VA's work on their own lists, and the VA's lists through the switch", async () => {
    const hers = (await get("/api/tasks", "ana")).body;
    expect(sizes(hers)).toEqual([1, 1, 1]);
    const mine = (await get("/api/tasks", "lee")).body;
    expect(sizes(mine)).toEqual([0, 0, 0]);
    expect(mine.newFirstTexts.campaigns).toEqual([]);
    expect(mine.last).toEqual([]);

    const seen = (await get(`/api/tasks?as=${w.ana.id}`, "lee")).body;
    expect(seen.replies.map((r: any) => r.id)).toEqual(hers.replies.map((r: any) => r.id));
    expect(seen.noResponseFollowups).toEqual(hers.noResponseFollowups);
    expect(seen.newFirstTexts).toEqual(hers.newFirstTexts);
    expect(seen.counters.sentToday).toBe(hers.counters.sentToday);
    expect(seen.last.length).toBe(2);
    expect(sizes((await get(`/api/tasks?as=${w.ben.id}`, "lee")).body)).toEqual([0, 0, 0]);
  });

  it("only an admin looks at another login's lists, and only at a login that exists", async () => {
    expect((await get(`/api/tasks?as=${w.ana.id}`, "ben")).code).toBe(403);
    expect((await get(`/api/tasks?as=${w.ana.id}`, "ana")).code).toBe(403);
    expect((await get("/api/tasks?as=9999", "lee")).code).toBe(404);
  });

  it("an admin's click-through lists are their own too: a VA's contacts are not offered to the admin", async () => {
    expect((await get("/api/texts/next-followup", "lee")).body).toEqual({ next: null, blockers: ["No follow-ups due"] });
    expect((await get("/api/texts/next-first", "lee")).body).toEqual({ next: null, blockers: ["No campaign for you yet"] });
    expect((await get("/api/texts/campaigns", "lee")).body).toEqual([]);
    expect((await get("/api/texts/next-followup", "ana")).body.next).toMatchObject({ name: "Two" });
    expect((await get("/api/texts/next-first", "ana")).body.next).toMatchObject({ name: "Three" });
  });
});
