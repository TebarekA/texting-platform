import type { FastifyPluginAsync } from "fastify";
import { desc, eq } from "drizzle-orm";
import type { AppContext } from "../app";
import { audit, errorText, fail } from "../app";
import { config } from "../config";
import { auditLog, events, owners, users } from "../db/schema";
import { applyCallForwarding, listNumbers, setNumberEnabled, syncNumbers } from "../services/numbers";
import { summarizeEvent } from "../services/events";
import { validateSettingsPatch } from "../services/rules";
import { checkTemplate, createTemplate, importTemplates, templateHistory, updateTemplate } from "../services/templates";
import { commitImport, deleteList, headerSignature, ImportCancelled, importHistory, listLists, previewImport } from "../services/import";
import { finishImportJob, requestImportCancel, startImportJob, updateImportJob } from "../services/importJobs";
import { addListsToCampaign, createCampaign, deleteCampaign, listCampaigns, updateCampaign } from "../services/campaigns";
import { reassign, resetContact } from "../services/contacts";
import { changeStatus } from "../services/status";
import { clearSimulated, resetTestValues } from "../services/sim";
import { hidePractice } from "../services/practice";
import { optOutSummary } from "../services/optouts";
import { dailyEmail, weeklyEmail } from "../services/emails";
import { contactsCsv, undeliveredCsv, undeliveredRows } from "../services/exports";
import { bounds, defaultRange } from "../services/analytics";
import { flushWaitingLeads, waitingLeadsCsv } from "../services/crm";
import { pendingPerAgent } from "../services/tasks";
import { formatPhone, normalizePhone } from "../../shared/phone";
import { can, type PermissionKey } from "../../shared/permissions";
import type { AuditRow, EventRow, ImportMapping, Role, SettingsShape, TeamMember } from "../../shared/types";

declare module "fastify" {
  interface FastifyContextConfig {
    // Role control: the switch (or any one of several) that opens a route to a VA login. None = admins only.
    access?: PermissionKey | PermissionKey[];
  }
}

// Admin screens: settings, numbers, users, templates, import, campaigns, oversight. A route here is for admins
// unless it names an access; a VA login with that switch on (Settings → Role control) may then use it too.
export const adminRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  app.addHook("preHandler", async (req, reply) => {
    if (req.actor?.role === "admin") return;
    const access = req.routeOptions.config?.access;
    const keys = access ? [access].flat() : [];
    if (keys.some((k) => can(req.actor, k))) return;
    return reply.code(403).send({ error: keys.length ? "Your login does not have this access" : "Admins only" });
  });
  const cfg = () => ctx.settings.get();

  // ---- settings ----

  app.get("/settings", async () => cfg());

  app.put<{ Body: Partial<SettingsShape> }>("/settings", async (req, reply) => {
    const patch = req.body ?? {};
    const current = await cfg();
    try {
      if (patch.callForwardTo !== undefined) patch.callForwardTo = patch.callForwardTo.trim() ? (normalizePhone(patch.callForwardTo) ?? patch.callForwardTo) : "";
      const errors = validateSettingsPatch(patch, current);
      if (errors.length) throw new Error(errors.join(". "));
      // Testing and Live send real texts, so they need a Telnyx key; Testing also needs phones to send to.
      if (patch.activation && patch.activation !== "simulation" && !ctx.live) throw new Error("No Telnyx API key on this server");
      if (patch.activation === "testing" && !config.testPhones.length) throw new Error("No test phones on this server (TEST_PHONES)");
      // Replies and delivery receipts reach this server only if Telnyx has its address: every switch to Testing or
      // Live points the platform's own profile(s) at it. the previous tool's profile is not on that list and is never touched.
      // If Telnyx refuses, the switch is refused with it.
      const webhooks: { profileId: string; url: string }[] = [];
      if (patch.activation && patch.activation !== "simulation" && ctx.live && config.publicUrl) {
        const url = `${config.publicUrl}/webhooks/telnyx`;
        for (const profileId of patch.platformProfileIds ?? current.platformProfileIds) {
          await ctx.live.setProfileWebhook(profileId, url);
          webhooks.push({ profileId, url });
        }
      }
      // Call forwarding: applied through Telnyx to every number that can send, as the admin saves it.
      let forwarding: { applied: number; failed: string[] } | null = null;
      if (patch.callForwardTo !== undefined && patch.callForwardTo !== current.callForwardTo && ctx.live) {
        forwarding = await applyCallForwarding(ctx.db, ctx.live, patch.callForwardTo || null);
        if (forwarding.failed.length) throw new Error(`Telnyx refused call forwarding on ${forwarding.failed.map(formatPhone).join(", ")}`);
      }
      // Practice data (samples, practice lists, practice wording) stays; it is hidden in Live and shows again in Simulation or Testing.
      const s = await ctx.settings.update(patch);
      await audit(ctx, req, "settings.update", { keys: Object.keys(patch), ...(webhooks.length ? { webhooks } : {}), ...(forwarding ? { forwarding } : {}) });
      if (patch.crmEnabled === true && s.crmWebhookUrl) void flushWaitingLeads(ctx);
      return s;
    } catch (e) {
      return fail(reply, e);
    }
  });

  // ---- numbers ----

  app.get("/numbers", async () => listNumbers(ctx.db, await cfg()));

  app.post("/numbers/sync", async (req, reply) => {
    try {
      const result = await syncNumbers(ctx.db, await ctx.telnyx(), await cfg());
      await audit(ctx, req, "numbers.sync", result);
      return result;
    } catch (e) {
      return fail(reply, e, 502);
    }
  });

  app.patch<{ Params: { id: string }; Body: { enabled: boolean } }>("/numbers/:id", async (req, reply) => {
    try {
      await setNumberEnabled(ctx.db, req.params.id, Boolean(req.body?.enabled), req.actor.name);
      const s = await cfg();
      if (Boolean(req.body?.enabled) && s.callForwardTo && ctx.live) await applyCallForwarding(ctx.db, ctx.live, s.callForwardTo, [req.params.id]);
      await audit(ctx, req, "numbers.enabled", { id: req.params.id, enabled: Boolean(req.body?.enabled) });
      return { ok: true };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // ---- logs ----

  app.get<{ Querystring: { limit?: string } }>("/events", async (req): Promise<EventRow[]> => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 50)));
    const rows = await ctx.db.select().from(events).orderBy(desc(events.id)).limit(limit);
    return rows.map((r) => ({
      id: r.id,
      telnyxEventId: r.telnyxEventId,
      eventType: r.eventType,
      simulated: r.simulated,
      signatureValid: r.signatureValid,
      processed: r.processed,
      error: r.error,
      receivedAt: r.receivedAt.toISOString(),
      summary: summarizeEvent(r.payload as any),
    }));
  });

  app.get<{ Querystring: { limit?: string } }>("/audit", async (req): Promise<AuditRow[]> => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
    const rows = await ctx.db.select().from(auditLog).orderBy(desc(auditLog.id)).limit(limit);
    return rows.map((r) => ({ id: r.id, at: r.at.toISOString(), user: r.userName, action: r.action, detail: r.detail }));
  });

  // ---- users ----

  app.get("/users", async () => ctx.auth.listUsers());

  app.post<{ Body: { email: string; password: string; firstName: string; lastName?: string; role: Role; shiftStart?: number; shiftEnd?: number } }>("/users", async (req, reply) => {
    try {
      const u = await ctx.auth.createUser(req.body);
      await audit(ctx, req, "user.create", { id: u.id, email: u.email, role: u.role });
      return u;
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.patch<{ Params: { id: string }; Body: { firstName?: string; role?: Role; shiftStart?: number; shiftEnd?: number; active?: boolean; password?: string; permissions?: Partial<Record<PermissionKey, boolean>> } }>("/users/:id", async (req, reply) => {
    try {
      const u = await ctx.auth.updateUser(Number(req.params.id), req.body ?? {});
      await audit(ctx, req, "user.update", {
        id: u.id,
        keys: Object.keys(req.body ?? {}).filter((k) => k !== "password"),
        passwordChanged: req.body?.password !== undefined,
        ...(req.body?.permissions ? { permissions: req.body.permissions } : {}),
      });
      return u;
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.get("/oversight", async () => pendingPerAgent(ctx));

  // The logins as the pickers and filters need them (move contacts to, a campaign's VAs): names only.
  app.get("/team", { config: { access: ["campaigns", "viewAll", "reassign"] } }, async (): Promise<TeamMember[]> => {
    const rows = await ctx.db.select({ id: users.id, name: users.name, firstName: users.firstName, role: users.role, active: users.active }).from(users).orderBy(users.id);
    return rows.map((u) => ({ id: u.id, name: u.name, firstName: u.firstName, role: u.role === "admin" ? "admin" : "agent", active: u.active }));
  });

  // ---- templates ----

  app.post<{ Body: { body: string; kind?: string } }>("/templates/check", { config: { access: "templates" } }, async (req) => checkTemplate(String(req.body?.body ?? ""), req.body?.kind || "first_text", await cfg()));

  app.post<{ Body: { name: string; kind: string; body: string; scriptStep?: string | null; simOnly?: boolean } }>("/templates", { config: { access: "templates" } }, async (req, reply) => {
    try {
      const t = await createTemplate(ctx.db, req.body, await cfg(), req.actor.name);
      await audit(ctx, req, "template.create", { id: t.id, name: t.name, kind: t.kind });
      return t;
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.put<{ Params: { id: string }; Body: { name?: string; body?: string; active?: boolean; scriptStep?: string | null; simOnly?: boolean } }>("/templates/:id", { config: { access: "templates" } }, async (req, reply) => {
    try {
      const t = await updateTemplate(ctx.db, Number(req.params.id), req.body ?? {}, await cfg(), req.actor.name);
      await audit(ctx, req, "template.update", { id: t.id, version: t.version, keys: Object.keys(req.body ?? {}) });
      return t;
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.get<{ Params: { id: string } }>("/templates/:id/history", { config: { access: "templates" } }, async (req) => templateHistory(ctx.db, Number(req.params.id)));

  // Pasted templates (the previous tool's wording, or any): real wording, one per line or paragraph.
  app.post<{ Body: { kind?: string; text?: string } }>("/templates/import", { config: { access: "templates" } }, async (req, reply) => {
    try {
      const r = await importTemplates(ctx.db, String(req.body?.kind || "first_text"), String(req.body?.text ?? ""), await cfg(), req.actor.name);
      await audit(ctx, req, "template.import", { kind: req.body?.kind, added: r.added, skipped: r.skipped.length });
      return r;
    } catch (e) {
      return fail(reply, e);
    }
  });

  // ---- import and lists ----

  app.post<{ Body: { csv: string; mapping?: ImportMapping } }>("/import/preview", { config: { access: "import" } }, async (req, reply) => {
    const csv = req.body?.csv;
    if (typeof csv !== "string" || !csv.trim()) return reply.code(400).send({ error: "No CSV" });
    try {
      return await previewImport(ctx.db, csv, req.body.mapping, (await cfg()).importMappings);
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post<{ Body: { csv: string; mapping: ImportMapping; name: string; file?: string } }>("/import/commit", { config: { access: "import" } }, async (req, reply) => {
    const { csv, mapping, name, file } = req.body ?? ({} as any);
    try {
      if (typeof csv !== "string" || !csv.trim()) throw new Error("No CSV");
      if (!mapping?.phones?.length) throw new Error("Choose at least one phone column");
      if (!name?.trim()) throw new Error("Name the list");
      // One import at a time; every screen can watch it, and whoever may import can cancel it.
      const job = startImportJob(name.trim(), req.actor.name);
      try {
        const r = await commitImport(ctx.db, csv, mapping, name.trim(), req.actor.name, file ?? null, {
          progress: (phase, done, total) => updateImportJob(job, phase, done, total),
          cancelled: () => job.cancelRequested,
        });
        finishImportJob(job, "done", `${r.summary.newContacts} new contacts`);
        const s = await cfg();
        await ctx.settings.update({ importMappings: { ...s.importMappings, [headerSignature(r.headers)]: mapping } });
        await audit(ctx, req, "import.commit", { listId: r.listId, name: name.trim(), summary: { ...r.summary, details: undefined } });
        return { listId: r.listId, summary: r.summary };
      } catch (e) {
        finishImportJob(job, e instanceof ImportCancelled ? "cancelled" : "failed", errorText(e));
        throw e;
      }
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post("/import/cancel", { config: { access: "import" } }, async (req) => {
    const ok = requestImportCancel();
    if (ok) await audit(ctx, req, "import.cancel");
    return { ok };
  });

  // previous tool history: contacts already texted there, and its opt-outs. Run once, after testing.
  app.post<{ Body: { csv: string; mapping: ImportMapping; name: string; statusColumn?: string } }>("/import/history", async (req, reply) => {
    const { csv, mapping, name, statusColumn } = req.body ?? ({} as any);
    try {
      if (typeof csv !== "string" || !csv.trim()) throw new Error("No CSV");
      if (!mapping?.phones?.length) throw new Error("Choose at least one phone column");
      const r = await importHistory(ctx.db, csv, mapping, name?.trim() || "previous tool history", req.actor.name, statusColumn);
      await audit(ctx, req, "import.history", r);
      return r;
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.get("/lists", { config: { access: ["import", "campaigns", "viewAll"] } }, async () => {
    const rows = await listLists(ctx.db);
    return hidePractice(await cfg()) ? rows.filter((l) => !l.practice) : rows;
  });

  app.delete<{ Params: { id: string } }>("/lists/:id", async (req, reply) => {
    try {
      const r = await deleteList(ctx.db, Number(req.params.id));
      await audit(ctx, req, "list.delete", { id: Number(req.params.id), ...r });
      return { ok: true, ...r };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // ---- campaigns ----

  app.get("/campaigns", { config: { access: ["campaigns", "viewAll"] } }, async () => {
    const s = await cfg();
    const rows = await listCampaigns(ctx.db, s);
    return hidePractice(s) ? rows.filter((c) => !c.practice) : rows;
  });

  app.post<{ Body: { name: string; listIds: number[]; templateIds: number[]; agentIds: number[]; dailyTarget?: number; areaCode?: string; repeat?: boolean } }>("/campaigns", { config: { access: "campaigns" } }, async (req, reply) => {
    try {
      if (req.actor.role !== "admin" && (req.body as { restrictions?: unknown })?.restrictions != null) throw new Error("Only an admin sets a campaign's restrictions");
      const row = await createCampaign(ctx.db, { ...req.body, createdBy: req.actor.name }, await cfg());
      await audit(ctx, req, "campaign.create", { id: row.id, name: row.name, total: row.total, pending: row.pending });
      return row;
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.patch<{ Params: { id: string }; Body: Record<string, unknown> }>("/campaigns/:id", { config: { access: "campaigns" } }, async (req, reply) => {
    try {
      // The Campaigns switch covers running a campaign. Its restrictions are rules, and rules stay with admins.
      if (req.actor.role !== "admin" && req.body && "restrictions" in req.body) throw new Error("Only an admin sets a campaign's restrictions");
      const row = await updateCampaign(ctx.db, Number(req.params.id), req.body as any, await cfg());
      await audit(ctx, req, "campaign.update", { id: row.id, keys: Object.keys(req.body ?? {}) });
      return row;
    } catch (e) {
      return fail(reply, e);
    }
  });

  // A running campaign can take more lists.
  app.post<{ Params: { id: string }; Body: { listIds: number[] } }>("/campaigns/:id/lists", { config: { access: "campaigns" } }, async (req, reply) => {
    try {
      const row = await addListsToCampaign(ctx.db, Number(req.params.id), (req.body?.listIds ?? []).map(Number), await cfg());
      await audit(ctx, req, "campaign.lists", { id: row.id, listIds: req.body?.listIds });
      return row;
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.delete<{ Params: { id: string } }>("/campaigns/:id", async (req, reply) => {
    try {
      await deleteCampaign(ctx.db, Number(req.params.id));
      await audit(ctx, req, "campaign.delete", { id: Number(req.params.id) });
      return { ok: true };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // ---- contact actions beyond a VA's own texting ----

  // Without "All conversations", a VA with "Move contacts" moves only the contacts she can see.
  app.post<{ Body: { ids: number[]; userId: number | null } }>("/contacts/reassign", { config: { access: "reassign" } }, async (req, reply) => {
    try {
      const n = await reassign(ctx.db, (req.body?.ids ?? []).map(Number), req.body?.userId ?? null, req.actor);
      await audit(ctx, req, "contact.reassign", { count: n, userId: req.body?.userId ?? null });
      return { ok: true, count: n };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // Opted Out is reversed here only, with a reason that is kept (rule S4).
  app.post<{ Params: { id: string }; Body: { reason: string } }>("/contacts/:id/reverse-opt-out", async (req, reply) => {
    try {
      const id = Number(req.params.id);
      const [o] = await ctx.db.select({ status: owners.status, lastInboundAt: owners.lastInboundAt }).from(owners).where(eq(owners.id, id));
      if (!o) throw new Error("Contact not found");
      if (o.status !== "opted_out") throw new Error("Contact is not opted out");
      await changeStatus(ctx.db, id, o.lastInboundAt ? "no_status" : "new", { by: req.actor.name, source: "admin", reason: String(req.body?.reason ?? "") });
      await audit(ctx, req, "contact.reverse_opt_out", { id, reason: req.body?.reason });
      return { ok: true };
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post<{ Params: { id: string } }>("/contacts/:id/reset", async (req, reply) => {
    try {
      const r = await resetContact(ctx.db, Number(req.params.id));
      await audit(ctx, req, "contact.reset", { id: Number(req.params.id), ...r });
      return { ok: true, ...r };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // ---- opt-outs, hand-off, emails ----

  app.get("/optouts", async () => optOutSummary(ctx.db));

  app.get("/crm/waiting.csv", async (_req, reply) => {
    reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", 'attachment; filename="waiting-for-crm.csv"');
    return waitingLeadsCsv(ctx.db);
  });

  app.post("/crm/flush", async (req) => {
    const r = await flushWaitingLeads(ctx);
    await audit(ctx, req, "crm.flush", r);
    return r;
  });

  app.get("/emails/weekly", async () => weeklyEmail(ctx));
  app.get("/emails/daily", async () => dailyEmail(ctx));

  // ---- exports and the undelivered report ----

  const rangeOf = async (q: { from?: string; to?: string }) => {
    const s = await cfg();
    const def = defaultRange(s.timeZone);
    return bounds({ from: q.from || def.from, to: q.to || def.to }, s.timeZone);
  };

  app.get<{ Querystring: { from?: string; to?: string } }>("/analytics/undelivered", { config: { access: "analyticsAll" } }, async (req) => {
    const { from, to } = await rangeOf(req.query ?? {});
    return undeliveredRows(ctx.db, from, to, 200, await cfg());
  });

  app.get<{ Querystring: { from?: string; to?: string } }>("/export/undelivered.csv", { config: { access: "export" } }, async (req, reply) => {
    // Every VA's undelivered texts: the file needs "Full analytics" as well as "Export CSV".
    if (!can(req.actor, "analyticsAll")) return reply.code(403).send({ error: "Your login does not have this access" });
    const { from, to } = await rangeOf(req.query ?? {});
    await audit(ctx, req, "export.undelivered", { from: from.toISOString(), to: to.toISOString() });
    reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", 'attachment; filename="undelivered.csv"');
    return undeliveredCsv(ctx.db, from, to, await cfg());
  });

  app.get<{ Querystring: { search?: string; status?: string; listId?: string; agentId?: string } }>("/export/contacts.csv", { config: { access: "export" } }, async (req, reply) => {
    const q = req.query ?? {};
    const csv = await contactsCsv(ctx.db, req.actor, { search: q.search, status: q.status, listId: q.listId ? Number(q.listId) : undefined, agentId: q.agentId ? Number(q.agentId) : undefined }, await cfg());
    await audit(ctx, req, "export.contacts", { search: q.search ?? "", status: q.status ?? "", listId: q.listId ?? "", agentId: q.agentId ?? "" });
    reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", 'attachment; filename="contacts.csv"');
    return csv;
  });

  // ---- simulation ----

  app.post("/sim/clear", async (req) => {
    const r = await clearSimulated(ctx.db);
    await audit(ctx, req, "sim.clear", r);
    return r;
  });

  // Reset test values: simulated history cleared, then fresh sample contacts for every VA (Simulation only).
  app.post("/sim/reset", async (req, reply) => {
    const s = await cfg();
    if (hidePractice(s)) return reply.code(400).send({ error: "Not in Live" });
    try {
      const r = await resetTestValues(ctx.db, s, req.actor);
      await audit(ctx, req, "sim.reset", r);
      return r;
    } catch (e) {
      return fail(reply, e);
    }
  });

  // A fake text from a phone to one of our numbers, as if Telnyx had received it.
  app.post<{ Body: { from: string; to?: string; text: string } }>("/sim/inbound", async (req, reply) => {
    const s = await cfg();
    if (s.activation !== "simulation") return reply.code(400).send({ error: "Simulation is off" });
    const from = normalizePhone(req.body?.from);
    const to = normalizePhone(req.body?.to) ?? "+15555550100";
    if (!from) return reply.code(400).send({ error: "From must be a US number" });
    const id = await ctx.sim.simulateInbound(from, to, String(req.body?.text ?? ""));
    await audit(ctx, req, "sim.inbound", { from, to });
    return { ok: true, id };
  });

  // Server facts for the Settings screen, including where Telnyx currently delivers the platform profiles' replies.
  app.get("/server", async () => {
    const s = await cfg();
    const expected = config.publicUrl ? `${config.publicUrl}/webhooks/telnyx` : null;
    let webhooks: { id: string; name: string; webhookUrl: string | null; ok: boolean }[] = [];
    if (ctx.live) {
      try {
        webhooks = (await ctx.live.listProfiles())
          .filter((p) => s.platformProfileIds.includes(p.id))
          .map((p) => ({ id: p.id, name: p.name, webhookUrl: p.webhookUrl, ok: expected != null && p.webhookUrl === expected }));
      } catch {
        webhooks = [];
      }
    }
    return { hosted: config.hosted, testPhones: config.testPhones.length, auth: ctx.auth.mode, publicUrl: config.publicUrl || null, webhooks };
  });
};
