import { countSegments, findPlaceholders, PLACEHOLDERS_BY_KIND, renderTemplate } from "../../shared/sms";
import { hasOptOutWord } from "../../shared/keywords";
import { normalizePhone } from "../../shared/phone";
import type { SettingsShape, TemplateCheck } from "../../shared/types";

// The content rules. Every outbound text of every kind passes through
// checkOutboundText at the moment of the click; templates also pass checkTemplate when saved.

export type TextKind = "first_text" | "no_response_followup" | "reply" | "conversation_followup" | "quick_reply";

const URL_RE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|co|us|info|biz|ly|me|gl|link|app|site|online)\b)/i;
// C7: anything that reads as a phone number: 7+ digits in a row, or digit groups joined by spaces, dots, dashes or brackets.
const PHONE_RE = /(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}|\d{7,}|\b\d{3}[\s.-]\d{4}\b/;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function contentErrors(text: string, cfg: SettingsShape): string[] {
  const errors: string[] = [];
  for (const word of cfg.bannedWords) {
    if (word && new RegExp(`\\b${escapeRe(word)}\\b`, "i").test(text)) errors.push(`Banned word: ${word}`);
  }
  for (const name of cfg.companyNames) {
    if (name && new RegExp(`(^|[^a-z0-9])${escapeRe(name)}([^a-z0-9]|$)`, "i").test(text)) {
      errors.push("Company name is never allowed in a text");
      break;
    }
  }
  if (URL_RE.test(text)) errors.push("No links");
  if (PHONE_RE.test(text)) errors.push("No phone numbers in the text");
  return errors;
}

function finish(text: string, errors: string[], warnings: string[]): TemplateCheck {
  const seg = countSegments(text);
  if (seg.segments > 3) errors.push(`${seg.segments} segments, max 3`);
  else if (seg.segments > 1) warnings.push(`${seg.segments} segments`);
  if (seg.encoding === "UCS-2") warnings.push("Special characters shorten the text");
  return { ok: errors.length === 0, errors: [...new Set(errors)], warnings, chars: seg.chars, segments: seg.segments, encoding: seg.encoding };
}

// The final text, exactly as it would be sent.
export function checkOutboundText(text: string, kind: TextKind, cfg: SettingsShape): TemplateCheck {
  const body = text.trim();
  const errors: string[] = [];
  if (!body) errors.push("Empty");
  errors.push(...contentErrors(body, cfg));
  if (/\{[a-z_]+\}/.test(body)) errors.push("Fill in the placeholders");
  // C1: first texts and no-response follow-ups always carry an opt-out line.
  if ((kind === "first_text" || kind === "no_response_followup") && !hasOptOutWord(body)) errors.push("Needs an opt-out line");
  return finish(body, errors, []);
}

// A template body, before placeholders are filled.
export function checkTemplate(body: string, kind: string, cfg: SettingsShape): TemplateCheck {
  const text = body.trim();
  const errors: string[] = [];
  if (!text) errors.push("Empty");
  const allowed = PLACEHOLDERS_BY_KIND[kind];
  if (!allowed) errors.push("Unknown kind");
  else {
    for (const p of findPlaceholders(text)) {
      // C9: the first text never says what it is about, so only the first name may be filled in.
      if (!allowed.includes(p)) errors.push(kind === "quick_reply" || kind === "conversation_followup" ? `Unknown placeholder {${p}}` : `Only {first_name} and {opt_out} are allowed, not {${p}}`);
    }
  }
  const needsOptOut = kind === "first_text" || kind === "no_response_followup";
  if (needsOptOut && !text.includes("{opt_out}")) errors.push("Add {opt_out} where the opt-out line goes");
  const sample = renderTemplate(text, { first_name: "Sam", va_name: "Alex", agent_name: "Alex", opt_out: cfg.optOutLines[0] ?? "Reply STOP to opt out" }).text;
  errors.push(...contentErrors(sample, cfg));
  return finish(sample, errors, []);
}

// C1: each opt-out line must itself be a valid piece of text and contain a word carriers recognise.
export function checkOptOutLine(line: string, cfg: SettingsShape): string[] {
  const errors: string[] = [];
  const t = line.trim();
  if (!t) return ["Empty"];
  if (!hasOptOutWord(t)) errors.push("Must contain STOP, END, QUIT, CANCEL or UNSUBSCRIBE");
  errors.push(...contentErrors(t, cfg));
  return errors;
}

export function validateSettingsPatch(patch: Partial<SettingsShape>, current: SettingsShape): string[] {
  const next = { ...current, ...patch };
  const errors: string[] = [];
  if (patch.activation !== undefined && !["simulation", "testing", "live"].includes(patch.activation)) errors.push("Unknown activation status");
  if (patch.optOutLines) {
    if (!patch.optOutLines.length) errors.push("Keep at least one opt-out line");
    for (const l of patch.optOutLines) for (const e of checkOptOutLine(l, next)) errors.push(`Opt-out line "${l}": ${e}`);
  }
  if (patch.quietHoursStart !== undefined || patch.quietHoursEnd !== undefined) {
    // S1: the law's window is 9am-7pm. The setting can be narrower, never wider.
    if (next.quietHoursStart < 9) errors.push("Sending cannot start before 9:00 AM");
    if (next.quietHoursEnd > 19) errors.push("Sending cannot run past 7:00 PM");
    if (next.quietHoursStart >= next.quietHoursEnd) errors.push("Sending hours are empty");
  }
  if (patch.holidays) {
    for (const h of patch.holidays) if (!/^\d{4}-\d{2}-\d{2}$/.test(h.date) || !h.name?.trim()) errors.push(`Holiday needs a date (YYYY-MM-DD) and a name`);
  }
  if (patch.minTemplatesPerCampaign !== undefined || patch.maxTemplatesPerCampaign !== undefined) {
    if (next.minTemplatesPerCampaign < 1 || next.maxTemplatesPerCampaign < next.minTemplatesPerCampaign) errors.push("Template range is invalid");
  }
  if (patch.companyNames && !patch.companyNames.length) errors.push("Keep the company name on the blocked list");
  if (patch.callForwardTo !== undefined && patch.callForwardTo.trim() && !normalizePhone(patch.callForwardTo)) errors.push("Forward calls to: enter a 10-digit US number");
  for (const k of ["noResponseFollowupDays", "conversationFollowup2Days", "quietAfterFollowup2Days", "rehashNoResponseDays", "rehashQuietDays", "rehashNotInterestedDays"] as const) {
    const v = patch[k];
    if (v !== undefined && (!Number.isInteger(v) || v < 1)) errors.push(`${k} must be a whole number of days, 1 or more`);
  }
  return errors;
}
