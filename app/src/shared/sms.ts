// SMS segment counting. GSM-7 texts hold 160 characters in one segment (153 each when split);
// anything outside the GSM-7 set (curly quotes, emoji, some accents) switches the whole text to UCS-2: 70, then 67.
const GSM7 =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM7_EXT = "^{}\\[~]|€";

export interface SegmentInfo {
  chars: number;
  units: number;
  encoding: "GSM-7" | "UCS-2";
  segments: number;
}

export function countSegments(text: string): SegmentInfo {
  const chars = [...text];
  let units = 0;
  let gsm = true;
  for (const c of chars) {
    if (GSM7.includes(c)) units += 1;
    else if (GSM7_EXT.includes(c)) units += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (!gsm) {
    const n = chars.length;
    return { chars: n, units: n, encoding: "UCS-2", segments: n === 0 ? 0 : n <= 70 ? 1 : Math.ceil(n / 67) };
  }
  return { chars: chars.length, units, encoding: "GSM-7", segments: units === 0 ? 0 : units <= 160 ? 1 : Math.ceil(units / 153) };
}

// Placeholders by template kind (workflow plan §5.3): first texts and no-response follow-ups may use the
// owner's first name and the rotated opt-out line, nothing else. Quick replies and conversation follow-ups
// (the nudges after someone went quiet) may also name the VA ({va_name}; {agent_name} is the old spelling).
export const PLACEHOLDERS_BY_KIND: Record<string, readonly string[]> = {
  first_text: ["first_name", "opt_out"],
  no_response_followup: ["first_name", "opt_out"],
  quick_reply: ["first_name", "va_name", "agent_name"],
  conversation_followup: ["first_name", "va_name", "agent_name"],
};

export function findPlaceholders(body: string): string[] {
  return [...body.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]);
}

export function renderTemplate(body: string, vars: Record<string, string | null | undefined>): { text: string; missing: string[] } {
  const missing: string[] = [];
  const text = body.replace(/\{([a-z_]+)\}/g, (_m, key: string) => {
    const v = vars[key];
    if (!v) {
      missing.push(key);
      return "";
    }
    return v;
  });
  return {
    text: text
      .replace(/[ \t]{2,}/g, " ")
      .replace(/ ([,.!?])/g, "$1")
      .trim(),
    missing,
  };
}
