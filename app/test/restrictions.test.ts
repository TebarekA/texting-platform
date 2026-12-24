import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server/app";
import { campaignTargets, followups } from "../src/server/db/schema";
import { createCampaign, updateCampaign } from "../src/server/services/campaigns";
import { setClock } from "../src/server/services/clock";
import { endOfDay } from "../src/server/services/followups";
import { settingsForOwner } from "../src/server/services/restrictions";
import { nextFirstText, sendText } from "../src/server/services/send";
import { setCheckbox } from "../src/server/services/status";
import { getTasks } from "../src/server/services/tasks";
import { clickFirstText, csvOf, et, firstTextTemplateIds, importList, inbound, makeWorld, owner, ownerByPhone, PASSWORD, settle, type World } from "./helpers";

// Plan item B: Settings → Restrictions holds the defaults; a campaign set to Custom carries its own values, and the
// server applies them to that campaign's texts and to the contacts it texted.
describe("per-campaign restrictions", () => {
  let w: World;
  let app: FastifyInstance;
  let admin = "";
  let plain = 0;
  let custom = 0;
  let plainId = 0;
  let customId = 0;
  const call = (method: string, url: string, token?: string, payload?: unknown) =>
    app.inject({ method: method as any, url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: payload as any });
  const cfg = () => w.ctx.settings.get();

  beforeAll(async () => {
    w = await makeWorld();
    app = await buildServer(w.ctx);
    admin = (await call("POST", "/api/auth/login", undefined, { email: "lee@test.local", password: PASSWORD })).json().token;
    const l1 = await importList(w, "Plain", csvOf([["Plain Owner", "1 P St", "555-300-0091"]]));
    const l2 = await importList(w, "Custom", csvOf([["Custom Owner", "2 P St", "555-300-0092"]]));
    const s = await cfg();
    const templateIds = await firstTextTemplateIds(w, 6);
    plain = (await createCampaign(w.db, { name: "Plain", listIds: [l1], templateIds, agentIds: [w.ana.id], createdBy: "Lee" }, s)).id;
    custom = (
      await createCampaign(
        w.db,
        {
          name: "Custom",
          listIds: [l2],
          templateIds,
          agentIds: [w.ana.id],
          createdBy: "Lee",
          restrictions: { quietHoursStart: 10, bannedWords: ["cash offer", "alpaca"], leadCheckboxes: 2, conversationFollowup2Days: 2, rehashNoResponseDays: 10 },
        },
        s,
      )
    ).id;
    plainId = (await ownerByPhone(w, "+15553000091")).id;
    customId = (await ownerByPhone(w, "+15553000092")).id;
  });
  afterAll(async () => {
    await app.close();
    await w.close();
  });

  it("a custom campaign keeps its own values; the defaults are untouched", async () => {
    const rows = (await call("GET", "/api/campaigns", admin)).json();
    expect(rows.find((r: any) => r.id === custom).restrictions).toMatchObject({ quietHoursStart: 10, leadCheckboxes: 2 });
    expect(rows.find((r: any) => r.id === plain).restrictions).toBeNull();
    expect((await cfg()).quietHoursStart).toBe(9);
  });

  it("refuses values past the legal floors, empty opt-out lists and keys that are account-wide", async () => {
    const s = await cfg();
    await expect(updateCampaign(w.db, custom, { restrictions: { quietHoursStart: 8 } }, s)).rejects.toThrow("Sending cannot start before 9:00 AM");
    await expect(updateCampaign(w.db, custom, { restrictions: { optOutLines: [] } }, s)).rejects.toThrow("Keep at least one opt-out line");
    await expect(updateCampaign(w.db, custom, { restrictions: { perNumberDailyCap: 5 } as any }, s)).rejects.toThrow("cannot be set per campaign");
    expect((await call("PATCH", `/api/campaigns/${custom}`, admin, { restrictions: { quietHoursEnd: 21 } })).statusCode).toBe(400);
  });

  it("hours: 9:30am is open for the default campaign and closed for the custom one", async () => {
    setClock(et(8, 9, 30)); // Tuesday 9:30am Eastern
    expect((await nextFirstText(w.ctx, w.ana, plain)).blockers).toEqual([]);
    const c = await nextFirstText(w.ctx, w.ana, custom);
    expect(c.blockers).toContain("Texts go out 10:00 AM to 7:00 PM Eastern");
    await expect(sendText(w.ctx, w.ana, { ownerId: customId, kind: "first_text", text: c.next!.text, templateId: c.next!.template!.id, campaignId: custom })).rejects.toThrow("10:00 AM");
    setClock(et(8, 12));
    await clickFirstText(w, w.ana, plain);
    await clickFirstText(w, w.ana, custom);
    await settle();
    expect((await owner(w, customId)).status).toBe("no_response");
  });

  it("nudge timing follows the campaign: in the custom one nudge 2 comes two sending days after nudge 1, at its 10am", async () => {
    await inbound(w, "+15553000092", "Hi there");
    await sendText(w.ctx, w.ana, { ownerId: customId, kind: "reply", text: "Hello, thanks for replying." });
    setClock(et(8, 19, 5));
    expect((await endOfDay(w.ctx)).followup).toBe(1);
    expect((await owner(w, customId)).status).toBe("followup");
    setClock(et(9, 9, 30)); // Wednesday 9:30: the custom campaign opens at 10
    expect((await getTasks(w.ctx, w.ana)).followupsDue.filter((d) => d.id === customId)).toEqual([]);
    setClock(et(9, 10, 5));
    const due = (await getTasks(w.ctx, w.ana)).followupsDue.filter((d) => d.id === customId);
    expect(due.map((d) => d.followupNumber)).toEqual([1]);
    await sendText(w.ctx, w.ana, { ownerId: customId, kind: "conversation_followup", text: "Just checking in.", followupId: due[0].followupId });
    const [n2] = await w.db.select().from(followups).where(and(eq(followups.ownerId, customId), eq(followups.number, 2)));
    expect(n2.dueAt.toISOString()).toBe(et(11, 10).toISOString()); // Friday 10am
  });

  it("banned words and the Lead threshold follow the campaign the contact is in", async () => {
    await inbound(w, "+15553000091", "Hi");
    await expect(sendText(w.ctx, w.ana, { ownerId: customId, kind: "reply", text: "Do you like alpaca?" })).rejects.toThrow("Banned word: alpaca");
    await sendText(w.ctx, w.ana, { ownerId: plainId, kind: "reply", text: "Do you like alpaca?" });
    const effCustom = await settingsForOwner(w.db, await cfg(), customId);
    expect(effCustom.leadCheckboxes).toBe(2);
    await setCheckbox(w.db, effCustom, customId, "timeline", true, "Ana");
    expect((await setCheckbox(w.db, effCustom, customId, "price", true, "Ana")).becameLead).toBe(true);
    const effPlain = await settingsForOwner(w.db, await cfg(), plainId);
    await setCheckbox(w.db, effPlain, plainId, "timeline", true, "Ana");
    expect((await setCheckbox(w.db, effPlain, plainId, "price", true, "Ana")).becameLead).toBe(false);
  });

  it("repeat gaps follow the campaign: 10 days in a custom campaign, 60 by default", async () => {
    const s = await cfg();
    const templateIds = await firstTextTemplateIds(w, 6);
    const l3 = await importList(w, "Third", csvOf([["Third Owner", "3 P St", "555-300-0093"]]));
    const c3 = await createCampaign(w.db, { name: "Third", listIds: [l3], templateIds, agentIds: [w.ana.id], createdBy: "Lee" }, s);
    setClock(et(9, 12)); // Wednesday, December 9
    await clickFirstText(w, w.ana, c3.id);
    await settle();
    const again = await createCampaign(w.db, { name: "Third again", listIds: [l3], templateIds, agentIds: [w.ana.id], createdBy: "Lee", restrictions: { rehashNoResponseDays: 10 } }, s);
    const [t] = await w.db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, again.id));
    expect(t).toMatchObject({ state: "waiting", reason: "waiting until 2026-12-19" });
    const def = await createCampaign(w.db, { name: "Third default", listIds: [l3], templateIds, agentIds: [w.ana.id], createdBy: "Lee" }, s);
    const [t2] = await w.db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, def.id));
    expect(t2).toMatchObject({ state: "waiting", reason: "waiting until 2027-02-07" });
  });

  it("back to Default drops the campaign's own values", async () => {
    const r = await call("PATCH", `/api/campaigns/${custom}`, admin, { restrictions: null });
    expect(r.statusCode).toBe(200);
    expect(r.json().restrictions).toBeNull();
    expect((await settingsForOwner(w.db, await cfg(), customId)).quietHoursStart).toBe(9);
  });
});
