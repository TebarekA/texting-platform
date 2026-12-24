import crypto from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { users } from "../db/schema";
import type { Db } from "../db/client";
import { authMode, config } from "../config";
import type { LoginResponse, Me, Role, UserRow } from "../../shared/types";
import { isPermissionKey, resolvePermissions, type PermissionKey, type Permissions } from "../../shared/permissions";

// Logins. Hosted: Supabase Auth (email + password); the browser only ever talks to this server,
// which talks to Supabase. Local: the same screens, with passwords hashed in the users table.
// Either way the `users` row decides the role (admin or agent; "agent" is the stored name of the VA role).

type UserRecord = typeof users.$inferSelect;

export class AuthError extends Error {
  constructor(
    message: string,
    public status = 401,
  ) {
    super(message);
  }
}

export function toMe(u: UserRecord): Me {
  const role: Role = u.role === "admin" ? "admin" : "agent";
  return {
    id: u.id,
    name: u.name,
    firstName: u.firstName,
    email: u.email,
    role,
    shiftStart: u.shiftStart,
    shiftEnd: u.shiftEnd,
    permissions: resolvePermissions(role, u.permissions),
  };
}

export function toUserRow(u: UserRecord): UserRow {
  return { ...toMe(u), active: u.active, createdAt: u.createdAt.toISOString() };
}

// ---- local passwords and tokens ------------------------------------------------------------------

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32);
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const [scheme, saltHex, hashHex] = stored.split(":");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const hash = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), 32);
  const want = Buffer.from(hashHex, "hex");
  return want.length === hash.length && crypto.timingSafeEqual(want, hash);
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");

function signLocal(userId: number, ttlSeconds = 12 * 3600): { token: string; expiresAt: number } {
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = b64(JSON.stringify({ uid: userId, exp: expiresAt }));
  const sig = b64(crypto.createHmac("sha256", config.sessionSecret).update(payload).digest());
  return { token: `local.${payload}.${sig}`, expiresAt };
}

function verifyLocal(token: string): number | null {
  const [scheme, payload, sig] = token.split(".");
  if (scheme !== "local" || !payload || !sig) return null;
  const want = b64(crypto.createHmac("sha256", config.sessionSecret).update(payload).digest());
  if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  try {
    const p = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof p.uid !== "number" || typeof p.exp !== "number" || p.exp < Date.now() / 1000) return null;
    return p.uid;
  } catch {
    return null;
  }
}

// ---- Supabase Auth over REST -----------------------------------------------------------------------

async function supabase(path: string, init: { method?: string; body?: unknown; token?: string; service?: boolean }): Promise<{ status: number; json: any }> {
  const key = init.service ? config.supabaseServiceRoleKey : config.supabaseAnonKey;
  const res = await fetch(`${config.supabaseUrl}/auth/v1${path}`, {
    method: init.method ?? "GET",
    headers: {
      apikey: key,
      authorization: `Bearer ${init.token ?? key}`,
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { message: text.slice(0, 200) };
  }
  return { status: res.status, json };
}

const verified = new Map<string, { authId: string; until: number }>();

async function verifySupabase(token: string): Promise<string | null> {
  const key = crypto.createHash("sha256").update(token).digest("hex");
  const hit = verified.get(key);
  if (hit && hit.until > Date.now()) return hit.authId;
  const r = await supabase("/user", { token });
  if (r.status !== 200 || !r.json?.id) {
    verified.delete(key);
    return null;
  }
  if (verified.size > 500) verified.clear();
  verified.set(key, { authId: r.json.id, until: Date.now() + 60_000 });
  return r.json.id;
}

// ---- the service -----------------------------------------------------------------------------------

// How long the user behind a token is remembered. A change made through this service (a new role, a new
// password, switching a login off) clears it at once.
const USER_CACHE_MS = 30_000;

export class AuthService {
  private readonly known = new Map<string, { user: UserRecord; until: number }>();

  constructor(private readonly db: Db) {}

  private async cachedUser(key: string, read: () => Promise<UserRecord | undefined>): Promise<UserRecord | null> {
    const hit = this.known.get(key);
    if (hit && hit.until > Date.now()) return hit.user;
    const u = await read();
    if (!u || !u.active) {
      this.known.delete(key);
      return null;
    }
    if (this.known.size > 500) this.known.clear();
    this.known.set(key, { user: u, until: Date.now() + USER_CACHE_MS });
    return u;
  }

  get mode() {
    return authMode();
  }

  async login(email: string, password: string): Promise<LoginResponse> {
    const mail = email.trim().toLowerCase();
    if (!mail || !password) throw new AuthError("Email and password");
    if (this.mode === "supabase") {
      const r = await supabase("/token?grant_type=password", { method: "POST", body: { email: mail, password } });
      if (r.status !== 200 || !r.json?.access_token) throw new AuthError("Wrong email or password");
      const user = await this.userByAuthId(r.json.user?.id, mail);
      return {
        token: r.json.access_token,
        refreshToken: r.json.refresh_token ?? null,
        expiresAt: Math.floor(Date.now() / 1000) + Number(r.json.expires_in ?? 3600),
        user: toMe(user),
      };
    }
    const [u] = await this.db.select().from(users).where(sql`lower(${users.email}) = ${mail}`);
    if (!u || !u.active || !verifyPassword(password, u.passwordHash)) throw new AuthError("Wrong email or password");
    return { ...signLocal(u.id), refreshToken: null, user: toMe(u) };
  }

  async refresh(refreshToken: string): Promise<LoginResponse> {
    if (this.mode !== "supabase") throw new AuthError("Log in again");
    const r = await supabase("/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: refreshToken } });
    if (r.status !== 200 || !r.json?.access_token) throw new AuthError("Log in again");
    const user = await this.userByAuthId(r.json.user?.id, r.json.user?.email);
    return {
      token: r.json.access_token,
      refreshToken: r.json.refresh_token ?? null,
      expiresAt: Math.floor(Date.now() / 1000) + Number(r.json.expires_in ?? 3600),
      user: toMe(user),
    };
  }

  // The user behind a request's bearer token, or null.
  async userFromToken(token: string | undefined): Promise<UserRecord | null> {
    if (!token) return null;
    if (token.startsWith("local.")) {
      if (this.mode !== "local") return null;
      const uid = verifyLocal(token);
      if (uid == null) return null;
      return this.cachedUser(`local:${uid}`, async () => (await this.db.select().from(users).where(eq(users.id, uid)))[0]);
    }
    if (this.mode !== "supabase") return null;
    const authId = await verifySupabase(token);
    if (!authId) return null;
    return this.cachedUser(authId, async () => (await this.db.select().from(users).where(eq(users.authId, authId)))[0]);
  }

  private async userByAuthId(authId: string | undefined, email: string | undefined): Promise<UserRecord> {
    if (!authId) throw new AuthError("Wrong email or password");
    let [u] = await this.db.select().from(users).where(eq(users.authId, authId));
    if (!u && email) {
      // A user row created before the Supabase account existed: link them by email on first login.
      [u] = await this.db.select().from(users).where(sql`lower(${users.email}) = ${email.toLowerCase()}`);
      if (u && !u.authId) [u] = await this.db.update(users).set({ authId }).where(eq(users.id, u.id)).returning();
    }
    if (!u || !u.active) throw new AuthError("This account has no access to the platform", 403);
    return u;
  }

  // ---- user management (admin) ----

  async createUser(input: { email: string; password: string; firstName: string; lastName?: string; role: Role; shiftStart?: number; shiftEnd?: number }): Promise<UserRow> {
    const email = input.email.trim().toLowerCase();
    const firstName = input.firstName.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Enter a valid email");
    if (!firstName) throw new Error("First name");
    if ((input.password ?? "").length < 10) throw new Error("Password needs at least 10 characters");
    if (input.role !== "admin" && input.role !== "agent") throw new Error("Role is admin or VA");
    const [dupe] = await this.db.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${email}`);
    if (dupe) throw new Error("That email already has a login");
    let name = [firstName, input.lastName?.trim()].filter(Boolean).join(" ");
    const [sameName] = await this.db.select({ id: users.id }).from(users).where(eq(users.name, name));
    if (sameName) name = `${name} (${email})`;

    let authId: string | null = null;
    let passwordHash: string | null = null;
    if (this.mode === "supabase") {
      const r = await supabase("/admin/users", { method: "POST", service: true, body: { email, password: input.password, email_confirm: true } });
      if (r.status >= 300 || !r.json?.id) throw new Error(r.json?.msg || r.json?.message || r.json?.error_description || "Supabase refused to create the login");
      authId = r.json.id;
    } else passwordHash = hashPassword(input.password);

    const [row] = await this.db
      .insert(users)
      .values({ name, email, authId, passwordHash, role: input.role, firstName, shiftStart: input.shiftStart ?? 9, shiftEnd: input.shiftEnd ?? 17 })
      .returning();
    this.known.clear();
    return toUserRow(row);
  }

  async updateUser(
    id: number,
    patch: { firstName?: string; role?: Role; shiftStart?: number; shiftEnd?: number; active?: boolean; password?: string; permissions?: Partial<Record<PermissionKey, boolean>> },
  ): Promise<UserRow> {
    const [u] = await this.db.select().from(users).where(eq(users.id, id));
    if (!u) throw new Error("User not found");
    if (patch.role && patch.role !== "admin" && patch.role !== "agent") throw new Error("Role is admin or VA");
    // Role control: the switches sent are laid over the ones stored. A login that changes role starts with none.
    let permissions: Partial<Permissions> | null | undefined;
    if (patch.role && patch.role !== u.role) permissions = null;
    if (patch.permissions !== undefined) {
      if ((patch.role ?? u.role) === "admin") throw new Error("An admin already has every access");
      if (!patch.permissions || typeof patch.permissions !== "object" || Array.isArray(patch.permissions)) throw new Error("Unknown access");
      const next: Partial<Permissions> = { ...(permissions === null ? {} : (u.permissions ?? {})) };
      for (const [k, v] of Object.entries(patch.permissions)) {
        if (!isPermissionKey(k) || typeof v !== "boolean") throw new Error(`Unknown access: ${k}`);
        next[k] = v;
      }
      permissions = next;
    }
    if ((patch.role === "agent" || patch.active === false) && u.role === "admin") {
      const admins = await this.db.select({ id: users.id }).from(users).where(sql`${users.role} = 'admin' and ${users.active} = true`);
      if (admins.length <= 1) throw new Error("Keep at least one active admin");
    }
    let passwordHash: string | undefined;
    if (patch.password !== undefined) {
      if (patch.password.length < 10) throw new Error("Password needs at least 10 characters");
      if (this.mode === "supabase" && u.authId) {
        const r = await supabase(`/admin/users/${u.authId}`, { method: "PUT", service: true, body: { password: patch.password } });
        if (r.status >= 300) throw new Error(r.json?.msg || r.json?.message || "Supabase refused the new password");
      } else passwordHash = hashPassword(patch.password);
    }
    const [row] = await this.db
      .update(users)
      .set({
        firstName: patch.firstName?.trim() || undefined,
        role: patch.role,
        shiftStart: patch.shiftStart,
        shiftEnd: patch.shiftEnd,
        active: patch.active,
        passwordHash,
        permissions,
      })
      .where(eq(users.id, id))
      .returning();
    this.known.clear();
    return toUserRow(row);
  }

  async listUsers(): Promise<UserRow[]> {
    return (await this.db.select().from(users).orderBy(users.id)).map(toUserRow);
  }

  // First start with no users: create the admin named in the environment, so someone can log in.
  async bootstrapAdmin(): Promise<string | null> {
    const [any] = await this.db.select({ id: users.id }).from(users).where(sql`${users.email} is not null`).limit(1);
    if (any) return null;
    const localDefaults = this.mode === "local" && !config.hosted;
    const email = config.adminEmail || (localDefaults ? "admin@local" : "");
    const password = config.adminPassword || (localDefaults ? "change-me-now" : "");
    if (!email || !password) return null;
    const firstName = config.adminName || "Admin";
    if (this.mode === "supabase") {
      // The Supabase account may already exist (created by hand): link to it instead of failing.
      const r = await supabase("/admin/users", { method: "POST", service: true, body: { email, password, email_confirm: true } });
      let authId: string | null = r.json?.id ?? null;
      if (!authId) {
        const login = await supabase("/token?grant_type=password", { method: "POST", body: { email, password } });
        authId = login.json?.user?.id ?? null;
      }
      if (!authId) return null;
      await this.db.insert(users).values({ name: firstName, email, authId, role: "admin", firstName });
    } else {
      await this.db.insert(users).values({ name: firstName, email, passwordHash: hashPassword(password), role: "admin", firstName });
    }
    return email;
  }
}
