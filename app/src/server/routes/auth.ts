import type { FastifyPluginAsync } from "fastify";
import type { AppContext } from "../app";
import { fail } from "../app";
import { config } from "../config";
import { toMe } from "../services/auth";
import type { HealthResponse } from "../../shared/types";

// Public routes: the login, and a small status line for the login screen.
export const authRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const attempts = new Map<string, { n: number; until: number }>();

  app.get("/health", async (): Promise<HealthResponse> => {
    const client = await ctx.telnyx();
    const s = await ctx.settings.get();
    return {
      ok: true,
      mode: client.mode,
      activation: s.activation,
      testPhonesOnly: s.activation !== "live",
      hasApiKey: Boolean(config.telnyxApiKey),
      signatureCheck: Boolean(config.telnyxPublicKey),
      db: ctx.dbKind,
      auth: ctx.auth.mode,
      time: new Date().toISOString(),
    };
  });

  app.post<{ Body: { email: string; password: string } }>("/auth/login", async (req, reply) => {
    // Ten wrong tries from one address lock the login for fifteen minutes.
    const key = req.ip;
    const a = attempts.get(key);
    if (a && a.n >= 10 && a.until > Date.now()) return reply.code(429).send({ error: "Too many tries. Wait 15 minutes." });
    try {
      const r = await ctx.auth.login(String(req.body?.email ?? ""), String(req.body?.password ?? ""));
      attempts.delete(key);
      return r;
    } catch (e) {
      const cur = a && a.until > Date.now() ? a : { n: 0, until: 0 };
      attempts.set(key, { n: cur.n + 1, until: Date.now() + 15 * 60_000 });
      return fail(reply, e, 401);
    }
  });

  app.post<{ Body: { refreshToken: string } }>("/auth/refresh", async (req, reply) => {
    try {
      return await ctx.auth.refresh(String(req.body?.refreshToken ?? ""));
    } catch (e) {
      return fail(reply, e, 401);
    }
  });

  app.get("/auth/me", async (req, reply) => {
    const header = req.headers.authorization ?? "";
    const user = await ctx.auth.userFromToken(header.startsWith("Bearer ") ? header.slice(7) : undefined).catch(() => null);
    if (!user) return reply.code(401).send({ error: "Log in" });
    return toMe(user);
  });
};
