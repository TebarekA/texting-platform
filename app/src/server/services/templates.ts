import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { messages, templateVersions, templates } from "../db/schema";
import type { Db } from "../db/client";
import { checkTemplate } from "./rules";
import { now } from "./clock";
import type { SettingsShape, TemplateRow, TemplateVersionRow } from "../../shared/types";

export { checkTemplate };

const KINDS = ["first_text", "no_response_followup", "quick_reply", "conversation_followup"];

type Template = typeof templates.$inferSelect;

function toRow(t: Template): TemplateRow {
  return {
    id: t.id,
    name: t.name,
    kind: t.kind,
    body: t.body,
    active: t.active,
    scriptStep: t.scriptStep,
    version: t.version,
    simOnly: t.simOnly,
    updatedBy: t.updatedBy,
    updatedAt: t.updatedAt ? t.updatedAt.toISOString() : null,
    createdAt: t.createdAt.toISOString(),
  };
}

export async function listTemplates(db: Db, kind?: string): Promise<TemplateRow[]> {
  const rows = await db
    .select()
    .from(templates)
    .where(kind ? eq(templates.kind, kind) : undefined)
    .orderBy(asc(templates.kind), asc(templates.id));
  return rows.map(toRow);
}

export interface TemplateInput {
  name: string;
  kind: string;
  body: string;
  scriptStep?: string | null;
  simOnly?: boolean;
}

// The library is shared by all campaigns and edited by admins only. Every wording is kept as a version.
export async function createTemplate(db: Db, input: TemplateInput, cfg: SettingsShape, by: string): Promise<TemplateRow> {
  if (!KINDS.includes(input.kind)) throw new Error("Unknown kind");
  const check = checkTemplate(input.body, input.kind, cfg);
  if (!check.ok) throw new Error(check.errors.join(". "));
  const name = input.name.trim() || "Untitled";
  const [row] = await db
    .insert(templates)
    .values({
      name,
      kind: input.kind,
      body: input.body.trim(),
      scriptStep: input.kind === "quick_reply" ? (input.scriptStep ?? null) : null,
      simOnly: Boolean(input.simOnly),
      updatedBy: by,
      updatedAt: now(),
    })
    .returning();
  await db.insert(templateVersions).values({ templateId: row.id, version: 1, name, body: row.body, editedBy: by, at: now() });
  return toRow(row);
}

export async function updateTemplate(
  db: Db,
  id: number,
  patch: { name?: string; body?: string; active?: boolean; scriptStep?: string | null; simOnly?: boolean },
  cfg: SettingsShape,
  by: string,
): Promise<TemplateRow> {
  const [cur] = await db.select().from(templates).where(eq(templates.id, id));
  if (!cur) throw new Error("Template not found");
  const body = patch.body !== undefined ? patch.body.trim() : cur.body;
  const name = patch.name !== undefined ? patch.name.trim() || cur.name : cur.name;
  const wordingChanged = body !== cur.body || name !== cur.name;
  if (patch.body !== undefined || patch.active === true) {
    const check = checkTemplate(body, cur.kind, cfg);
    if (!check.ok) throw new Error(check.errors.join(". "));
  }
  const version = wordingChanged ? cur.version + 1 : cur.version;
  const [row] = await db
    .update(templates)
    .set({
      name,
      body,
      version,
      active: patch.active ?? cur.active,
      scriptStep: patch.scriptStep !== undefined ? patch.scriptStep : cur.scriptStep,
      simOnly: patch.simOnly ?? cur.simOnly,
      updatedBy: by,
      updatedAt: now(),
    })
    .where(eq(templates.id, id))
    .returning();
  if (wordingChanged) await db.insert(templateVersions).values({ templateId: id, version, name, body, editedBy: by, at: now() });
  return toRow(row);
}

export async function templateHistory(db: Db, id: number): Promise<TemplateVersionRow[]> {
  const rows = await db.select().from(templateVersions).where(eq(templateVersions.templateId, id)).orderBy(desc(templateVersions.version));
  return rows.map((v) => ({ version: v.version, name: v.name, body: v.body, editedBy: v.editedBy, at: v.at.toISOString() }));
}

// Even rotation (rule C8): the template with the fewest sends in this campaign goes next, lowest id first on a tie.
// So 6 templates over 60 sends get 10 each. Placeholder wording (simOnly) is never used on a live send.
export async function pickTemplate(db: Db, opts: { kind: "first_text" | "no_response_followup"; campaignId: number | null; allowedIds?: number[]; live: boolean }): Promise<Template | null> {
  let candidates = await db
    .select()
    .from(templates)
    .where(and(eq(templates.kind, opts.kind), eq(templates.active, true)))
    .orderBy(asc(templates.id));
  if (opts.allowedIds?.length) candidates = candidates.filter((t) => opts.allowedIds!.includes(t.id));
  if (opts.live) candidates = candidates.filter((t) => !t.simOnly);
  if (!candidates.length) return null;
  const counts = await db
    .select({ templateId: messages.templateId, n: sql<number>`count(*)::int` })
    .from(messages)
    .where(
      and(
        eq(messages.kind, opts.kind),
        inArray(
          messages.templateId,
          candidates.map((c) => c.id),
        ),
        opts.campaignId != null ? eq(messages.campaignId, opts.campaignId) : undefined,
      ),
    )
    .groupBy(messages.templateId);
  const used = new Map(counts.map((c) => [c.templateId, c.n]));
  return [...candidates].sort((a, b) => (used.get(a.id) ?? 0) - (used.get(b.id) ?? 0) || a.id - b.id)[0];
}

// Rule C1: the opt-out line is rotated the same way, least used first.
export async function pickOptOutLine(db: Db, cfg: SettingsShape): Promise<string> {
  const lines = cfg.optOutLines.filter((l) => l.trim());
  if (!lines.length) return "Reply STOP to opt out";
  const counts = await db
    .select({ line: messages.optOutLine, n: sql<number>`count(*)::int` })
    .from(messages)
    .where(inArray(messages.optOutLine, lines))
    .groupBy(messages.optOutLine);
  const used = new Map(counts.map((c) => [c.line, c.n]));
  return [...lines].sort((a, b) => (used.get(a) ?? 0) - (used.get(b) ?? 0) || lines.indexOf(a) - lines.indexOf(b))[0];
}

// Placeholder wording so the platform can be practised in Simulation. Neutral, non-sales, nothing misleading
// (no "did you get my voicemail"), no company name. Marked simOnly: never used on a live send.
// the team's script and the previous tool's own versions replace these.
const SEED: TemplateInput[] = [
  { name: "Right number", kind: "first_text", body: "Hi {first_name}, is this still the best number to reach you? {opt_out}", simOnly: true },
  { name: "Hope all is well", kind: "first_text", body: "Hello {first_name}, hope your week is going well. Am I reaching the right person? {opt_out}", simOnly: true },
  { name: "Trying to reach", kind: "first_text", body: "Hi, I'm trying to reach {first_name}. Is this the right number? {opt_out}", simOnly: true },
  { name: "Quick question", kind: "first_text", body: "Hey {first_name}, quick question for you when you have a minute. {opt_out}", simOnly: true },
  { name: "Good day", kind: "first_text", body: "Good day {first_name}, do I have the right person? {opt_out}", simOnly: true },
  { name: "Contact check", kind: "first_text", body: "Hi {first_name}, just checking that I have the right contact for you. {opt_out}", simOnly: true },
  { name: "Follow-up A", kind: "no_response_followup", body: "Hi {first_name}, just making sure my last message reached you. {opt_out}", simOnly: true },
  { name: "Follow-up B", kind: "no_response_followup", body: "Hello {first_name}, checking in once more in case you missed my text. {opt_out}", simOnly: true },
  { name: "Follow-up C", kind: "no_response_followup", body: "Hey {first_name}, is this still a good number for you? {opt_out}", simOnly: true },
  { name: "Confirm", kind: "quick_reply", scriptStep: "confirm", body: "Thanks for getting back to me. Am I speaking with {first_name}?" },
  { name: "Introduce", kind: "quick_reply", scriptStep: "introduce", body: "My name is {va_name}. I work with a small local group that buys homes in the area." },
  { name: "Which property", kind: "quick_reply", scriptStep: "which_property", body: "I see more than one property under your name. Which one would you consider selling?" },
  { name: "Timeline", kind: "quick_reply", scriptStep: "timeline", body: "If you did sell, how soon would you want to be done with it?" },
  { name: "Condition", kind: "quick_reply", scriptStep: "condition", body: "How would you describe the condition of the home? Any big repairs it needs?" },
  { name: "Motivation", kind: "quick_reply", scriptStep: "motivation", body: "What has you thinking about selling, if you don't mind me asking?" },
  { name: "Price", kind: "quick_reply", scriptStep: "price", body: "Do you have a number in mind that would make it worth it for you?" },
  { name: "Other properties", kind: "quick_reply", scriptStep: "other_properties", body: "Understood, thank you. Do you have any other properties you would consider selling?" },
  // The nudges after someone replied and went quiet. Editable before sending.
  { name: "Nudge: saw my message", kind: "conversation_followup", body: "Hi {first_name}, just checking that you saw my last message." },
  { name: "Nudge: any thoughts", kind: "conversation_followup", body: "Hi {first_name}, any thoughts on my question? Happy to answer anything on your side." },
  { name: "Nudge: still open", kind: "conversation_followup", body: "Hi {first_name}, I will leave it with you. If you are still open to talking, just reply here." },
];

// Pasted wording (the previous tool's templates, or any): one template per line or paragraph, saved as real wording through
// the library's checks. A first text or no-response follow-up gets {opt_out} added when the paste has none; the
// common spellings of the first-name merge field become {first_name}. Anything the rules refuse is reported back.
export async function importTemplates(db: Db, kind: string, text: string, cfg: SettingsShape, by: string): Promise<{ added: number; skipped: { text: string; reason: string }[] }> {
  if (!KINDS.includes(kind)) throw new Error("Unknown kind");
  const parts = text
    .split(/\r?\n\s*\r?\n|\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) throw new Error("Nothing to import");
  const existing = new Set((await db.select({ body: templates.body }).from(templates).where(eq(templates.kind, kind))).map((t) => t.body));
  const skipped: { text: string; reason: string }[] = [];
  let added = 0;
  for (const raw of parts) {
    let body = raw
      .replace(/\{\{\s*first[_ ]?name\s*\}\}|\[first[_ ]?name\]|\{FirstName\}|%first[_ ]?name%/gi, "{first_name}")
      .replace(/\{\{\s*(?:agent|va|user)[_ ]?name\s*\}\}|\{AgentName\}/gi, "{va_name}");
    if ((kind === "first_text" || kind === "no_response_followup") && !body.includes("{opt_out}")) body = `${body} {opt_out}`;
    if (existing.has(body)) {
      skipped.push({ text: raw, reason: "already in the library" });
      continue;
    }
    const name = raw.replace(/\s+/g, " ").slice(0, 40) + (raw.length > 40 ? "…" : "");
    try {
      await createTemplate(db, { name, kind, body, simOnly: false }, cfg, by);
      existing.add(body);
      added++;
    } catch (e) {
      skipped.push({ text: raw, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { added, skipped };
}

export async function seedTemplates(db: Db, cfg: SettingsShape): Promise<number> {
  const existing = new Set((await db.select({ name: templates.name, kind: templates.kind }).from(templates)).map((t) => `${t.kind}|${t.name}`));
  let n = 0;
  for (const t of SEED) {
    if (existing.has(`${t.kind}|${t.name}`)) continue;
    await createTemplate(db, t, cfg, "seed");
    n++;
  }
  return n;
}
