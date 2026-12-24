// Opt-out words: Telnyx's long-code defaults plus the ones Pennsylvania's Act 47 of 2026 names
// (stop, quit, end, revoke, opt out, cancel, unsubscribe). A reply is a keyword when the whole text is the word.
export const STOP_WORDS = ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPT OUT", "OPTOUT", "OPT-OUT"];
export const START_WORDS = ["START", "UNSTOP"];
export const HELP_WORDS = ["HELP", "INFO"];

// Words an opt-out line in our own texts may use (carriers recognise these).
export const OPT_OUT_LINE_WORDS = ["STOP", "END", "QUIT", "CANCEL", "UNSUBSCRIBE"];

export type KeywordKind = "stop" | "start" | "help";

export function classifyKeyword(text: string | null | undefined): { kind: KeywordKind; word: string } | null {
  const word = String(text || "")
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(/\s+/g, " ")
    .toUpperCase();
  if (!word) return null;
  if (STOP_WORDS.includes(word)) return { kind: "stop", word };
  if (START_WORDS.includes(word)) return { kind: "start", word };
  if (HELP_WORDS.includes(word)) return { kind: "help", word };
  return null;
}

export function hasOptOutWord(text: string): boolean {
  return new RegExp(`\\b(${OPT_OUT_LINE_WORDS.join("|")})\\b`, "i").test(text);
}
