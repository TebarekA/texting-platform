import type { ImportMapping } from "../../shared/types";

// RFC 4180 CSV: quotes, doubled quotes, CRLF, BOM. Returns headers + rows (same width as headers).
export function parseCsv(text: string): { headers: string[]; rows: string[][] } {
  const src = text.replace(/^﻿/, "");
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
      continue;
    }
    if (c === '"') inQuotes = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((f) => f.trim() !== "")) records.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== "")) records.push(row);
  if (!records.length) return { headers: [], rows: [] };
  const headers = records[0].map((h) => h.trim());
  const rows = records.slice(1).map((r) => headers.map((_h, i) => (r[i] ?? "").trim()));
  return { headers, rows };
}

export function normalizeHeader(h: string): string {
  return h
    .toLowerCase()
    .replace(/#/g, "")
    .replace(/[_\-./()]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

type SingleField = Exclude<keyof ImportMapping, "phones" | "phoneTypes">;

const CANDIDATES: Record<SingleField, string[]> = {
  fullName: ["owner name", "owner full name", "full name", "name", "owner", "owner 1 name", "owner1 name", "contact name", "owner 1 full name"],
  firstName: ["first name", "owner first name", "owner 1 first name", "firstname", "owner1 first name", "owner 1 firstname"],
  lastName: ["last name", "owner last name", "owner 1 last name", "lastname", "owner1 last name", "owner 1 lastname"],
  mailingAddress: ["mailing address", "mailing street", "mail address", "owner address", "mailing address 1", "owner mailing address", "mailing street address"],
  mailingCity: ["mailing city", "mail city", "owner city"],
  mailingState: ["mailing state", "mail state", "owner state"],
  mailingZip: ["mailing zip", "mailing zip code", "mail zip", "owner zip", "mailing postal code", "mailing zipcode"],
  propertyAddress: ["property address", "address", "site address", "property street", "street address", "property address 1", "situs address", "property street address"],
  propertyCity: ["property city", "city", "site city", "situs city"],
  propertyState: ["property state", "state", "site state", "situs state"],
  propertyZip: ["property zip", "zip", "zip code", "property zip code", "postal code", "zipcode", "site zip"],
  parcelId: ["parcel id", "apn", "parcel number", "parcel", "pin", "parcel no", "parcel num"],
  dnc: ["dnc", "do not call", "dnc flag", "on dnc", "dnc status", "litigator", "do not contact"],
};

const PHONE_RE = /^(phone|mobile|cell|tel|telephone|landline|wireless)\b|\b(phone|mobile|cell)\s*\d+$/;
const NOT_PHONE_RE = /\b(type|status|carrier|dnc|score|tag|litigator|verified|note)\b/;

// Guess which column is which from the header names. The admin can change it on the Import screen.
export function detectMapping(headers: string[]): ImportMapping {
  const norm = headers.map(normalizeHeader);
  const used = new Set<string>();
  const pick = (names: string[]): string | undefined => {
    for (const n of names) {
      const i = norm.indexOf(n);
      if (i >= 0 && !used.has(headers[i])) {
        used.add(headers[i]);
        return headers[i];
      }
    }
    return undefined;
  };
  const mapping: ImportMapping = { phones: [], phoneTypes: {} };
  for (const key of Object.keys(CANDIDATES) as SingleField[]) {
    const h = pick(CANDIDATES[key]);
    if (h) mapping[key] = h;
  }
  mapping.phones = headers.filter((h, i) => !used.has(h) && PHONE_RE.test(norm[i]) && !NOT_PHONE_RE.test(norm[i]));
  // "Phone 1 Type" beside "Phone 1": the file's own line type, used to drop landlines (phase 1, no paid lookup).
  const squash = (s: string) => s.replace(/\s+/g, "");
  for (const p of mapping.phones) {
    const np = squash(normalizeHeader(p));
    const m = /^(.*?)(\d+)$/.exec(np);
    const wants = [np + "type", ...(m ? [`${m[1]}type${m[2]}`] : [])];
    const i = norm.findIndex((n) => wants.includes(squash(n)));
    if (i >= 0) mapping.phoneTypes![p] = headers[i];
  }
  return mapping;
}

export function isLandline(typeValue: string | undefined): boolean {
  return /land\s*line|landline|fixed/i.test(typeValue ?? "");
}

export function isTruthyFlag(v: string | undefined): boolean {
  return /^(y|yes|true|1|x|dnc|litigator)$/i.test((v ?? "").trim());
}

export function splitName(full: string): { first: string | null; last: string | null } {
  const s = full.trim();
  if (!s) return { first: null, last: null };
  if (/\b(llc|inc|corp|trust|company|co\.|ltd|lp|association|church|bank|estate|properties)\b/i.test(s)) return { first: null, last: null };
  if (s.includes(",")) {
    const [last, first] = s.split(",").map((p) => p.trim());
    return { first: first?.split(/\s+/)[0] || null, last: last || null };
  }
  const parts = s.split(/\s+/);
  if (parts.length === 1) return { first: parts[0], last: null };
  return { first: parts[0], last: parts[parts.length - 1] };
}
