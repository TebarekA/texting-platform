import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server/app";
import { buildAnalytics } from "../src/server/services/analytics";
import { autoPauseNumbers } from "../src/server/services/analytics";
import { dailyEmail, weeklyEmail } from "../src/server/services/emails";
import { clearSimulated } from "../src/server/services/sim";
import { sendText } from "../src/server/services/send";
import { setCheckbox } from "../src/server/services/status";
import { messages, numbers } from "../src/server/db/schema";
import { config } from "../src/server/config";
import { makeTestKeyPair } from "../src/server/telnyx/signature";
import { eq } from "drizzle-orm";
import { clickFirstText, csvOf, importList, inbound, makeWorld, owner, PASSWORD, settle, startCampaign, type World } from "./helpers";

describe("logins and roles (§4)", () => {
  let w: World;
  let app: FastifyInstance;
  let agent = "";
  let admin = "";
  let mine = 0;
  let theirs = 0;
  const call = (method: string, url: string, token?: string, payload?: unknown) =>
    app.inject({ method: method as any, url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: payload as any });

  beforeAll(async () => {
    w = await makeWorld();
    app = await buildServer(w.ctx);
    const listId = await importList(w, "L", csvOf([["Ana Contact", "1 F St", "555-300-0071"], ["Ben Contact", "2 F St", "555-300-0072"]]));
    await startCampaign(w, "C", [listId], [w.ana, w.ben]);
    mine = (await clickFirstText(w, w.ana)).ownerId;
    theirs = (await clickFirstText(w, w.ben)).ownerId;
    await inbound(w, "+15553000071", "hi");
    await inbound(w, "+15553000072", "hello");
  });
  afterAll(async () => {
    await app.close();
    await w.close();
  });

  it("nothing under /api works without a login, except the status line", async () => {
    expect((await call("GET", "/healthz")).statusCode).toBe(200);
    expect((await call("GET", "/api/health")).json()).toMatchObject({ ok: true, mode: "simulated", auth: "local", testPhonesOnly: true });
    for (const url of ["/api/tasks", "/api/inbox", "/api/settings", "/api/users", "/api/contacts/1"]) expect((await call("GET", url)).statusCode).toBe(401);
    expect((await call("GET", "/api/tasks", "local.bogus.token")).statusCode).toBe(401);
  });

  it("logs in with email and password; a wrong password is refused", async () => {
    expect((await call("POST", "/api/auth/login", undefined, { email: "ana@test.local", password: "nope" })).statusCode).toBe(401);
    const a = await call("POST", "/api/auth/login", undefined, { email: "Ana@Test.Local", password: PASSWORD });
    expect(a.statusCode).toBe(200);
    expect(a.json().user).toMatchObject({ name: "Ana", role: "agent" });
    agent = a.json().token;
    admin = (await call("POST", "/api/auth/login", undefined, { email: "lee@test.local", password: PASSWORD })).json().token;
    expect((await call("GET", "/api/auth/me", agent)).json().role).toBe("agent");
  });

  it("a VA sees only their own contacts and no admin screens", async () => {
    const inbox = (await call("GET", "/api/inbox", agent)).json();
    expect(inbox.map((c: any) => c.id)).toEqual([mine]);
    expect((await call("GET", `/api/contacts/${mine}`, agent)).statusCode).toBe(200);
    expect((await call("GET", `/api/contacts/${theirs}`, agent)).statusCode).toBe(404);
    expect((await call("POST", `/api/contacts/${theirs}/status`, agent, { status: "interested" })).statusCode).toBe(400);
    expect((await call("POST", "/api/texts/send", agent, { ownerId: theirs, kind: "reply", text: "Hi" })).json().error).toContain("another VA");
    for (const [m, url] of [
      ["GET", "/api/settings"],
      ["GET", "/api/users"],
      ["GET", "/api/numbers"],
      ["GET", "/api/campaigns"],
      ["GET", "/api/lists"],
      ["GET", "/api/audit"],
      ["POST", "/api/import/preview"],
      ["POST", "/api/templates"],
      ["POST", `/api/contacts/${mine}/reset`],
      ["POST", `/api/contacts/${mine}/reverse-opt-out`],
      ["POST", "/api/contacts/reassign"],
      ["GET", "/api/crm/waiting.csv"],
    ]) {
      expect((await call(m, url, agent, m === "POST" ? {} : undefined)).statusCode).toBe(403);
    }
    const tasks = (await call("GET", "/api/tasks", agent)).json();
    expect(tasks.replies.map((r: any) => r.id)).toEqual([mine]);
    // Analytics opens to a VA only through the "Full analytics" switch.
    expect((await call("GET", "/api/analytics", agent)).statusCode).toBe(403);
  });

  it("an admin sees everything, and the rules hold in Settings too", async () => {
    expect((await call("GET", "/api/inbox", admin)).json().map((c: any) => c.id).sort()).toEqual([mine, theirs].sort());
    expect((await call("GET", "/api/settings", admin)).statusCode).toBe(200);
    expect((await call("PUT", "/api/settings", admin, { quietHoursEnd: 21 })).json().error).toContain("7:00 PM");
    expect((await call("PUT", "/api/settings", admin, { activation: "bogus" })).json().error).toContain("Unknown activation status");
    // Testing and Live need a Telnyx key on the server.
    w.ctx.live = null;
    expect((await call("PUT", "/api/settings", admin, { activation: "live" })).json().error).toContain("No Telnyx API key");
    expect((await call("GET", "/api/health")).json()).toMatchObject({ activation: "simulation", testPhonesOnly: true });
    expect((await call("PUT", "/api/settings", admin, { optOutLines: ["bye"] })).statusCode).toBe(400);
    expect((await call("PUT", "/api/settings", admin, { bannedWords: ["cash offer", "equity"] })).json().bannedWords).toEqual(["cash offer", "equity"]);
    expect((await call("POST", "/api/templates", admin, { name: "Bad", kind: "first_text", body: "Hi {first_name}, call 555-555-0100 {opt_out}" })).json().error).toContain("No phone numbers");
    const t = await call("POST", "/api/templates", admin, { name: "Mine", kind: "first_text", body: "Hi {first_name}, do you have a moment? {opt_out}" });
    expect(t.json()).toMatchObject({ version: 1, active: true });
    const t2 = await call("PUT", `/api/templates/${t.json().id}`, admin, { body: "Hello {first_name}, do you have a moment? {opt_out}" });
    expect(t2.json().version).toBe(2);
    const hist = (await call("GET", `/api/templates/${t.json().id}/history`, admin)).json();
    expect(hist.map((h: any) => [h.version, h.editedBy])).toEqual([
      [2, "Lee"],
      [1, "Lee"],
    ]);
  });

  it("an admin creates a login, reassigns contacts to it, and can switch it off", async () => {
    const created = await call("POST", "/api/users", admin, { email: "tester@test.local", password: "another-long-password", firstName: "Tess", role: "agent", shiftStart: 9, shiftEnd: 17 });
    expect(created.statusCode).toBe(200);
    const tess = (await call("POST", "/api/auth/login", undefined, { email: "tester@test.local", password: "another-long-password" })).json().token;
    expect((await call("GET", "/api/inbox", tess)).json()).toEqual([]);
    expect((await call("POST", "/api/contacts/reassign", admin, { ids: [theirs], userId: created.json().id })).json().count).toBe(1);
    expect((await call("GET", "/api/inbox", tess)).json().map((c: any) => c.id)).toEqual([theirs]);
    expect((await call("POST", "/api/users", admin, { email: "x@test.local", password: "short", firstName: "X", role: "agent" })).json().error).toContain("10 characters");
    await call("PATCH", `/api/users/${created.json().id}`, admin, { active: false });
    expect((await call("GET", "/api/inbox", tess)).statusCode).toBe(401);
  });

  it("the webhook endpoint accepts only events signed by Telnyx, stores them once and applies them", async () => {
    const pair = makeTestKeyPair();
    const before = config.telnyxPublicKey;
    config.telnyxPublicKey = pair.publicKeyB64;
    try {
      const body = JSON.stringify({ data: { event_type: "message.received", id: "evt-api-1", occurred_at: new Date().toISOString(), payload: { id: "m-api-1", direction: "inbound", from: { phone_number: "+15553000071" }, to: [{ phone_number: "+15555550100" }], text: "another one" } } });
      const ts = String(Math.floor(Date.now() / 1000));
      const signed = { "content-type": "application/json", "telnyx-timestamp": ts, "telnyx-signature-ed25519": pair.sign(body, ts) };
      expect((await app.inject({ method: "POST", url: "/webhooks/telnyx", payload: body, headers: { "content-type": "application/json" } })).statusCode).toBe(401); // unsigned
      expect((await app.inject({ method: "POST", url: "/webhooks/telnyx", payload: body.replace("another one", "forged"), headers: signed })).statusCode).toBe(401); // changed after signing
      expect(await w.db.select().from(messages).where(eq(messages.telnyxId, "m-api-1"))).toHaveLength(0);
      expect((await app.inject({ method: "POST", url: "/webhooks/telnyx", payload: body, headers: signed })).statusCode).toBe(200);
      expect((await app.inject({ method: "POST", url: "/webhooks/telnyx", payload: body, headers: signed })).statusCode).toBe(200); // duplicate, ignored
      const rows = await w.db.select().from(messages).where(eq(messages.telnyxId, "m-api-1"));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ ownerId: mine, direction: "inbound", text: "another one" });
    } finally {
      config.telnyxPublicKey = before;
    }
  });
});

describe("analytics, emails and number health (§5.10, S10)", () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld();
    const rows = Array.from({ length: 8 }, (_x, i) => [`Person ${i + 1}`, `${i + 1} G St`, `555-300-01${String(i).padStart(2, "0")}`]);
    const listId = await importList(w, "L", csvOf(rows));
    await startCampaign(w, "Funnel", [listId], [w.ana]);
    const ids: number[] = [];
    for (let i = 0; i < 8; i++) ids.push((await clickFirstText(w, w.ana)).ownerId);
    await settle();
    await inbound(w, "+15553000100", "Yes?");
    await inbound(w, "+15553000101", "Who is this");
    await inbound(w, "+15553000102", "stop");
    await sendText(w.ctx, w.ana, { ownerId: ids[0], kind: "reply", text: "Thanks for replying." });
    const s = await w.ctx.settings.get();
    for (const box of ["timeline", "condition", "motivation"]) await setCheckbox(w.db, s, ids[0], box, true, "Ana");
    await settle();
  });
  afterAll(() => w.close());

  it("shows the drop-off from texted to lead, per campaign, template, VA and number", async () => {
    const s = await w.ctx.settings.get();
    const a = await buildAnalytics(w.db, s, { from: "2026-12-01", to: "2026-12-31" }, { admin: true });
    expect(a.overview).toMatchObject({ texted: 8, delivered: 8, replied: 3, interested: 1, leads: 1, sentToCrm: 0, optedOut: 1 });
    expect(a.overview.optOutRate).toBeCloseTo(1 / 8);
    expect(a.overview.cost).toBeGreaterThan(0);
    expect(a.overview.costPerLead).toBeGreaterThan(0);
    expect(a.campaigns[0]).toMatchObject({ name: "Funnel", texted: 8, leads: 1 });
    const used = a.templates.filter((t) => t.sent > 0);
    expect(used.reduce((n, t) => n + t.sent, 0)).toBe(8);
    expect(used.every((t) => t.deliveryRate === 1)).toBe(true);
    const ana = a.agents.find((x) => x.name === "Ana")!;
    expect(ana).toMatchObject({ firstTexts: 8, repliesSent: 1, unansweredNow: 1, leads: 1 });
    expect(ana.medianReplyMinutesOnShift).toBe(0);
    expect(a.numbers![0]).toMatchObject({ phone: "+15555550100", sent: 9, delivered: 9, optOuts: 1 });
    const none = await buildAnalytics(w.db, s, { from: "2026-11-01", to: "2026-11-30" }, { admin: true });
    expect(none.overview.texted).toBe(0);
  });

  it("builds the Monday and end-of-day emails as previews", async () => {
    const weekly = await weeklyEmail(w.ctx);
    expect(weekly.text).toContain("Owners texted: 8");
    expect(weekly.text).toContain("Leads: 1");
    const daily = await dailyEmail(w.ctx);
    expect(daily.text).toContain("Ana: 1 unanswered reply");
  });

  it("a number under 90% delivery over its recent texts switches itself off", async () => {
    const s = await w.ctx.settings.get();
    expect(await autoPauseNumbers(w.db, { ...s, autoPauseMinSent: 5 })).toEqual([]);
    await w.db.update(messages).set({ status: "failed" }).where(eq(messages.kind, "first_text"));
    expect(await autoPauseNumbers(w.db, { ...s, autoPauseMinSent: 5 })).toEqual(["+15555550100"]);
    const [n] = await w.db.select().from(numbers);
    expect(n.enabled).toBe(false);
    expect(n.pausedReason).toContain("auto-paused");
  });

  it("clearing simulated history puts practised contacts back to not texted", async () => {
    const r = await clearSimulated(w.db);
    expect(r.contactsReset).toBe(8);
    expect(await w.db.select().from(messages)).toHaveLength(0);
    expect((await owner(w, 1)).status).toBe("new");
  });
});
