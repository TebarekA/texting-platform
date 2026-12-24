import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import type { AppContext } from "../app";
import { audit, fail } from "../app";
import { owners } from "../db/schema";
import { getTasks } from "../services/tasks";
import { importStatus } from "../services/importJobs";
import { bumpPulse, currentPulse } from "../services/pulse";
import { campaignsFor, deliverToTelnyx, nextFirstText, nextNoResponseFollowup, prepareSend, skipFirstText, type Actor } from "../services/send";
import { addPhone, addProperty, getContact, listContacts, listInbox, removePhone, removeProperty, setStatusByUser, snooze, updateContact } from "../services/contacts";
import { excludeContact, markOptedOut, setCheckbox } from "../services/status";
import { decideLead } from "../services/crm";
import { settingsForOwner } from "../services/restrictions";
import { hidePractice } from "../services/practice";
import { listTemplates } from "../services/templates";
import { checkOutboundText, type TextKind } from "../services/rules";
import { buildAnalytics, defaultRange } from "../services/analytics";
import { can, seesAll } from "../../shared/permissions";
import type { ContactListItem, ContactPage, InboxQuery, SendResult, SettingsShape } from "../../shared/types";

// Inbox and Contacts come in pages of this many (Next on the screen). A request without `page` gets the first 300
// as a plain list, as before.
const PAGE_SIZE = 200;

async function paged(page: string | undefined, read: (limit: number, offset: number) => Promise<ContactListItem[]>): Promise<ContactListItem[] | ContactPage> {
  if (page == null) return read(300, 0);
  const n = Math.max(1, Math.floor(Number(page)) || 1);
  const rows = await read(PAGE_SIZE + 1, (n - 1) * PAGE_SIZE);
  return { items: rows.slice(0, PAGE_SIZE), page: n, size: PAGE_SIZE, more: rows.length > PAGE_SIZE };
}

// What every logged-in user can do: their tasks, their texts, their contacts.
export const workRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const cfg = () => ctx.settings.get();

  // The parts of the settings a VA's screens need (script steps, limits shown on screen). No secrets live in settings.
  app.get("/settings/public", async () => {
    const s = await cfg();
    const pick: Partial<SettingsShape> = {
      scriptSteps: s.scriptSteps,
      leadCheckboxes: s.leadCheckboxes,
      quietHoursStart: s.quietHoursStart,
      quietHoursEnd: s.quietHoursEnd,
      activation: s.activation,
      targetFirstTextsPerDay: s.targetFirstTextsPerDay,
      minTemplatesPerCampaign: s.minTemplatesPerCampaign,
      maxTemplatesPerCampaign: s.maxTemplatesPerCampaign,
    };
    return pick;
  });

  // My Tasks and its two click-through lists are a login's own work, for an admin too: what is assigned to them
  // and the campaigns that tick them. An admin looks at a VA's lists with ?as=<login id>.
  const own = (a: Actor): Actor => (a.role === "admin" ? { id: a.id, name: a.name, firstName: a.firstName, role: "agent" } : a);

  app.get<{ Querystring: { as?: string } }>("/tasks", async (req, reply) => {
    if (!req.query.as) return getTasks(ctx, own(req.actor));
    if (req.actor.role !== "admin") return reply.code(403).send({ error: "Admins only" });
    const u = (await ctx.auth.listUsers()).find((p) => p.id === Number(req.query.as) && p.active);
    if (!u) return reply.code(404).send({ error: "No such login" });
    return getTasks(ctx, { id: u.id, name: u.name, firstName: u.firstName, role: "agent" });
  });

  // The running import, if any: shown top right on every screen.
  app.get("/import/status", async () => importStatus());

  // What the open screens ask every few seconds: has anything changed, and is an import running. No database read.
  app.get("/pulse", async () => ({ pulse: currentPulse(), importRunning: importStatus().running }));

  // ---- click-through lists: first texts and no-response follow-ups ----

  app.get<{ Querystring: { campaignId?: string; templateId?: string } }>("/texts/next-first", async (req) =>
    nextFirstText(ctx, own(req.actor), req.query.campaignId ? Number(req.query.campaignId) : null, req.query.templateId ? Number(req.query.templateId) : null),
  );

  app.get<{ Querystring: { campaignId?: string } }>("/texts/next-followup", async (req) => nextNoResponseFollowup(ctx, own(req.actor), req.query.campaignId ? Number(req.query.campaignId) : null));

  app.get("/texts/campaigns", async (req) => (await campaignsFor(ctx.db, await cfg(), own(req.actor))).map((c) => ({ id: c.id, name: c.name, pending: c.pending, templateIds: c.templateIds })));

  // The live check under the reply box: with a contact, the rules of their campaign apply.
  app.post<{ Body: { text: string; kind: TextKind; ownerId?: number } }>("/texts/check", async (req) => {
    const s = req.body?.ownerId ? await settingsForOwner(ctx.db, await cfg(), Number(req.body.ownerId)) : await cfg();
    return checkOutboundText(String(req.body?.text ?? ""), req.body?.kind ?? "reply", s);
  });

  // One click. Logged with the user's name before anything leaves the machine: the log entry is written while
  // the send is checked and stored, and Telnyx is asked only after both. With `wantNext` (the click-through
  // lists) the answer also carries the next contact, read while Telnyx answers, so the screen needs no second
  // request.
  app.post<{
    Body: { ownerId: number; kind: TextKind; text: string; templateId?: number | null; followupId?: number | null; campaignId?: number | null; wantNext?: boolean; nextCampaignId?: number | null };
  }>("/texts/send", async (req, reply) => {
    const b = req.body ?? ({} as any);
    try {
      const [msg] = await Promise.all([
        prepareSend(ctx, req.actor, {
          ownerId: Number(b.ownerId),
          kind: b.kind,
          text: String(b.text ?? ""),
          templateId: b.templateId ?? null,
          followupId: b.followupId ?? null,
          campaignId: b.campaignId ?? null,
        }),
        audit(ctx, req, "send.click", { ownerId: b.ownerId, kind: b.kind, templateId: b.templateId ?? null, followupId: b.followupId ?? null }),
      ]);
      const following =
        b.wantNext && b.kind === "first_text"
          ? nextFirstText(ctx, own(req.actor), b.nextCampaignId ? Number(b.nextCampaignId) : null)
          : b.wantNext && b.kind === "no_response_followup"
            ? // 0 is a campaign here (contacts whose campaign no longer exists), so only "not given" means none.
              nextNoResponseFollowup(ctx, own(req.actor), b.nextCampaignId != null ? Number(b.nextCampaignId) : null)
            : null;
      // A failed look-ahead never fails the send: the screen then asks for the next contact itself.
      const [r, ahead] = await Promise.all([deliverToTelnyx(ctx, msg.id, msg), following ? following.catch(() => null) : null]);
      console.log(`[send] ${req.actor.name} ${b.kind} -> contact ${b.ownerId}: ${r.status}${r.errorCode ? ` ${r.errorCode}` : ""}`);
      // An answer to an owner changes the task lists on other open screens (an admin watching the Inbox). A
      // click-through text does not: the sender's own screen follows its own sends.
      if (b.kind === "reply" || b.kind === "conversation_followup") bumpPulse();
      const answer: SendResult = ahead ? { ...r, next: ahead.next, blockers: ahead.blockers } : r;
      return answer;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[send] ${req.actor.name} ${b.kind} -> contact ${b.ownerId} REFUSED: ${msg}`);
      await audit(ctx, req, "send.refused", { ownerId: b.ownerId, kind: b.kind, reason: msg });
      return fail(reply, e);
    }
  });

  app.post<{ Body: { ownerId: number; campaignId: number } }>("/texts/skip", async (req, reply) => {
    try {
      await skipFirstText(ctx.db, Number(req.body?.ownerId), Number(req.body?.campaignId), req.actor);
      await audit(ctx, req, "send.skip", req.body);
      return { ok: true };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // ---- inbox and contacts ----

  app.get<{ Querystring: Record<string, string> }>("/inbox", async (req) => {
    const q = req.query;
    const query: InboxQuery = {
      filter: (q.filter as InboxQuery["filter"]) || "all",
      status: q.status || undefined,
      agentId: q.agentId ? Number(q.agentId) : undefined,
      campaignId: q.campaignId ? Number(q.campaignId) : undefined,
      search: q.search || undefined,
      firstFrom: q.firstFrom || undefined,
      firstTo: q.firstTo || undefined,
      lastFrom: q.lastFrom || undefined,
      lastTo: q.lastTo || undefined,
    };
    const s = await cfg();
    return paged(q.page, (limit, offset) => listInbox(ctx.db, req.actor, query, limit, s, offset));
  });

  app.get<{ Querystring: Record<string, string> }>("/contacts", async (req) => {
    const q = {
      search: req.query.search || undefined,
      status: req.query.status || undefined,
      listId: req.query.listId ? Number(req.query.listId) : undefined,
      agentId: req.query.agentId ? Number(req.query.agentId) : undefined,
    };
    const s = await cfg();
    return paged(req.query.page, (limit, offset) => listContacts(ctx.db, req.actor, q, limit, s, offset));
  });

  app.get<{ Params: { id: string }; Querystring: { peek?: string } }>("/contacts/:id", async (req, reply) => {
    try {
      return await getContact(ctx.db, await cfg(), req.actor, Number(req.params.id), req.query.peek !== "1");
    } catch (e) {
      return fail(reply, e, 404);
    }
  });

  const contactAction = <B>(path: string, name: string, run: (id: number, body: B, req: any) => Promise<unknown>) =>
    app.post<{ Params: { id: string }; Body: B }>(`/contacts/:id/${path}`, async (req, reply) => {
      const id = Number(req.params.id);
      try {
        const [o] = await ctx.db.select({ assignedUserId: owners.assignedUserId }).from(owners).where(eq(owners.id, id));
        if (!o) throw new Error("Contact not found");
        if (!seesAll(req.actor) && o.assignedUserId != null && o.assignedUserId !== req.actor.id) throw new Error("This contact belongs to another VA");
        const extra = await run(id, (req.body ?? {}) as B, req);
        await audit(ctx, req, `contact.${name}`, { id, ...(req.body as object) });
        return { ...(extra as object), contact: await getContact(ctx.db, await cfg(), req.actor, id, false) };
      } catch (e) {
        return fail(reply, e);
      }
    });

  contactAction<{ status: string; reason?: string }>("status", "status", async (id, b, req) => setStatusByUser(ctx.db, req.actor, id, String(b.status), b.reason, await cfg()));

  contactAction<{ reason: "wrong_number" | "hostile" | "other"; note?: string }>("exclude", "exclude", (id, b, req) =>
    excludeContact(ctx.db, id, b.reason, req.actor.name, req.actor.role === "admin" ? "admin" : "agent", b.note),
  );

  // The VA read an opt-out in the owner's own words: same effect as STOP, for good.
  contactAction<{ note?: string }>("opt-out", "optout", (id, b, req) =>
    markOptedOut(ctx.db, id, req.actor.name, req.actor.role === "admin" ? "admin" : "agent", b.note?.trim() || "asked not to be texted"),
  );

  contactAction<{ box: string; ticked: boolean }>("checkbox", "checkbox", async (id, b, req) => {
    // The Lead threshold of the campaign the contact follows.
    const s = await settingsForOwner(ctx.db, await cfg(), id);
    // 3 of 4 makes a Lead; sending it is the VA's own step.
    return setCheckbox(ctx.db, s, id, String(b.box), Boolean(b.ticked), req.actor.name);
  });

  // The VA sends a contact to the CRM, or holds a Lead back, always with a reason.
  contactAction<{ decision: "send" | "hold"; reason: string; note?: string }>("lead", "lead", async (id, b, req) =>
    decideLead(ctx.db, await cfg(), id, { decision: b.decision, reason: String(b.reason ?? ""), note: b.note }, req.actor.name, req.actor.role === "admin" ? "admin" : "agent"),
  );

  contactAction<{ until: string | null }>("snooze", "snooze", (id, b, req) => snooze(ctx.db, req.actor, id, b.until ?? null));

  contactAction<{ fullName?: string; firstName?: string | null; lastName?: string | null }>("edit", "edit", (id, b, req) => updateContact(ctx.db, req.actor, id, b));

  contactAction<{ phone: string }>("phones", "phone.add", (id, b, req) => addPhone(ctx.db, req.actor, id, String(b.phone ?? "")));

  contactAction<{ phoneId: number }>("phones/remove", "phone.remove", (id, b, req) => removePhone(ctx.db, req.actor, id, Number(b.phoneId)));

  contactAction<{ address: string; city?: string; state?: string; zip?: string }>("properties", "property.add", (id, b, req) => addProperty(ctx.db, req.actor, id, b));

  contactAction<{ propertyId: number }>("properties/remove", "property.remove", (id, b, req) => removeProperty(ctx.db, req.actor, id, Number(b.propertyId)));

  // ---- read-only bits every role needs ----

  app.get<{ Querystring: { kind?: string } }>("/templates", async (req) => {
    const all = await listTemplates(ctx.db, req.query.kind || undefined);
    // Practice wording does not exist in Live.
    const rows = hidePractice(await cfg()) ? all.filter((t) => !t.simOnly) : all;
    return can(req.actor, "templates") ? rows : rows.filter((t) => t.active);
  });

  // Analytics is for admins and for a VA with "Full analytics" (Settings → Role control). The per-VA figures stay
  // with admins: a VA sees nobody's, her own included.
  app.get<{ Querystring: { from?: string; to?: string } }>("/analytics", async (req, reply) => {
    if (!can(req.actor, "analyticsAll")) return reply.code(403).send({ error: "Your login does not have this access" });
    const s = await cfg();
    const range = req.query.from && req.query.to ? { from: req.query.from, to: req.query.to } : defaultRange(s.timeZone, 30);
    return buildAnalytics(ctx.db, s, range, { admin: true, vaFigures: req.actor.role === "admin" });
  });
};
