import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { desc } from "drizzle-orm";
import { buildServer } from "../src/server/app";
import { auditLog } from "../src/server/db/schema";
import { PERMISSION_KEYS, type PermissionKey } from "../src/shared/permissions";
import { clickFirstText, csvOf, firstTextTemplateIds, importList, inbound, makeWorld, owner, PASSWORD, startCampaign, type World } from "./helpers";

// Role control: Settings → Role control gives a VA login switches for what it may do beyond its own
// texting. Every switch is off until an admin turns it on; the admin-only routes stay closed whatever is on.
describe("role control", () => {
  let w: World;
  let app: FastifyInstance;
  let admin = "";
  let ana = "";
  let ben = "";
  let mine = 0;
  let theirs = 0;
  let listId = 0;
  let campaignId = 0;

  const call = (method: string, url: string, token?: string, payload?: unknown) =>
    app.inject({ method: method as any, url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: payload as any });
  const code = async (method: string, url: string, token: string, payload?: unknown) => (await call(method, url, token, method === "GET" ? undefined : (payload ?? {}))).statusCode;
  const login = async (email: string) => (await call("POST", "/api/auth/login", undefined, { email, password: PASSWORD })).json().token as string;
  // Sets every switch of one login: the named ones on, the rest off.
  const only = async (userId: number, ...on: PermissionKey[]) => {
    const r = await call("PATCH", `/api/users/${userId}`, admin, { permissions: Object.fromEntries(PERMISSION_KEYS.map((k) => [k, on.includes(k)])) });
    expect(r.statusCode).toBe(200);
  };

  beforeAll(async () => {
    w = await makeWorld();
    app = await buildServer(w.ctx);
    listId = await importList(w, "L", csvOf([["Ana Contact", "1 R St", "555-300-0081"], ["Ben Contact", "2 R St", "555-300-0082"]]));
    campaignId = (await startCampaign(w, "C", [listId], [w.ana, w.ben])).id;
    mine = (await clickFirstText(w, w.ana)).ownerId;
    theirs = (await clickFirstText(w, w.ben)).ownerId;
    await inbound(w, "+15553000081", "hi");
    await inbound(w, "+15553000082", "hello");
    admin = await login("lee@test.local");
    ana = await login("ana@test.local");
    ben = await login("ben@test.local");
  });
  afterAll(async () => {
    await app.close();
    await w.close();
  });

  it("a VA login starts with every switch off; an admin has them all", async () => {
    const me = (await call("GET", "/api/auth/me", ana)).json();
    expect(Object.keys(me.permissions).sort()).toEqual([...PERMISSION_KEYS].sort());
    expect(Object.values(me.permissions).every((v) => v === false)).toBe(true);
    expect(Object.values((await call("GET", "/api/auth/me", admin)).json().permissions).every((v) => v === true)).toBe(true);
    const rows = (await call("GET", "/api/users", admin)).json();
    expect(rows.find((u: any) => u.id === w.ana.id).permissions.import).toBe(false);
  });

  it("with no switch on, none of the routes behind a switch opens", async () => {
    for (const [m, url] of [
      ["POST", "/api/import/preview"],
      ["POST", "/api/import/commit"],
      ["POST", "/api/import/cancel"],
      ["GET", "/api/lists"],
      ["GET", "/api/campaigns"],
      ["POST", "/api/campaigns"],
      ["PATCH", `/api/campaigns/${campaignId}`],
      ["POST", `/api/campaigns/${campaignId}/lists`],
      ["POST", "/api/templates"],
      ["POST", "/api/templates/check"],
      ["PUT", "/api/templates/1"],
      ["GET", "/api/templates/1/history"],
      ["POST", "/api/templates/import"],
      ["POST", "/api/contacts/reassign"],
      ["GET", "/api/analytics/undelivered"],
      ["GET", "/api/export/contacts.csv"],
      ["GET", "/api/export/undelivered.csv"],
      ["GET", "/api/team"],
    ]) {
      const r = await call(m, url, ana, m === "GET" ? undefined : {});
      expect([url, r.statusCode, r.json().error]).toEqual([url, 403, "Your login does not have this access"]);
    }
  });

  it("only an admin sets the switches, one or several at a time, and only the ones that exist", async () => {
    expect(await code("PATCH", `/api/users/${w.ana.id}`, ana, { permissions: { import: true } })).toBe(403);
    expect((await call("PATCH", `/api/users/${w.ana.id}`, admin, { permissions: { settings: true } })).json().error).toBe("Unknown access: settings");
    expect((await call("PATCH", `/api/users/${w.ana.id}`, admin, { permissions: { import: "yes" } })).json().error).toBe("Unknown access: import");
    expect((await call("PATCH", `/api/users/${w.admin.id}`, admin, { permissions: { import: false } })).json().error).toBe("An admin already has every access");
    // One switch at a time, as the screen sends them: the others keep their value.
    expect((await call("PATCH", `/api/users/${w.ana.id}`, admin, { permissions: { import: true } })).json().permissions).toMatchObject({ import: true, templates: false });
    expect((await call("PATCH", `/api/users/${w.ana.id}`, admin, { permissions: { templates: true } })).json().permissions).toMatchObject({ import: true, templates: true });
    // The VA's open screen picks the change up from /auth/me.
    expect((await call("GET", "/api/auth/me", ana)).json().permissions).toMatchObject({ import: true, templates: true, campaigns: false });
    const [log] = await w.db.select().from(auditLog).orderBy(desc(auditLog.id)).limit(1);
    expect(log).toMatchObject({ userName: "Lee", action: "user.update" });
    expect(log.detail).toMatchObject({ id: w.ana.id, permissions: { templates: true } });
    // A login that changes role starts over with none.
    await call("PATCH", `/api/users/${w.ana.id}`, admin, { role: "admin" });
    expect((await call("PATCH", `/api/users/${w.ana.id}`, admin, { role: "agent" })).json().permissions).toMatchObject({ import: false, templates: false });
  });

  it("Import lists: she imports and sees the lists; previous tool history and deleting a list stay with admins", async () => {
    await only(w.ana.id, "import");
    const csv = csvOf([["New Owner", "5 R St", "555-300-0085"]]);
    const preview = await call("POST", "/api/import/preview", ana, { csv });
    expect(preview.statusCode).toBe(200);
    const done = await call("POST", "/api/import/commit", ana, { csv, mapping: preview.json().mapping, name: "Ana's list", file: "ana.csv" });
    expect(done.statusCode).toBe(200);
    expect(done.json().summary.newContacts).toBe(1);
    expect((await call("GET", "/api/lists", ana)).json().map((l: any) => l.name)).toContain("Ana's list");
    expect(await code("POST", "/api/import/cancel", ana)).toBe(200);
    expect(await code("POST", "/api/import/history", ana, { csv })).toBe(403);
    expect(await code("DELETE", `/api/lists/${done.json().listId}`, ana)).toBe(403);
    // The switch opens the Import screen and nothing else.
    expect(await code("GET", "/api/campaigns", ana)).toBe(403);
    expect(await code("POST", "/api/templates", ana)).toBe(403);
    expect(await code("GET", "/api/import/preview", ben)).not.toBe(200);
    expect(await code("POST", "/api/import/preview", ben, { csv })).toBe(403);
  });

  it("Campaigns: she creates and runs campaigns; restrictions and deleting stay with admins", async () => {
    await only(w.ana.id, "campaigns");
    const newList = await importList(w, "L2", csvOf([["Third Owner", "6 R St", "555-300-0086"]]));
    expect(await code("GET", "/api/campaigns", ana)).toBe(200);
    expect(await code("GET", "/api/lists", ana)).toBe(200);
    expect((await call("GET", "/api/team", ana)).json().map((u: any) => u.name)).toEqual(["Lee", "Ana", "Ben"]);
    const input = { name: "Ana's campaign", listIds: [newList], templateIds: await firstTextTemplateIds(w, 6), agentIds: [w.ana.id] };
    expect((await call("POST", "/api/campaigns", ana, { ...input, restrictions: { quietHoursEnd: 18 } })).json().error).toBe("Only an admin sets a campaign's restrictions");
    const made = await call("POST", "/api/campaigns", ana, input);
    expect(made.statusCode).toBe(200);
    const id = made.json().id;
    expect((await call("PATCH", `/api/campaigns/${id}`, ana, { status: "paused" })).json().status).toBe("paused");
    expect((await call("PATCH", `/api/campaigns/${id}`, ana, { restrictions: null })).json().error).toBe("Only an admin sets a campaign's restrictions");
    expect((await call("PATCH", `/api/campaigns/${id}`, ana, { restrictions: { quietHoursEnd: 18 } })).json().error).toBe("Only an admin sets a campaign's restrictions");
    expect(await code("DELETE", `/api/campaigns/${id}`, ana)).toBe(403);
    expect(await code("POST", "/api/import/preview", ana, { csv: "x" })).toBe(403);
    // An admin still does both.
    expect(await code("PATCH", `/api/campaigns/${id}`, admin, { restrictions: null })).toBe(200);
    expect(await code("DELETE", `/api/campaigns/${id}`, admin)).toBe(200);
  });

  it("Templates: she writes and switches wording, under the same rules as an admin", async () => {
    await only(w.ana.id, "templates");
    expect(await code("POST", "/api/templates/check", ana, { body: "Hi {first_name} {opt_out}", kind: "first_text" })).toBe(200);
    expect((await call("POST", "/api/templates", ana, { name: "Bad", kind: "first_text", body: "Hi {first_name}, call 555-555-0100 {opt_out}" })).json().error).toContain("No phone numbers");
    const t = await call("POST", "/api/templates", ana, { name: "Ana's wording", kind: "first_text", body: "Hi {first_name}, do you have a moment? {opt_out}" });
    expect(t.json()).toMatchObject({ version: 1, active: true });
    expect((await call("PUT", `/api/templates/${t.json().id}`, ana, { active: false })).json().active).toBe(false);
    expect((await call("GET", `/api/templates/${t.json().id}/history`, ana)).json()[0].editedBy).toBe("Ana");
    // The library shows her the switched-off wording too; a VA without the switch gets the active ones only.
    expect((await call("GET", "/api/templates?kind=first_text", ana)).json().map((x: any) => x.id)).toContain(t.json().id);
    expect((await call("GET", "/api/templates?kind=first_text", ben)).json().map((x: any) => x.id)).not.toContain(t.json().id);
  });

  it("Full analytics: the account's figures, the numbers and the undelivered texts; the per-VA figures stay with admins", async () => {
    await only(w.ana.id);
    expect(await code("GET", "/api/analytics", ana)).toBe(403);
    await only(w.ana.id, "analyticsAll");
    const all = (await call("GET", "/api/analytics", ana)).json();
    expect(all.numbers).not.toBeNull();
    expect(all.overview.texted).toBeGreaterThan(0);
    // Nobody's row, her own included.
    expect(all.agents).toEqual([]);
    expect((await call("GET", "/api/analytics", admin)).json().agents.map((a: any) => a.name).sort()).toEqual(["Ana", "Ben"]);
    expect(await code("GET", "/api/analytics/undelivered", ana)).toBe(200);
    // Seeing the figures is not exporting them.
    expect(await code("GET", "/api/export/undelivered.csv", ana)).toBe(403);
  });

  it("All conversations: Inbox and Contacts show every VA's contacts; My Tasks stays her own", async () => {
    await only(w.ana.id);
    expect((await call("GET", "/api/inbox", ana)).json().map((c: any) => c.id)).toEqual([mine]);
    expect(await code("GET", `/api/contacts/${theirs}?peek=1`, ana)).toBe(404);
    // The VA filter is ignored without the switch: she cannot look into another VA's contacts by asking for them.
    expect((await call("GET", `/api/contacts?agentId=${w.ben.id}`, ana)).json().map((c: any) => c.id)).not.toContain(theirs);

    await only(w.ana.id, "viewAll");
    expect((await call("GET", "/api/inbox", ana)).json().map((c: any) => c.id).sort()).toEqual([mine, theirs].sort());
    expect((await call("GET", "/api/contacts", ana)).json().map((c: any) => c.id)).toEqual(expect.arrayContaining([mine, theirs]));
    expect((await call("GET", `/api/inbox?agentId=${w.ben.id}`, ana)).json().map((c: any) => c.id)).toEqual([theirs]);
    expect(await code("GET", `/api/contacts/${theirs}?peek=1`, ana)).toBe(200);
    for (const url of ["/api/team", "/api/campaigns", "/api/lists"]) expect(await code("GET", url, ana)).toBe(200);
    // She can answer for a colleague, and the contact stays with its VA.
    expect(await code("POST", "/api/texts/send", ana, { ownerId: theirs, kind: "reply", text: "Thanks for getting back to me." })).toBe(200);
    expect((await owner(w, theirs)).assignedUserId).toBe(w.ben.id);
    expect(await code("POST", `/api/contacts/${theirs}/status`, ana, { status: "interested" })).toBe(200);
    // Her task lists are still built from her own contacts.
    const tasks = (await call("GET", "/api/tasks", ana)).json();
    expect(tasks.replies.map((r: any) => r.id)).toEqual([mine]);
    expect(tasks.missingStatuses.map((r: any) => r.id)).not.toContain(theirs);
    // Looking is not moving, and not changing campaigns.
    expect(await code("POST", "/api/contacts/reassign", ana, { ids: [theirs], userId: w.ana.id })).toBe(403);
    expect(await code("PATCH", `/api/campaigns/${campaignId}`, ana, { status: "paused" })).toBe(403);
  });

  it("Move contacts: she moves the contacts she can see, and every contact only with All conversations", async () => {
    await only(w.ben.id, "reassign");
    expect(await code("GET", "/api/team", ben)).toBe(200);
    // Ana's contact is not Ben's to move.
    expect((await call("POST", "/api/contacts/reassign", ben, { ids: [mine], userId: w.ben.id })).json().count).toBe(0);
    expect((await owner(w, mine)).assignedUserId).toBe(w.ana.id);
    expect((await call("POST", "/api/contacts/reassign", ben, { ids: [theirs], userId: w.ana.id })).json().count).toBe(1);
    expect((await owner(w, theirs)).assignedUserId).toBe(w.ana.id);
    await only(w.ben.id, "reassign", "viewAll");
    expect((await call("POST", "/api/contacts/reassign", ben, { ids: [mine, theirs], userId: w.ben.id })).json().count).toBe(2);
    expect((await owner(w, mine)).assignedUserId).toBe(w.ben.id);
    // Back as they were, by the admin.
    expect((await call("POST", "/api/contacts/reassign", admin, { ids: [mine], userId: w.ana.id })).json().count).toBe(1);
    await only(w.ben.id);
  });

  it("Export CSV: the contacts file holds what she can see; the undelivered file needs Full analytics too", async () => {
    await only(w.ana.id, "export");
    const file = await call("GET", "/api/export/contacts.csv", ana);
    expect(file.statusCode).toBe(200);
    expect(file.body).toContain("Ana Contact");
    expect(file.body).not.toContain("Ben Contact");
    expect(await code("GET", "/api/export/undelivered.csv", ana)).toBe(403);
    await only(w.ana.id, "export", "analyticsAll");
    expect(await code("GET", "/api/export/undelivered.csv", ana)).toBe(200);
    await only(w.ana.id, "export", "viewAll");
    expect((await call("GET", "/api/export/contacts.csv", ana)).body).toContain("Ben Contact");
  });

  it("with every switch on, settings, numbers, logins, deletes and the practice tools still answer Admins only", async () => {
    await only(w.ana.id, ...PERMISSION_KEYS);
    const before = await w.ctx.settings.get();
    for (const [m, url, body] of [
      ["GET", "/api/settings"],
      ["PUT", "/api/settings", { activation: "live", perNumberDailyCap: 5000, callForwardTo: "555-300-0099" }],
      ["GET", "/api/numbers"],
      ["POST", "/api/numbers/sync"],
      ["PATCH", "/api/numbers/n1", { enabled: false }],
      ["GET", "/api/users"],
      ["POST", "/api/users", { email: "new@test.local", password: "another-long-password", firstName: "New", role: "admin" }],
      ["PATCH", `/api/users/${w.ana.id}`, { role: "admin" }],
      ["PATCH", `/api/users/${w.ben.id}`, { permissions: { import: true } }],
      ["GET", "/api/events"],
      ["GET", "/api/audit"],
      ["GET", "/api/oversight"],
      ["GET", "/api/server"],
      ["POST", "/api/import/history", { csv: "x" }],
      ["DELETE", `/api/lists/${listId}`],
      ["DELETE", `/api/campaigns/${campaignId}`],
      ["POST", `/api/contacts/${mine}/reverse-opt-out`, { reason: "x" }],
      ["POST", `/api/contacts/${mine}/reset`],
      ["GET", "/api/optouts"],
      ["GET", "/api/crm/waiting.csv"],
      ["POST", "/api/crm/flush"],
      ["GET", "/api/emails/weekly"],
      ["GET", "/api/emails/daily"],
      ["POST", "/api/sim/clear"],
      ["POST", "/api/sim/reset"],
      ["POST", "/api/sim/inbound", { from: "+15553000081", text: "x" }],
    ] as [string, string, unknown?][]) {
      const r = await call(m, url, ana, m === "GET" ? undefined : (body ?? {}));
      expect([m, url, r.statusCode, r.json().error]).toEqual([m, url, 403, "Admins only"]);
    }
    // Nothing behind those refusals ran.
    const after = await w.ctx.settings.get();
    expect([after.activation, after.perNumberDailyCap, after.callForwardTo]).toEqual([before.activation, before.perNumberDailyCap, before.callForwardTo]);
    expect((await call("GET", "/api/auth/me", ana)).json().role).toBe("agent");
    expect((await call("GET", "/api/auth/me", ben)).json().permissions.import).toBe(false);
    expect((await call("GET", "/api/lists", admin)).json().map((l: any) => l.id)).toContain(listId);
    // Opted Out is still reversed by an admin only, also through the status menu.
    await call("POST", `/api/contacts/${mine}/opt-out`, ana, {});
    expect((await call("POST", `/api/contacts/${mine}/status`, ana, { status: "no_status" })).json().error).toBe("Only an admin can reverse Opted Out");
  });
});
