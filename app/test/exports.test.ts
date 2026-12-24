import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server/app";
import { dailyEmail } from "../src/server/services/emails";
import { contactsCsv, undeliveredCsv, undeliveredRows } from "../src/server/services/exports";
import { clickFirstText, csvOf, et, importList, makeWorld, PASSWORD, settle, startCampaign, type World } from "./helpers";

// Plan item F: the undelivered report and the outcomes CSV.
describe("exports and the undelivered report", () => {
  let w: World;
  let app: FastifyInstance;
  const call = (method: string, url: string, token?: string) => app.inject({ method: method as any, url, headers: token ? { authorization: `Bearer ${token}` } : {} });

  beforeAll(async () => {
    w = await makeWorld();
    app = await buildServer(w.ctx);
    // The simulator fails every 555 number, like a dead line would.
    const listId = await importList(w, "L", csvOf([["Dead Line", "1 X St", "555-555-0190"], ["Fine Owner", "2 X St", "555-300-0099"]]));
    await startCampaign(w, "C", [listId], [w.ana]);
    await clickFirstText(w, w.ana);
    await clickFirstText(w, w.ana);
    await settle();
  });
  afterAll(async () => {
    await app.close();
    await w.close();
  });

  it("lists every undelivered text with who it was for and the error in plain words", async () => {
    const rows = await undeliveredRows(w.db, et(8, 0), et(8, 23));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ to: "+15555550190", contact: "Dead Line", address: "1 X St, York", code: "40001", meaning: "Landline or cannot receive texts" });
    const csv = await undeliveredCsv(w.db, et(8, 0), et(8, 23));
    expect(csv.split("\r\n")).toHaveLength(2);
    expect(csv).toContain("+15555550190");
    expect(csv.split("\r\n")[0]).toContain("Meaning");
  });

  it("the outcomes CSV has one row per phone, with the phone's own status", async () => {
    const csv = await contactsCsv(w.db, w.admin, {});
    const lines = csv.split("\r\n");
    expect(lines[0]).toContain('"Phone status"');
    expect(lines.find((l) => l.includes("+15555550190"))).toContain('"failed"');
    expect(lines.find((l) => l.includes("+15553000099"))).toContain('"active"');
    expect(lines.find((l) => l.includes("Fine Owner"))).toContain('"No Response"');
    expect(await contactsCsv(w.db, w.admin, { status: "failed_text" })).toContain("Dead Line");
    expect(await contactsCsv(w.db, w.admin, { status: "failed_text" })).not.toContain("Fine Owner");
  });

  it("the files are admin-only over HTTP, and the end-of-day email counts undelivered texts", async () => {
    const admin = (await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "lee@test.local", password: PASSWORD } })).json().token;
    const agent = (await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "ana@test.local", password: PASSWORD } })).json().token;
    const c = await call("GET", "/api/export/contacts.csv?status=failed_text", admin);
    expect(c.statusCode).toBe(200);
    expect(c.headers["content-type"]).toContain("text/csv");
    expect(c.body).toContain("Dead Line");
    expect((await call("GET", "/api/export/contacts.csv", agent)).statusCode).toBe(403);
    const u = await call("GET", "/api/export/undelivered.csv?from=2026-12-08&to=2026-12-08", admin);
    expect(u.statusCode).toBe(200);
    expect(u.body).toContain("40001");
    expect((await call("GET", "/api/analytics/undelivered?from=2026-12-08&to=2026-12-08", admin)).json()).toHaveLength(1);
    const mail = await dailyEmail(w.ctx);
    expect(mail.text).toContain("Undelivered today: 1");
    expect(mail.text).toContain("1 × Landline or cannot receive texts");
  });
});
