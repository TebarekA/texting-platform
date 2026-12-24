import { now as clockNow } from "./clock";

// Wall-clock helpers for the owners' time zone (555 = Eastern).
export function zoneParts(tz: string, d: Date = clockNow()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    weekday: "short",
  }).formatToParts(d);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const wd = parts.find((p) => p.type === "weekday")?.value ?? "Sun";
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
    weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(wd),
  };
}

// The UTC instant of a wall-clock time in the zone.
export function zonedTimeToUtc(tz: string, year: number, month: number, day: number, hour = 0, minute = 0): Date {
  let guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  for (let i = 0; i < 3; i++) {
    const z = zoneParts(tz, new Date(guess));
    const shown = Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, 0);
    const wanted = Date.UTC(year, month - 1, day, hour, minute, 0);
    const diff = wanted - shown;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

// The instant at which "today" began in the zone.
export function startOfDayInZone(tz: string, d: Date = clockNow()): Date {
  const z = zoneParts(tz, d);
  return zonedTimeToUtc(tz, z.year, z.month, z.day, 0, 0);
}

export function dateKeyInZone(tz: string, d: Date = clockNow()): string {
  const z = zoneParts(tz, d);
  return `${z.year}-${String(z.month).padStart(2, "0")}-${String(z.day).padStart(2, "0")}`;
}

export function hourInZone(tz: string, d: Date = clockNow()): number {
  const z = zoneParts(tz, d);
  return z.hour + z.minute / 60;
}

export function formatHour(h: number): string {
  const whole = Math.floor(h);
  const min = Math.round((h - whole) * 60);
  const ampm = whole >= 12 ? "PM" : "AM";
  const h12 = whole % 12 === 0 ? 12 : whole % 12;
  return `${h12}:${String(min).padStart(2, "0")} ${ampm}`;
}

export interface HoursConfig {
  timeZone: string;
  quietHoursStart: number;
  quietHoursEnd: number;
  holidays: { date: string; name: string }[];
}

// Rule S1 (Pennsylvania Act 47 of 2026): texts only 9am-7pm, never on Sundays or legal holidays,
// in the recipient's local time. Applies to every outbound text, replies included.
export function sendingAllowed(cfg: HoursConfig, d: Date = clockNow()): { ok: boolean; reason?: string } {
  const z = zoneParts(cfg.timeZone, d);
  if (z.weekday === 0) return { ok: false, reason: "No texts on Sundays" };
  const key = dateKeyInZone(cfg.timeZone, d);
  const holiday = cfg.holidays.find((h) => h.date === key);
  if (holiday) return { ok: false, reason: `No texts on ${holiday.name}` };
  const h = z.hour + z.minute / 60;
  if (h < cfg.quietHoursStart || h >= cfg.quietHoursEnd)
    return { ok: false, reason: `Texts go out ${formatHour(cfg.quietHoursStart)} to ${formatHour(cfg.quietHoursEnd)} Eastern` };
  return { ok: true };
}

function allowedDay(cfg: HoursConfig, year: number, month: number, day: number): boolean {
  const noon = zonedTimeToUtc(cfg.timeZone, year, month, day, 12, 0);
  const z = zoneParts(cfg.timeZone, noon);
  if (z.weekday === 0) return false;
  return !cfg.holidays.some((h) => h.date === dateKeyInZone(cfg.timeZone, noon));
}

// The first moment at or after `from` when a text may be sent.
export function nextAllowedTime(cfg: HoursConfig, from: Date = clockNow()): Date {
  if (sendingAllowed(cfg, from).ok) return from;
  const z = zoneParts(cfg.timeZone, from);
  const startH = Math.floor(cfg.quietHoursStart);
  const startM = Math.round((cfg.quietHoursStart - startH) * 60);
  for (let i = 0; i < 60; i++) {
    const probe = new Date(Date.UTC(z.year, z.month - 1, z.day + i, 12));
    const y = probe.getUTCFullYear();
    const m = probe.getUTCMonth() + 1;
    const d = probe.getUTCDate();
    if (!allowedDay(cfg, y, m, d)) continue;
    const open = zonedTimeToUtc(cfg.timeZone, y, m, d, startH, startM);
    if (open.getTime() >= from.getTime()) return open;
  }
  return from;
}

// `days` calendar days later, moved to the next allowed sending day if it lands on a closed one.
export function addDaysAllowed(cfg: HoursConfig, from: Date, days: number): Date {
  return nextAllowedTime(cfg, new Date(from.getTime() + days * 86400000));
}

// `hours` later, moved forward to the next allowed moment (Saturday afternoon + 24h = Monday 9am).
export function addHoursAllowed(cfg: HoursConfig, from: Date, hours: number): Date {
  return nextAllowedTime(cfg, new Date(from.getTime() + hours * 3600000));
}

// Opening time (9am) of the `days`-th calendar day after `from`'s day in the zone, moved past Sundays and
// holidays: "the next sending day" for the team's follow-up rhythm.
export function sendingDayOpen(cfg: HoursConfig, from: Date, days = 1): Date {
  const z = zoneParts(cfg.timeZone, from);
  const probe = new Date(Date.UTC(z.year, z.month - 1, z.day + days, 12));
  const open = zonedTimeToUtc(cfg.timeZone, probe.getUTCFullYear(), probe.getUTCMonth() + 1, probe.getUTCDate(), Math.floor(cfg.quietHoursStart), Math.round((cfg.quietHoursStart % 1) * 60));
  return nextAllowedTime(cfg, open);
}
