import crypto from "node:crypto";
import { sql } from "drizzle-orm";
import type { AppContext } from "../app";
import { numbers } from "../db/schema";
import { backfillStatuses, retryQueued } from "./send";
import { autoPauseNumbers } from "./analytics";
import { checkRecordsIfDue, settleUnconfirmed } from "./reconcile";
import { syncNumbers } from "./numbers";
import { flushWaitingLeads } from "./crm";
import { closeDayIfDue } from "./followups";
import { releaseWaitingTargets, requeueRepeatCampaigns } from "./campaigns";

// Background work, in the same process as the web server: the send queue, the status back-fill, number health,
// the check against Telnyx's records (each night, and every minute for a text Telnyx never confirmed), the number
// sync, the the CRM hand-off, the day's close (Follow-Up and went quiet) and the release of repeat-campaign
// targets whose gap has passed. Nudges themselves are rows with a due time that
// My Tasks reads. If more than one instance ever runs, only the one holding the lease does the work.

const INSTANCE = crypto.randomUUID();
const LEASE_MS = 45_000;

async function holdLease(ctx: AppContext): Promise<boolean> {
  const until = Date.now() + LEASE_MS;
  const value = JSON.stringify({ id: INSTANCE, until });
  try {
    const r: any = await ctx.db.execute(sql`
      insert into settings (key, value, updated_at) values ('jobsLease', ${value}::jsonb, now())
      on conflict (key) do update set value = ${value}::jsonb, updated_at = now()
      where (settings.value->>'id') = ${INSTANCE} or ((settings.value->>'until')::bigint) < ${Date.now()}
      returning key`);
    return ((r.rows ?? r) as unknown[]).length > 0;
  } catch {
    return false;
  }
}

export function startJobs(ctx: AppContext): () => void {
  let leader = false;
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, name: string, fn: () => Promise<unknown>) => {
    timers.push(
      setInterval(() => {
        if (!leader) return;
        fn().catch((e) => console.error(`[job ${name}]`, e instanceof Error ? e.message : e));
      }, ms),
    );
  };
  const renew = async () => {
    leader = await holdLease(ctx);
  };
  void renew();
  timers.push(setInterval(() => void renew(), LEASE_MS / 3));

  every(5_000, "queue", () => retryQueued(ctx));
  every(60_000, "backfill", () => backfillStatuses(ctx));
  every(60_000, "health", async () => {
    const paused = await autoPauseNumbers(ctx.db, await ctx.settings.get());
    if (paused.length) console.warn(`[health] auto-paused ${paused.join(", ")}`);
  });
  every(60_000, "unconfirmed", () => settleUnconfirmed(ctx));
  every(60_000, "records", () => checkRecordsIfDue(ctx));
  every(6 * 3600_000, "numbers", async () => {
    if (ctx.live) await syncNumbers(ctx.db, await ctx.telnyx(), await ctx.settings.get());
  });
  every(5 * 60_000, "crm", async () => {
    const cfg = await ctx.settings.get();
    if (cfg.crmEnabled && cfg.crmWebhookUrl) await flushWaitingLeads(ctx);
  });
  every(60_000, "day-close", () => closeDayIfDue(ctx));
  every(60 * 60_000, "waiting", async () => {
    const cfg = await ctx.settings.get();
    await requeueRepeatCampaigns(ctx.db, cfg);
    await releaseWaitingTargets(ctx.db, cfg);
  });

  // First start with an empty list: read the numbers from Telnyx straight away.
  void (async () => {
    try {
      const [any] = await ctx.db.select({ id: numbers.id }).from(numbers).limit(1);
      if (any) return;
      const r = await syncNumbers(ctx.db, await ctx.telnyx(), await ctx.settings.get());
      console.log(`[numbers] synced ${r.total} ${ctx.live ? "from Telnyx" : "(simulated)"}, ${r.eligible} can send`);
    } catch (e) {
      console.error("[numbers] sync failed:", e instanceof Error ? e.message : e);
    }
  })();

  return () => timers.forEach(clearInterval);
}
