import type { Role } from "./types";

// Role control (Settings → Role control): what a VA login may do beyond her own texting. Every switch is off
// until an admin turns it on; an admin login has all of them. Settings, restrictions, the Activation status,
// numbers, call forwarding and logins are not on this list: they stay with admins.
export const PERMISSIONS = [
  { key: "import", label: "Import lists" },
  { key: "campaigns", label: "Campaigns" },
  { key: "templates", label: "Templates" },
  { key: "analyticsAll", label: "Full analytics" },
  { key: "viewAll", label: "All conversations" },
  { key: "reassign", label: "Move contacts" },
  { key: "export", label: "Export CSV" },
] as const;

export type PermissionKey = (typeof PERMISSIONS)[number]["key"];
export type Permissions = Record<PermissionKey, boolean>;

export const PERMISSION_KEYS: readonly PermissionKey[] = PERMISSIONS.map((p) => p.key);

export const isPermissionKey = (k: string): k is PermissionKey => (PERMISSION_KEYS as readonly string[]).includes(k);

// The switches of one login, from what is stored for it. Anything not stored as `true` is off.
export function resolvePermissions(role: Role, stored: unknown): Permissions {
  const saved = stored && typeof stored === "object" ? (stored as Record<string, unknown>) : {};
  return Object.fromEntries(PERMISSION_KEYS.map((k) => [k, role === "admin" || saved[k] === true])) as Permissions;
}

type Who = { role: Role; permissions?: Partial<Permissions> | null } | null | undefined;

export function can(who: Who, key: PermissionKey): boolean {
  if (!who) return false;
  return who.role === "admin" || who.permissions?.[key] === true;
}

// Inbox and Contacts show every VA's contacts to an admin and to a login with "All conversations".
export const seesAll = (who: Who): boolean => can(who, "viewAll");
