import { afterAll, describe, expect, it } from "vitest";
import { checkOptOutLine, checkOutboundText, checkTemplate, validateSettingsPatch } from "../src/server/services/rules";
import { DEFAULT_SETTINGS } from "../src/server/services/settings";
import { setClock } from "../src/server/services/clock";
import { addDaysAllowed, addHoursAllowed, nextAllowedTime, sendingAllowed } from "../src/server/services/time";
import { paLegalHolidays } from "../src/server/services/holidays";
import { classifyKeyword } from "../src/shared/keywords";
import { normalizePhone, formatPhone, areaCode } from "../src/shared/phone";
import { countSegments } from "../src/shared/sms";
import { et } from "./helpers";

const cfg = DEFAULT_SETTINGS;
const OK_FIRST = "Hi Sam, is this still the best number to reach you? Reply STOP to opt out";

afterAll(() => setClock(null));

describe("content rules (Step 8, C1-C9)", () => {
  it("C1: first texts and no-response follow-ups need an opt-out line; replies do not", () => {
    expect(checkOutboundText(OK_FIRST, "first_text", cfg).ok).toBe(true);
    expect(checkOutboundText("Hi Sam, is this still the best number to reach you?", "first_text", cfg).errors).toContain("Needs an opt-out line");
    expect(checkOutboundText("Hi Sam, checking in once more.", "no_response_followup", cfg).errors).toContain("Needs an opt-out line");
    expect(checkOutboundText("Thanks for getting back to me.", "reply", cfg).ok).toBe(true);
    expect(checkOutboundText("Just checking in, any thoughts?", "conversation_followup", cfg).ok).toBe(true);
  });

  it("C1: every opt-out line in Settings must contain a word carriers recognise", () => {
    expect(checkOptOutLine("Reply QUIT to end", cfg)).toEqual([]);
    expect(checkOptOutLine("Let me know if you want me to go away", cfg)).toContain("Must contain STOP, END, QUIT, CANCEL or UNSUBSCRIBE");
    expect(validateSettingsPatch({ optOutLines: ["Thanks"] }, cfg).length).toBeGreaterThan(0);
    expect(validateSettingsPatch({ optOutLines: [] }, cfg)).toContain("Keep at least one opt-out line");
    expect(validateSettingsPatch({ optOutLines: ["Text END to stop"] }, cfg)).toEqual([]);
  });

  it("C2: the company name is blocked in every kind of text, in any case", () => {
    for (const kind of ["first_text", "no_response_followup", "reply", "conversation_followup"] as const) {
      expect(checkOutboundText("Hi, this is Example Home Buyers. Reply STOP to opt out", kind, cfg).errors).toContain("Company name is never allowed in a text");
    }
    expect(checkOutboundText("we are EXAMPLE HOMES, a local group", "reply", cfg).ok).toBe(false);
    expect(checkTemplate("Hi {first_name}, Example Home Buyers here. {opt_out}", "first_text", cfg).ok).toBe(false);
    expect(checkTemplate("I am {va_name} with Example Co.", "quick_reply", cfg).ok).toBe(false);
  });

  it("C5: banned words block templates and VA replies, as whole words", () => {
    expect(checkOutboundText("I can make you a cash offer today", "reply", cfg).errors).toContain("Banned word: cash offer");
    expect(checkOutboundText("We offered to help with the move", "reply", cfg).errors.some((e) => e.startsWith("Banned word"))).toBe(false);
    expect(checkTemplate("Hi {first_name}, facing foreclosure? {opt_out}", "first_text", cfg).ok).toBe(false);
  });

  it("C6: no links of any shape", () => {
    for (const t of ["see https://example.org/x", "visit www.example.org", "more at example.com", "bit.ly/abc"]) {
      expect(checkOutboundText(t, "reply", cfg).errors).toContain("No links");
    }
    expect(checkOutboundText("I can come by Tuesday. Does that work?", "reply", cfg).ok).toBe(true);
  });

  it("C7: nothing that reads as a phone number", () => {
    for (const t of ["call me at (555) 555-0100", "my cell is 555-555-0100", "5555550100", "reach me on 555.555.0100", "text 555 0100"]) {
      expect(checkOutboundText(t, "reply", cfg).errors).toContain("No phone numbers in the text");
    }
    for (const t of ["I own 3 houses and 2 lots", "We bought it in 2019", "Around 250 or so", "It has 1200 square feet"]) {
      expect(checkOutboundText(t, "reply", cfg).ok).toBe(true);
    }
  });

  it("C9: first-text and no-response templates may use {first_name} and {opt_out} only, and must have {opt_out}", () => {
    expect(checkTemplate("Hi {first_name}, is this still your number? {opt_out}", "first_text", cfg).ok).toBe(true);
    expect(checkTemplate("Hi {first_name}, about {property_address}. {opt_out}", "first_text", cfg).errors).toContain("Only {first_name} and {opt_out} are allowed, not {property_address}");
    expect(checkTemplate("Hi {first_name}, {company_name} here. {opt_out}", "no_response_followup", cfg).ok).toBe(false);
    expect(checkTemplate("Hi {first_name}, is this still your number?", "first_text", cfg).errors).toContain("Add {opt_out} where the opt-out line goes");
    expect(checkTemplate("My name is {va_name}.", "quick_reply", cfg).ok).toBe(true);
    // the old spelling still works, for templates saved before the rename
    expect(checkTemplate("My name is {agent_name}.", "quick_reply", cfg).ok).toBe(true);
    expect(checkTemplate("About {address}", "quick_reply", cfg).errors).toContain("Unknown placeholder {address}");
  });

  it("refuses unfilled placeholders, empty text and more than three segments", () => {
    expect(checkOutboundText("Hi {first_name}. Reply STOP to opt out", "first_text", cfg).errors).toContain("Fill in the placeholders");
    expect(checkOutboundText("   ", "reply", cfg).errors).toContain("Empty");
    expect(checkOutboundText("x".repeat(500), "reply", cfg).ok).toBe(false);
    expect(countSegments("a".repeat(160)).segments).toBe(1);
    expect(countSegments("a".repeat(161)).segments).toBe(2);
    expect(countSegments("hi 😀").encoding).toBe("UCS-2");
  });
});

describe("sending hours (S1, Pennsylvania Act 47 of 2026)", () => {
  it("allows 9:00am to 6:59pm Monday to Saturday", () => {
    expect(sendingAllowed(cfg, et(8, 12)).ok).toBe(true);
    expect(sendingAllowed(cfg, et(8, 9)).ok).toBe(true);
    expect(sendingAllowed(cfg, et(8, 18, 59)).ok).toBe(true);
    expect(sendingAllowed(cfg, et(12, 12)).ok).toBe(true); // Saturday
  });

  it("blocks 7:00pm, early morning, Sundays and legal holidays", () => {
    expect(sendingAllowed(cfg, et(8, 19)).ok).toBe(false);
    expect(sendingAllowed(cfg, et(8, 8, 59)).ok).toBe(false);
    expect(sendingAllowed(cfg, et(13, 12))).toEqual({ ok: false, reason: "No texts on Sundays" });
    expect(sendingAllowed(cfg, et(25, 12))).toEqual({ ok: false, reason: "No texts on Christmas" });
  });

  it("finds the next allowed moment across Sundays and holidays", () => {
    expect(nextAllowedTime(cfg, et(12, 20)).toISOString()).toBe(et(14, 9).toISOString()); // Sat 8pm -> Mon 9am
    expect(nextAllowedTime(cfg, et(24, 19, 30)).toISOString()).toBe(et(26, 9).toISOString()); // Thu evening -> Sat (Christmas skipped)
    expect(nextAllowedTime(cfg, et(8, 12)).toISOString()).toBe(et(8, 12).toISOString());
    expect(addHoursAllowed(cfg, et(12, 15), 24).toISOString()).toBe(et(14, 9).toISOString()); // Sat 3pm + 24h -> Mon 9am
    expect(addDaysAllowed(cfg, et(10, 12), 3).toISOString()).toBe(et(14, 9).toISOString()); // Thu + 3 days = Sunday -> Monday
    expect(addDaysAllowed(cfg, et(8, 12), 3).toISOString()).toBe(et(11, 12).toISOString()); // Tue + 3 days = Friday noon
  });

  it("the window in Settings can be narrowed but never widened past the law", () => {
    expect(validateSettingsPatch({ quietHoursEnd: 20 }, cfg)).toContain("Sending cannot run past 7:00 PM");
    expect(validateSettingsPatch({ quietHoursStart: 8 }, cfg)).toContain("Sending cannot start before 9:00 AM");
    expect(validateSettingsPatch({ quietHoursStart: 10, quietHoursEnd: 18 }, cfg)).toEqual([]);
  });

  it("seeds Pennsylvania's legal holidays, with Monday observance for Sunday holidays", () => {
    const y26 = paLegalHolidays(2026).map((h) => h.date);
    for (const d of ["2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-14", "2026-07-04", "2026-09-07", "2026-10-12", "2026-11-03", "2026-11-11", "2026-11-26", "2026-12-25"]) {
      expect(y26).toContain(d);
    }
    const y27 = paLegalHolidays(2027);
    expect(y27.find((h) => h.date === "2027-07-05")?.name).toBe("Independence Day (observed)");
    expect(y27.find((h) => h.date === "2027-03-26")?.name).toBe("Good Friday");
    expect(cfg.holidays.length).toBeGreaterThan(40);
  });
});

describe("opt-out words (S5) and phones", () => {
  it("recognises every word the law names, whole message only", () => {
    for (const w of ["STOP", "stop.", "Quit ", "END", "revoke", "Opt out", "OPTOUT", "opt-out", "cancel", "Unsubscribe", "STOPALL"]) {
      expect(classifyKeyword(w)?.kind).toBe("stop");
    }
    expect(classifyKeyword("Start")?.kind).toBe("start");
    expect(classifyKeyword("help")?.kind).toBe("help");
    for (const s of ["No I didn't", "stop texting me", "please opt me out of this", ""]) expect(classifyKeyword(s)).toBeNull();
  });

  it("normalises US numbers", () => {
    expect(normalizePhone("(555) 555-0199")).toBe("+15555550199");
    expect(normalizePhone("1 555 555 0199")).toBe("+15555550199");
    expect(normalizePhone("555-0199")).toBeNull();
    expect(formatPhone("+15555550100")).toBe("(555) 555-0100");
    expect(areaCode("+15555550100")).toBe("555");
  });
});
