// Pennsylvania legal holidays, used to seed the editable Holidays setting (rule S1).
// Source: Pennsylvania's Legal Holiday Law, 44 P.S. § 11 (Act of May 31, 1893, P.L. 188, No. 138), as listed at
// https://codes.findlaw.com/pa/title-44-ps-legal-holidays-and-observances/pa-st-sect-44-11/ :
// New Year's Day, Dr. Martin Luther King Jr. Day, Presidents' Day, Good Friday, Memorial Day, Flag Day,
// Independence Day, Labor Day, Columbus Day, Election Day, Veterans' Day, Thanksgiving, Christmas.
// A holiday that falls on a Sunday is also observed the following Monday.
// Juneteenth (a federal holiday) is added to be on the safe side; an admin can remove or add days in Settings.
// Act 47 of 2026 bars telephone solicitations, texts included, on Sundays and legal holidays; the statute text
// should be checked by counsel before this list is relied on.

export const HOLIDAYS_SOURCE =
  "Pennsylvania Legal Holiday Law, 44 P.S. § 11 (plus Juneteenth and Monday observance of Sunday holidays). Editable.";

export interface Holiday {
  date: string;
  name: string;
}

const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

// n-th given weekday (0 = Sunday) of a month; n = -1 means the last one.
function nthWeekday(year: number, month: number, weekday: number, n: number): number {
  if (n > 0) {
    const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const last = new Date(Date.UTC(year, month - 1, lastDay)).getUTCDay();
  return lastDay - ((last - weekday + 7) % 7);
}

// Anonymous Gregorian algorithm.
function easter(year: number): { month: number; day: number } {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { month, day };
}

export function paLegalHolidays(year: number): Holiday[] {
  const e = easter(year);
  const goodFriday = new Date(Date.UTC(year, e.month - 1, e.day - 2));
  const firstMondayNov = nthWeekday(year, 11, 1, 1);
  const fixed: [number, number, string][] = [
    [1, 1, "New Year's Day"],
    [1, nthWeekday(year, 1, 1, 3), "Martin Luther King Jr. Day"],
    [2, nthWeekday(year, 2, 1, 3), "Presidents' Day"],
    [goodFriday.getUTCMonth() + 1, goodFriday.getUTCDate(), "Good Friday"],
    [5, nthWeekday(year, 5, 1, -1), "Memorial Day"],
    [6, 14, "Flag Day"],
    [6, 19, "Juneteenth"],
    [7, 4, "Independence Day"],
    [9, nthWeekday(year, 9, 1, 1), "Labor Day"],
    [10, nthWeekday(year, 10, 1, 2), "Columbus Day"],
    [11, firstMondayNov + 1, "Election Day"],
    [11, 11, "Veterans' Day"],
    [11, nthWeekday(year, 11, 4, 4), "Thanksgiving"],
    [12, 25, "Christmas"],
  ];
  const out: Holiday[] = [];
  for (const [m, d, name] of fixed) {
    out.push({ date: iso(year, m, d), name });
    if (new Date(Date.UTC(year, m - 1, d)).getUTCDay() === 0) {
      const mon = new Date(Date.UTC(year, m - 1, d + 1));
      out.push({ date: iso(mon.getUTCFullYear(), mon.getUTCMonth() + 1, mon.getUTCDate()), name: `${name} (observed)` });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

export function seedHolidays(fromYear: number, years = 3): Holiday[] {
  const out: Holiday[] = [];
  for (let y = fromYear; y < fromYear + years; y++) out.push(...paLegalHolidays(y));
  return out;
}
