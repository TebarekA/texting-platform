// US phone numbers only (the MVP market). Returns E.164 or null.
export function normalizePhone(input: string | null | undefined): string | null {
  if (!input) return null;
  const digits = String(input).replace(/\D/g, "");
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  return null;
}

export function formatPhone(e164: string | null | undefined): string {
  if (!e164) return "";
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : e164;
}

export function areaCode(e164: string | null | undefined): string | null {
  const m = /^\+1(\d{3})/.exec(e164 || "");
  return m ? m[1] : null;
}

// Numbers nobody can own, used for practice: a US exchange (the three digits after the area code) never starts
// with 0 or 1, and 555 is reserved. Contacts with only such numbers are practice data.
export function isPracticePhone(e164: string | null | undefined): boolean {
  const m = /^\+1\d{3}(\d{3})\d{4}$/.exec(e164 || "");
  return Boolean(m) && (/^[01]/.test(m![1]) || m![1] === "555");
}
