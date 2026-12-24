import type { FastifyPluginAsync } from "fastify";
import type { AppContext } from "../app";
import { config } from "../config";
import { verifyTelnyxSignature } from "../telnyx/signature";
import { eventLogLine } from "../services/events";

// POST /webhooks/telnyx. Reads the raw body, checks the Ed25519 signature when a public key is set,
// stores the event, applies it, then answers 200. Telnyx retries on anything but 2xx.
export const webhookRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    done(null, body);
  });

  app.post("/webhooks/telnyx", async (req, reply) => {
    const raw = typeof req.body === "string" ? req.body : "";
    let evt: any;
    try {
      evt = JSON.parse(raw);
    } catch {
      return reply.code(400).send({ error: "invalid json" });
    }
    const signatureValid = config.telnyxPublicKey
      ? verifyTelnyxSignature(
          raw,
          req.headers["telnyx-signature-ed25519"] as string | undefined,
          req.headers["telnyx-timestamp"] as string | undefined,
          config.telnyxPublicKey,
        )
      : null;
    if (signatureValid === false) {
      console.warn(`[webhook] REJECTED bad signature: ${eventLogLine(evt)}`);
      return reply.code(401).send({ error: "bad signature" });
    }
    try {
      const r = await ctx.handleEvent(evt, { signatureValid, simulated: false });
      console.log(`[webhook] ${eventLogLine(evt, r?.messageId ?? null)}${r?.duplicate ? " (duplicate)" : ""}`);
    } catch (e) {
      console.error(`[webhook] stored but failed to apply: ${e instanceof Error ? e.message : e}`);
    }
    return reply.send({ ok: true });
  });
};
