import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { APP_ROOT, config } from "./config";
import type { Db } from "./db/client";
import { auditLog } from "./db/schema";
import { SettingsService } from "./services/settings";
import { AuthService } from "./services/auth";
import { handleTelnyxEvent } from "./services/events";
import { bumpPulse } from "./services/pulse";
import type { Actor } from "./services/send";
import { resolvePermissions } from "../shared/permissions";
import { LiveTelnyx } from "./telnyx/live";
import { SimulatedTelnyx } from "./telnyx/simulated";
import type { TelnyxClient, TelnyxEvent } from "./telnyx/types";
import { authRoutes } from "./routes/auth";
import { adminRoutes } from "./routes/admin";
import { workRoutes } from "./routes/work";
import { webhookRoutes } from "./routes/webhooks";

declare module "fastify" {
  interface FastifyRequest {
    actor: Actor;
  }
}

export interface AppContext {
  db: Db;
  dbKind: string;
  settings: SettingsService;
  auth: AuthService;
  live: LiveTelnyx | null;
  sim: SimulatedTelnyx;
  telnyx: () => Promise<TelnyxClient>;
  handleEvent: (evt: TelnyxEvent, opts: { signatureValid: boolean | null; simulated: boolean }) => Promise<{ stored: boolean; duplicate: boolean; messageId: number | null }>;
}

export function createContext(db: Db, dbKind: string, opts: { simDelays?: { sent: number; finalized: number } } = {}): AppContext {
  const settings = new SettingsService(db);
  const auth = new AuthService(db);
  const live = config.telnyxApiKey ? new LiveTelnyx(config.telnyxApiKey) : null;
  // An owner's text changes the task lists: open screens re-read them when the pulse moves.
  const handleEvent: AppContext["handleEvent"] = async (evt, opts) => {
    const r = await handleTelnyxEvent(db, evt, opts);
    if (evt?.data?.event_type === "message.received") bumpPulse();
    return r;
  };
  const sim = new SimulatedTelnyx(live, (evt) => handleEvent(evt, { signatureValid: null, simulated: true }).then(() => undefined), opts.simDelays);
  const telnyx = async () => {
    const s = await settings.get();
    return s.activation !== "simulation" && live ? live : sim;
  };
  return { db, dbKind, settings, auth, live, sim, telnyx, handleEvent };
}

// A database error arrives as "Failed query: <statement> params: <values>". The screen gets the reason in plain
// words; the log gets the reason and the statement without its values, which can be phone numbers.
export function errorText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  if (!e.message.startsWith("Failed query:")) return e.message;
  const cause = (e as { cause?: unknown }).cause;
  const reason = cause instanceof Error ? cause.message : "no reason given";
  console.error(`[db] ${reason} | ${e.message.split("\nparams:")[0].slice(0, 300)}`);
  return /timeout|deadlock/i.test(reason) ? "The database was busy and did not answer in time. Try again in a minute." : `The database refused this: ${reason}`;
}

export function fail(reply: FastifyReply, e: unknown, status = 400) {
  const s = (e as any)?.status && Number.isInteger((e as any).status) ? (e as any).status : status;
  return reply.code(s).send({ error: errorText(e) });
}

export function audit(ctx: AppContext, req: FastifyRequest, action: string, detail?: unknown) {
  return ctx.db.insert(auditLog).values({ userName: req.actor?.name ?? "unknown", action, detail: (detail ?? null) as object | null });
}

export async function buildServer(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 * 1024, trustProxy: true });
  await app.register(cors, { origin: true });

  // Railway's health check: answers as soon as the server is listening and the database responds.
  app.get("/healthz", async (_req, reply) => {
    try {
      await ctx.settings.get();
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  await app.register(webhookRoutes, { ctx });
  await app.register(authRoutes, { ctx, prefix: "/api" });

  // Everything else under /api needs a logged-in user. Admin routes check the role and the login's switches themselves.
  await app.register(
    async (scope) => {
      scope.addHook("preHandler", async (req, reply) => {
        const header = req.headers.authorization ?? "";
        const token = header.startsWith("Bearer ") ? header.slice(7) : undefined;
        const user = await ctx.auth.userFromToken(token).catch(() => null);
        if (!user) return reply.code(401).send({ error: "Log in" });
        const role = user.role === "admin" ? "admin" : "agent";
        req.actor = { id: user.id, name: user.name, firstName: user.firstName, role, permissions: resolvePermissions(role, user.permissions) };
      });
      // Anything a user changed may show on another open screen. The texting routes are left out: a send
      // refreshes the sender's own screen, and the wording check runs on every keystroke.
      scope.addHook("onResponse", async (req, reply) => {
        if (req.method !== "GET" && reply.statusCode < 400 && !req.url.startsWith("/api/texts/")) bumpPulse();
      });
      await scope.register(workRoutes, { ctx });
      await scope.register(adminRoutes, { ctx });
    },
    { prefix: "/api" },
  );

  const webDir = path.join(APP_ROOT, "dist", "web");
  if (fs.existsSync(path.join(webDir, "index.html"))) {
    await app.register(fastifyStatic, { root: webDir, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api") && !req.url.startsWith("/webhooks")) {
        return reply.sendFile("index.html");
      }
      return reply.code(404).send({ error: "not found" });
    });
  }
  return app;
}
