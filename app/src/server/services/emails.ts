import type { AppContext } from "../app";
import { buildAnalytics, defaultRange } from "./analytics";
import { undeliveredRows } from "./exports";
import { approvedWaitingLeads } from "./crm";
import { chargedDays } from "./reconcile";
import { pendingPerAgent } from "./tasks";
import { dateKeyInZone, startOfDayInZone } from "./time";
import { now } from "./clock";
import type { EmailPreview } from "../../shared/types";

// The two phase-1 emails. No sender is connected yet, so these are built
// and shown to admins as a preview. When a sender is configured, the job loop sends them on schedule.

const pct = (v: number | null) => (v == null ? "n/a" : `${Math.round(v * 100)}%`);

// The owner, every Monday: last week's numbers.
export async function weeklyEmail(ctx: AppContext): Promise<EmailPreview> {
  const cfg = await ctx.settings.get();
  const range = defaultRange(cfg.timeZone, 7);
  const a = await buildAnalytics(ctx.db, cfg, range, { admin: true });
  const o = a.overview;
  const ranked = a.templates.filter((t) => t.kind === "first_text" && t.sent >= 20 && t.responseRate != null).sort((x, y) => y.responseRate! - x.responseRate!);
  const best = ranked[0];
  const worst = ranked.length > 1 ? ranked[ranked.length - 1] : undefined;
  const first = a.templates.filter((t) => t.kind === "first_text");
  const sent = first.reduce((n, t) => n + t.sent, 0);
  const delivered = first.reduce((n, t) => n + t.delivered, 0);
  const failed = first.reduce((n, t) => n + t.failed, 0);
  // The cost Telnyx charged, where the nightly check has it; the platform's own figure otherwise.
  const cost = a.charged?.total ?? o.cost;
  const lines = [
    `Texting, ${range.from} to ${range.to}`,
    "",
    `Owners texted: ${o.texted}`,
    `First texts sent: ${sent} · delivered ${pct(delivered + failed ? delivered / (delivered + failed) : null)}`,
    `Replied (Excluding Opt outs): ${o.repliedNoOptOut} (${pct(o.texted ? o.repliedNoOptOut / o.texted : null)})`,
    `Replied (Including Opt outs): ${o.replied} (${pct(o.texted ? o.replied / o.texted : null)})`,
    `Opted out: ${o.optedOut} (${pct(o.optOutRate)})`,
    `Leads: ${o.leads}${o.sentToCrm ? ` · ${o.sentToCrm} sent to the CRM` : ""}`,
    `Cost: $${cost.toFixed(2)}${o.leads ? ` · $${(cost / o.leads).toFixed(2)} per lead` : ""}`,
    "",
    best ? `Best template: ${best.name} (${pct(best.responseRate)} replied, ${best.sent} sent)` : "Best template: not enough sends yet",
    worst ? `Worst template: ${worst.name} (${pct(worst.responseRate)} replied, ${worst.sent} sent)` : "",
  ].filter((l) => l !== undefined);
  return { to: cfg.weeklyEmailTo || "(not set)", subject: `Texting last week: ${o.texted} owners, ${o.leads} leads`, text: lines.join("\n").trim() };
}

// The manager, end of every day: what is still open in each VA's My Tasks.
export async function dailyEmail(ctx: AppContext): Promise<EmailPreview> {
  const cfg = await ctx.settings.get();
  const rows = await pendingPerAgent(ctx);
  const day = dateKeyInZone(cfg.timeZone);
  const open = rows.filter((r) => r.replies + r.leadsToSend + r.followupsDue + r.missingStatuses > 0);
  const lines = [`Open at the end of ${day}`, ""];
  if (!open.length) lines.push("Nothing open. Every reply answered, every follow-up sent, every status set.");
  for (const r of open) {
    lines.push(`${r.name}: ${r.replies} unanswered ${r.replies === 1 ? "reply" : "replies"}, ${r.leadsToSend} leads to send, ${r.followupsDue} follow-ups due, ${r.missingStatuses} with no status`);
    if (r.oldestUnanswered) lines.push(`  oldest unanswered reply since ${new Date(r.oldestUnanswered).toLocaleString("en-US", { timeZone: cfg.timeZone })}`);
  }
  // Leads the VAs sent while the CRM is not connected: the admin passes them on by hand (CSV in Settings).
  const approved = await approvedWaitingLeads(ctx.db);
  if (approved.length) lines.push("", `Leads sent by the VAs, waiting for the the CRM connection: ${approved.length}`);
  // Undelivered texts, with the reason in plain words, so delivery problems are seen the same day.
  const failed = await undeliveredRows(ctx.db, startOfDayInZone(cfg.timeZone), now());
  if (failed.length) {
    const byMeaning = new Map<string, number>();
    for (const f of failed) byMeaning.set(f.meaning, (byMeaning.get(f.meaning) ?? 0) + 1);
    lines.push("", `Undelivered today: ${failed.length}`);
    for (const [meaning, n] of byMeaning) lines.push(`  ${n} × ${meaning}`);
  }
  // Texts Telnyx sent from the platform's numbers that the platform does not know (the nightly check, last 3 days).
  const strange = (await chargedDays(ctx.db, dateKeyInZone(cfg.timeZone, new Date(now().getTime() - 3 * 86400000)), day)).filter((d) => d.unknownOutbound > 0);
  if (strange.length) {
    lines.push("", "Texts in Telnyx's records that the platform did not send:");
    for (const d of strange) lines.push(`  ${d.day}: ${d.unknownOutbound}`);
  }
  return { to: cfg.dailyEmailTo || "(not set)", subject: `Texting, end of day ${day}: ${open.length ? `${open.length} with open items` : "all clear"}`, text: lines.join("\n") };
}
