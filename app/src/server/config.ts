import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(here, "../..");
export const REPO_ROOT = path.resolve(APP_ROOT, "..");

// Secrets live in the repo-root .env locally (gitignored) and in Railway service variables when hosted.
// Loaded once, never printed.
const envPath = process.env.ENV_FILE || path.join(REPO_ROOT, ".env");
if (fs.existsSync(envPath)) {
  try {
    process.loadEnvFile(envPath);
  } catch {
    // unreadable .env: run without it
  }
}

function list(v: string | undefined): string[] {
  return (v || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const dataDir = process.env.DATA_DIR || path.join(APP_ROOT, "data");

// Local logins are signed with a secret kept beside the local database. Hosted logins use Supabase Auth.
function localSessionSecret(): string {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = path.join(dataDir, "session-secret");
  try {
    if (fs.existsSync(file)) return fs.readFileSync(file, "utf8").trim();
    fs.mkdirSync(dataDir, { recursive: true });
    const secret = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(file, secret, { mode: 0o600 });
    return secret;
  } catch {
    return crypto.randomBytes(32).toString("hex");
  }
}

const onRailway = Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID);
// The repo-root .env also holds the hosted database and Supabase keys (for deploy tooling). A local run ignores
// them and stays on its own local database and local logins, unless LOCAL_USE_HOSTED_DB=1 says otherwise.
const useHosted = onRailway || process.env.LOCAL_USE_HOSTED_DB === "1";
const hostedOnly = (v: string | undefined) => (useHosted ? v || "" : "");

export const config = {
  port: Number(process.env.PORT || 3100),
  host: process.env.HOST || (onRailway ? "0.0.0.0" : "127.0.0.1"),
  hosted: onRailway,
  databaseUrl: hostedOnly(process.env.DATABASE_URL),
  dataDir,
  telnyxApiKey: process.env.TELNYX_API_KEY || "",
  telnyxPublicKey: process.env.TELNYX_PUBLIC_KEY || "",
  testPhones: list(process.env.TEST_PHONES),
  nodeEnv: process.env.NODE_ENV || "development",
  supabaseUrl: hostedOnly(process.env.SUPABASE_URL).replace(/\/+$/, ""),
  supabaseAnonKey: hostedOnly(process.env.SUPABASE_ANON_KEY),
  supabaseServiceRoleKey: hostedOnly(process.env.SUPABASE_SERVICE_ROLE_KEY),
  // Only used to create the first admin when the users table is empty.
  adminEmail: process.env.ADMIN_EMAIL || "",
  adminPassword: process.env.ADMIN_INITIAL_PASSWORD || "",
  adminName: process.env.ADMIN_NAME || "",
  get sessionSecret(): string {
    return (cachedSecret ??= localSessionSecret());
  },
  // This server's public https address, where Telnyx must deliver webhooks: PUBLIC_URL, else the domain Railway
  // gives the service. Empty on a laptop without a tunnel, and then the webhook is not set from here.
  get publicUrl(): string {
    const raw = (process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "")).trim().replace(/\/+$/, "");
    return /^https:\/\/\S+$/.test(raw) ? raw : "";
  },
};

let cachedSecret: string | null = null;

export function authMode(): "supabase" | "local" {
  return config.supabaseUrl && config.supabaseAnonKey && config.supabaseServiceRoleKey && process.env.AUTH_MODE !== "local" ? "supabase" : "local";
}
