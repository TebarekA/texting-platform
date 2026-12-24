import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server/app";
import { campaignTargets, followups, messages, optOuts, owners, phones, users } from "../src/server/db/schema";
import { handOffLead, waitingLeadsCsv } from "../src/server/services/crm";
import { removeSamples, SAMPLE_SOURCE, seedSamples } from "../src/server/services/samples";
import { nextFirstText, nextNoResponseFollowup, sendText } from "../src/server/services/send";
import { config } from "../src/server/config";
import { clearSimulated } from "../src/server/services/sim";
import { changeStatus, excludeContact, markOptedOut, setCheckbox } from "../src/server/services/status";
import { getTasks } from "../src/server/services/tasks";
import type { TelnyxClient } from "../src/server/telnyx/types";
import { clickFirstText, csvOf, importList, inbound, makeWorld, owner, ownerByPhone, PASSWORD, settle, startCampaign, type World } from "./helpers";

describe("sample contacts and Reset test values", () => {
  let w: World;
  let app: FastifyInstance;
  let admin = "";
  let agent = "";
  let practised = 0;
  let c1 = 0;
  let c2 = 0;
  const call = (method: string, url: string, token?: string, payload?: unknown) =>
    app.inject({ method: method as any, url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: payload as any });
  const sample = async (va: { id: number }, first: string) => {
    const [o] = await w.db
      .select()
      .from(owners)
      .where(and(eq(owners.assignedUserId, va.id), eq(owners.source, SAMPLE_SOURCE), eq(owners.firstName, first)));
    return o;
  };
  const counts = async (va: { id: number; name: string; firstName: string | null; role: "admin" | "agent" }) => {
    const t = await getTasks(w.ctx, va);
    return [t.replies.length, t.followupsDue.length, t.missingStatuses.length, t.noResponseFollowups.count];
  };

  beforeAll(async () => {
    w = await makeWorld();
    app = await buildServer(w.ctx);
    admin = (await call("POST", "/api/auth/login", undefined, { email: "lee@test.local", password: PASSWORD })).json().token;
    agent = (await call("POST", "/api/auth/login", undefined, { email: "ana@test.local", password: PASSWORD })).json().token;
    // A practice list in two campaigns and one first text sent: a reset must put it back, queued once only.
    const listId = await importList(w, "Practice", csvOf([["Pat Practice", "1 P St", "555-300-0081"], ["Quinn Practice", "2 P St", "555-300-0082"]]));
    c1 = (await startCampaign(w, "C1", [listId], [w.ana])).id;
    c2 = (await startCampaign(w, "C2", [listId], [w.ana])).id;
    practised = (await clickFirstText(w, w.ana, c1)).ownerId;
    await settle();
  });
  afterAll(async () => {
    await app.close();
    await w.close();
  });

  it("one click on Reset test values fills the four lists for every VA", async () => {
    expect((await call("POST", "/api/sim/reset", agent)).statusCode).toBe(403);
    const r = await call("POST", "/api/sim/reset", admin);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ samples: 24, people: 2, contactsReset: 1 });
    for (const va of [w.ana, w.ben]) {
      const t = await getTasks(w.ctx, va);
      expect(t.replies.map((x) => x.name)).toEqual(["James Porter (sample)", "Linda Brooks (sample)", "Robert Hayes (sample)", "Maria Keller (sample)"]);
      expect(t.replies[0].checkboxes).toBe(2);
      expect(t.followupsDue.map((f) => [f.name, f.followupNumber])).toEqual([
        ["Daniel Reyes (sample)", 1],
        ["Susan Clark (sample)", 2],
      ]);
      expect(t.missingStatuses.map((x) => x.name)).toEqual(["Karen Mitchell (sample)", "Thomas Reed (sample)", "Angela Foster (sample)"]);
      expect(t.noResponseFollowups.count).toBe(3);
      // Seeded texts are not "Last sent" by anyone.
      expect(t.last).toEqual([]);
    }
    // The practised contact is back to not texted, queued in its first campaign only.
    expect((await owner(w, practised)).status).toBe("new");
    const targets = await w.db.select().from(campaignTargets).where(eq(campaignTargets.ownerId, practised));
    expect(targets.map((t) => [t.campaignId, t.state]).sort()).toEqual([
      [c1, "pending"],
      [c2, "suppressed"],
    ]);
    // Numbers nobody can have, handed out from 555-100-0001 up.
    const nums = (await w.db.select({ phone: phones.phone }).from(phones).where(like(phones.phone, "+1555100%"))).map((p) => p.phone).sort();
    expect(nums).toHaveLength(24);
    expect(nums[0]).toBe("+15551000001");
  });

  it("a simulated reply from a sample number lands on the sample", async () => {
    const maria = await sample(w.ana, "Maria");
    await inbound(w, "+15551000001", "Hello? Still here.");
    await settle();
    expect((await owner(w, maria.id)).unanswered).toBe(true);
    const msgs = await w.db.select().from(messages).where(eq(messages.ownerId, maria.id));
    expect(msgs.filter((m) => m.direction === "inbound").map((m) => m.text)).toEqual(["Who is this? How did you get my number?", "Hello? Still here."]);
  });

  it("whatever was done to the samples, a reset starts them over", async () => {
    const cfg = await w.ctx.settings.get();
    const [maria, james, robert, linda, daniel, karen] = await Promise.all(["Maria", "James", "Robert", "Linda", "Daniel", "Karen"].map((f) => sample(w.ana, f)));
    await sendText(w.ctx, w.ana, { ownerId: maria.id, kind: "quick_reply", text: "Hi Maria, this is Ana. I work with a small local group that buys homes." });
    const [due] = await w.db.select().from(followups).where(and(eq(followups.ownerId, daniel.id), eq(followups.kind, "conversation")));
    await sendText(w.ctx, w.ana, { ownerId: daniel.id, kind: "conversation_followup", text: "Hi Daniel, just checking you saw my question.", followupId: due.id });
    await changeStatus(w.db, karen.id, "not_interested", { by: "Ana", source: "agent" });
    expect((await setCheckbox(w.db, cfg, james.id, "motivation", true, "Ana")).becameLead).toBe(true);
    await markOptedOut(w.db, linda.id, "Ana", "agent", "asked to stop");
    await excludeContact(w.db, robert.id, "wrong_number", "Ana", "agent");
    const { next } = await nextNoResponseFollowup(w.ctx, w.ana);
    expect(next?.name).toBe("Brian Walsh (sample)");
    await sendText(w.ctx, w.ana, { ownerId: next!.ownerId, kind: "no_response_followup", text: next!.text, templateId: next!.template!.id, followupId: next!.followupId });
    await settle();
    expect((await owner(w, maria.id)).unanswered).toBe(false);
    expect((await owner(w, daniel.id)).status).toBe("followup");
    expect((await owner(w, karen.id)).status).toBe("not_interested");
    expect((await owner(w, james.id)).status).toBe("lead");
    expect((await owner(w, linda.id)).status).toBe("opted_out");
    expect((await owner(w, robert.id)).status).toBe("excluded_wrong_number");
    expect((await owner(w, next!.ownerId)).status).toBe("no_response");
    // Maria, answered and unjudged, has moved to Missing statuses; Linda and Robert are closed.
    expect(await counts(w.ana)).toEqual([1, 1, 3, 2]);
    expect(await w.db.select().from(optOuts).where(like(optOuts.phone, "+1555100%"))).toHaveLength(1);

    const r = await call("POST", "/api/sim/reset", admin);
    expect(r.json()).toMatchObject({ samples: 24, people: 2 });
    expect(await counts(w.ana)).toEqual([4, 2, 3, 3]);
    expect(await counts(w.ben)).toEqual([4, 2, 3, 3]);
    expect(await w.db.select().from(optOuts).where(like(optOuts.phone, "+1555100%"))).toHaveLength(0);
    expect(await w.db.select().from(owners).where(eq(owners.source, SAMPLE_SOURCE))).toHaveLength(24);
    const fresh = await sample(w.ana, "Maria");
    expect(fresh.id).not.toBe(maria.id);
    expect((await w.db.select().from(messages).where(eq(messages.ownerId, fresh.id))).map((m) => m.direction)).toEqual(["outbound", "inbound"]);
  });

  it("samples never go live and never leave for the CRM", async () => {
    const cfg = await w.ctx.settings.get();
    const maria = await sample(w.ana, "Maria");
    const liveCtx = { ...w.ctx, telnyx: async () => ({ mode: "live" }) as unknown as TelnyxClient };
    await expect(sendText(liveCtx, w.ana, { ownerId: maria.id, kind: "quick_reply", text: "Hi Maria" })).rejects.toThrow("Practice contacts are for Simulation only");
    const james = await sample(w.ana, "James");
    expect((await setCheckbox(w.db, cfg, james.id, "motivation", true, "Ana")).becameLead).toBe(true);
    let posted = 0;
    const fetcher = (async () => {
      posted++;
      return { ok: true } as Response;
    }) as unknown as typeof fetch;
    expect(await handOffLead(w.db, { ...cfg, crmEnabled: true, crmWebhookUrl: "https://example.invalid/hook" }, james.id, fetcher)).toBe("waiting");
    expect(posted).toBe(0);
    expect(await waitingLeadsCsv(w.db)).not.toContain("(sample)");
  });

  it("Clear simulated history removes the samples and the simulator's unknown numbers", async () => {
    await inbound(w, "+15553009999", "who is this");
    await settle();
    expect((await ownerByPhone(w, "+15553009999")).source).toBe("unknown");
    const r = await clearSimulated(w.db);
    expect(r.samples).toBe(24);
    expect(await w.db.select().from(owners).where(eq(owners.source, SAMPLE_SOURCE))).toHaveLength(0);
    expect(await w.db.select().from(owners).where(eq(owners.source, "unknown"))).toHaveLength(0);
    expect(await w.db.select().from(phones).where(eq(phones.phone, "+15553009999"))).toHaveLength(0);
  });

  it("with no VA login, the admin who clicks gets the set", async () => {
    await w.db.update(users).set({ active: false }).where(eq(users.role, "agent"));
    expect(await seedSamples(w.db, await w.ctx.settings.get(), w.admin)).toEqual({ samples: 12, people: 1 });
    const t = await getTasks(w.ctx, w.admin);
    expect(t.replies.filter((x) => x.name.endsWith("(sample)")).map((x) => x.assignedUserId)).toEqual([w.admin.id, w.admin.id, w.admin.id, w.admin.id]);
    expect(await removeSamples(w.db)).toBe(12);
    await w.db.update(users).set({ active: true }).where(eq(users.role, "agent"));
  });

  it("Reset test values works in Testing and is refused in Live", async () => {
    await w.ctx.settings.update({ activation: "testing" });
    expect((await call("POST", "/api/sim/reset", admin)).statusCode).toBe(200);
    await w.ctx.settings.update({ activation: "live" });
    const r = await call("POST", "/api/sim/reset", admin);
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("Not in Live");
    await w.ctx.settings.update({ activation: "simulation" });
  });

  it("samples stay across switches and hide in Live; Testing texts test phones only, Live any number", async () => {
    expect((await call("POST", "/api/sim/reset", admin)).json().samples).toBe(24);
    const liveBefore = w.ctx.live;
    const phonesBefore = [...config.testPhones];
    w.ctx.live = {} as any;
    config.testPhones.splice(0, config.testPhones.length, "+15555550199");
    try {
      const r = await call("PUT", "/api/settings", admin, { activation: "testing" });
      expect(r.statusCode).toBe(200);
      expect(r.json().activation).toBe("testing");
      // Practice data is kept: it shows in Testing and hides in Live.
      expect(await w.db.select().from(owners).where(eq(owners.source, SAMPLE_SOURCE))).toHaveLength(24);
      expect(await counts(w.ana)).toEqual([4, 2, 3, 3]);
      expect((await call("GET", "/api/health")).json()).toMatchObject({ activation: "testing", testPhonesOnly: true });
      // The practised contact's phone is not a test phone: blocked in Testing, allowed in Live.
      const liveCtx = { ...w.ctx, telnyx: async () => ({ mode: "live" }) as unknown as TelnyxClient };
      expect((await nextFirstText(liveCtx, w.ana, c1)).blockers).toContain("Only test phones can be texted");
      expect((await call("PUT", "/api/settings", admin, { activation: "live" })).json().activation).toBe("live");
      expect((await call("GET", "/api/health")).json()).toMatchObject({ activation: "live", testPhonesOnly: false });
      expect((await nextFirstText(liveCtx, w.ana, c1)).blockers).not.toContain("Only test phones can be texted");
      expect(await counts(w.ana)).toEqual([0, 0, 0, 0]);
      expect((await call("GET", "/api/templates", admin)).json().some((t: any) => t.simOnly)).toBe(false);
      expect((await call("POST", "/api/sim/reset", admin)).json().error).toBe("Not in Live");
    } finally {
      await w.ctx.settings.update({ activation: "simulation" });
      w.ctx.live = liveBefore;
      config.testPhones.splice(0, config.testPhones.length, ...phonesBefore);
    }
  });

  it("switching to Testing or Live points the platform profile's webhook at this server, or is refused", async () => {
    const cfg = await w.ctx.settings.get();
    const liveBefore = w.ctx.live;
    const phonesBefore = [...config.testPhones];
    const calls: [string, string][] = [];
    let webhookUrl: string | null = "https://old-tunnel.trycloudflare.com/webhooks/telnyx";
    const fake = {
      setProfileWebhook: async (id: string, url: string) => {
        calls.push([id, url]);
        webhookUrl = url;
        return { id, name: "Platform test", webhookUrl: url };
      },
      listProfiles: async () => [
        { id: cfg.platformProfileIds[0], name: "Platform test", webhookUrl },
        { id: "other", name: "SMS", webhookUrl: "https://webhooks.previous_tool.io/x" },
      ],
    };
    w.ctx.live = fake as any;
    config.testPhones.splice(0, config.testPhones.length, "+15555550199");
    process.env.PUBLIC_URL = "https://app.test/";
    try {
      const before = (await call("GET", "/api/server", admin)).json();
      expect(before.publicUrl).toBe("https://app.test");
      expect(before.webhooks).toEqual([{ id: cfg.platformProfileIds[0], name: "Platform test", webhookUrl: "https://old-tunnel.trycloudflare.com/webhooks/telnyx", ok: false }]);
      expect((await call("PUT", "/api/settings", admin, { activation: "testing" })).json().activation).toBe("testing");
      expect(calls).toEqual([[cfg.platformProfileIds[0], "https://app.test/webhooks/telnyx"]]);
      expect((await call("GET", "/api/server", admin)).json().webhooks[0].ok).toBe(true);
      // Telnyx refuses: the switch is refused with it, nothing changes.
      fake.setProfileWebhook = async () => {
        throw new Error("Telnyx 401: bad key");
      };
      const r = await call("PUT", "/api/settings", admin, { activation: "live" });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toContain("Telnyx 401");
      expect((await call("GET", "/api/settings", admin)).json().activation).toBe("testing");
    } finally {
      delete process.env.PUBLIC_URL;
      await w.ctx.settings.update({ activation: "simulation" });
      w.ctx.live = liveBefore;
      config.testPhones.splice(0, config.testPhones.length, ...phonesBefore);
    }
  });
});
