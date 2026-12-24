import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server/app";
import { owners } from "../src/server/db/schema";
import { buildAnalytics, defaultRange } from "../src/server/services/analytics";
import { listContacts } from "../src/server/services/contacts";
import { contactsCsv } from "../src/server/services/exports";
import { sendText } from "../src/server/services/send";
import { getTasks } from "../src/server/services/tasks";
import type { TelnyxClient } from "../src/server/telnyx/types";
import { isPracticePhone } from "../src/shared/phone";
import { clickFirstText, csvOf, importList, makeWorld, ownerByPhone, PASSWORD, settle, startCampaign, type World } from "./helpers";

// In Live, nothing that is not a real conversation exists; in Simulation and Testing it all shows.
describe("practice data hides in Live", () => {
  let w: World;
  let app: FastifyInstance;
  let admin = "";
  const call = (method: string, url: string, payload?: unknown) => app.inject({ method: method as any, url, headers: { authorization: `Bearer ${admin}` }, payload: payload as any });
  const counts = async () => {
    const t = await getTasks(w.ctx, w.ana);
    return [t.replies.length, t.followupsDue.length, t.missingStatuses.length, t.noResponseFollowups.count, t.newFirstTexts.count];
  };

  beforeAll(async () => {
    w = await makeWorld();
    app = await buildServer(w.ctx);
    admin = (await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "lee@test.local", password: PASSWORD } })).json().token;
    const real = await importList(w, "Real", csvOf([["Real Owner", "1 R St", "555-300-0001"], ["Real Two", "2 R St", "555-300-0002"]]));
    const fake = await importList(w, "Practice", csvOf([["Fake One", "1 F St", "555-010-0001"], ["Fake Two", "2 F St", "555-555-0101"]]));
    const c1 = await startCampaign(w, "Real", [real], [w.ana]);
    const c2 = await startCampaign(w, "Practice", [fake], [w.ana]);
    // Samples first: a reset also puts practised contacts back to not texted.
    expect((await call("POST", "/api/sim/reset")).json().samples).toBe(24);
    await clickFirstText(w, w.ana, c1.id);
    await clickFirstText(w, w.ana, c2.id);
    await settle();
  });
  afterAll(async () => {
    await app.close();
    await w.close();
  });

  it("numbers nobody can own are practice; contacts imported with only such numbers are marked", async () => {
    expect(["+15550100001", "+15551000001", "+15555550101", "+15555559999"].map(isPracticePhone)).toEqual([true, true, true, true]);
    expect(["+15553000001", "+15552220001"].map(isPracticePhone)).toEqual([false, false]);
    expect((await ownerByPhone(w, "+15550100001")).source).toBe("practice");
    expect((await ownerByPhone(w, "+15553000001")).source).toBe("import");
  });

  it("in Simulation everything shows, with the practice flags", async () => {
    const lists = (await call("GET", "/api/lists")).json();
    expect(lists.map((l: any) => [l.name, l.practice]).sort()).toEqual([
      ["Practice", true],
      ["Real", false],
    ]);
    const camps = (await call("GET", "/api/campaigns")).json();
    expect(camps.map((c: any) => [c.name, c.practice]).sort()).toEqual([
      ["Practice", true],
      ["Real", false],
    ]);
    expect((await call("GET", "/api/templates")).json().some((t: any) => t.simOnly)).toBe(true);
    expect(await counts()).toEqual([4, 2, 3, 3, 2]);
    expect(await w.db.select().from(owners).where(eq(owners.source, "sample"))).toHaveLength(24);
  });

  it("in Live only the real conversations remain, on every screen, count and file", async () => {
    await w.ctx.settings.update({ activation: "live" });
    const cfg = await w.ctx.settings.get();
    expect((await call("GET", "/api/lists")).json().map((l: any) => l.name)).toEqual(["Real"]);
    expect((await call("GET", "/api/campaigns")).json().map((c: any) => c.name)).toEqual(["Real"]);
    expect((await call("GET", "/api/templates")).json().some((t: any) => t.simOnly)).toBe(false);
    expect(await counts()).toEqual([0, 0, 0, 0, 1]);
    expect((await listContacts(w.db, w.admin, {}, 300, cfg)).map((c) => c.name).sort()).toEqual(["Real Owner", "Real Two"]);
    expect((await contactsCsv(w.db, w.admin, {}, cfg)).split("\r\n")).toHaveLength(3);
    expect((await buildAnalytics(w.db, cfg, defaultRange(cfg.timeZone), { admin: true })).overview.texted).toBe(1);
    const liveCtx = { ...w.ctx, telnyx: async () => ({ mode: "live" }) as unknown as TelnyxClient };
    const fake = await ownerByPhone(w, "+15550100001");
    await expect(sendText(liveCtx, w.ana, { ownerId: fake.id, kind: "quick_reply", text: "Hi" })).rejects.toThrow("Practice contacts are for Simulation only");
    expect((await call("POST", "/api/sim/reset")).json().error).toBe("Not in Live");
    // Nothing was deleted.
    expect(await w.db.select().from(owners).where(eq(owners.source, "sample"))).toHaveLength(24);
  });

  it("back in Testing it all shows again", async () => {
    await w.ctx.settings.update({ activation: "testing" });
    expect((await call("GET", "/api/lists")).json()).toHaveLength(2);
    expect((await call("GET", "/api/campaigns")).json()).toHaveLength(2);
    expect((await call("GET", "/api/templates")).json().some((t: any) => t.simOnly)).toBe(true);
    expect(await counts()).toEqual([4, 2, 3, 3, 2]);
    expect((await call("POST", "/api/sim/reset")).statusCode).toBe(200);
    await w.ctx.settings.update({ activation: "simulation" });
  });
});
