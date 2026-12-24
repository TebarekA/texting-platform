import { spawn } from "node:child_process";
import { config } from "./config";
import { openDb } from "./db/client";
import { buildServer, createContext } from "./app";
import { seedTemplates } from "./services/templates";
import { startJobs } from "./services/jobs";
import { catchUpAfterRestart } from "./services/reconcile";

async function main() {
  const opened = await openDb();
  const ctx = createContext(opened.db, opened.kind);
  const s = await ctx.settings.load();
  await seedTemplates(opened.db, s);
  const admin = await ctx.auth.bootstrapAdmin();
  if (admin) console.log(`First admin login created for ${admin}${ctx.auth.mode === "local" && !config.adminPassword ? " (password: change-me-now)" : ""}`);

  const app = await buildServer(ctx);
  await app.listen({ port: config.port, host: config.host });
  console.log(
    `Texting platform on http://${config.host}:${config.port}  db=${opened.kind}  auth=${ctx.auth.mode}  activation=${s.activation}  telnyx=${
      s.activation !== "simulation" && ctx.live ? "LIVE" : "simulated"
    }  signature-check=${config.telnyxPublicKey ? "on" : "off"}`,
  );

  // The launcher sets OPEN_BROWSER so the browser opens only once the server answers.
  if (process.env.OPEN_BROWSER === "1" && process.platform === "win32") {
    spawn("cmd", ["/c", "start", "", `http://${config.host}:${config.port}`], { detached: true, stdio: "ignore" }).unref();
  }

  const stopJobs = startJobs(ctx);
  // Replies and reports that arrived while the server was restarting are read from Telnyx's records: once a minute
  // after the start, and again when Telnyx's records have had time to fill.
  const catchUps = [60_000, 10 * 60_000].map((ms) =>
    setTimeout(() => void catchUpAfterRestart(ctx).catch((e) => console.error("[records] catch-up failed:", e instanceof Error ? e.message : e)), ms),
  );
  const stop = async () => {
    catchUps.forEach(clearTimeout);
    stopJobs();
    await app.close();
    await opened.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
