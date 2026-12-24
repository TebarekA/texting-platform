import type {
  Analytics,
  AuditRow,
  CampaignRestrictions,
  CampaignRow,
  ContactDetail,
  ContactListItem,
  ContactPage,
  EmailPreview,
  EventRow,
  HealthResponse,
  ImportMapping,
  ImportPreview,
  ImportSummary,
  InboxQuery,
  ListRow,
  LoginResponse,
  Me,
  NextText,
  NumberRow,
  OptOutSummary,
  SendResult,
  ServerFacts,
  SettingsShape,
  TasksResponse,
  TeamMember,
  TemplateCheck,
  TemplateRow,
  TemplateVersionRow,
  UndeliveredRow,
  UserRow,
  ImportStatus,
} from "../shared/types";

const SESSION_KEY = "texting.session";

interface Session {
  token: string;
  refreshToken: string | null;
  expiresAt: number;
  user: Me;
}

let session: Session | null = null;
let onLogout: (() => void) | null = null;

export function loadSession(): Session | null {
  if (session) return session;
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    session = raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    session = null;
  }
  return session;
}

function saveSession(s: Session | null) {
  session = s;
  try {
    if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else localStorage.removeItem(SESSION_KEY);
  } catch {
    // private window: the session lives for this tab only
  }
}

export function setLogoutHandler(fn: () => void) {
  onLogout = fn;
}

export function logout() {
  saveSession(null);
  onLogout?.();
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function raw<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
  const res = await fetch("/api" + path, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text.slice(0, 200) };
  }
  if (!res.ok) throw new ApiError(res.status, data?.error || data?.message || res.statusText);
  return data as T;
}

let refreshing: Promise<void> | null = null;

async function freshToken(): Promise<string | undefined> {
  const s = loadSession();
  if (!s) return undefined;
  const soon = s.expiresAt - Date.now() / 1000 < 120;
  if (soon && s.refreshToken) {
    refreshing ??= raw<LoginResponse>("POST", "/auth/refresh", { refreshToken: s.refreshToken })
      .then((r) => saveSession(r))
      .catch(() => undefined)
      .finally(() => {
        refreshing = null;
      });
    await refreshing;
  }
  return loadSession()?.token;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  try {
    return await raw<T>(method, path, body, await freshToken());
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) logout();
    throw e;
  }
}

const qs = (o: Record<string, unknown>) =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");

export const api = {
  login: async (email: string, password: string) => {
    const r = await raw<LoginResponse>("POST", "/auth/login", { email, password });
    saveSession(r);
    return r.user;
  },
  me: () => call<Me>("GET", "/auth/me"),
  health: () => raw<HealthResponse>("GET", "/health"),

  // work
  publicSettings: () => call<Partial<SettingsShape>>("GET", "/settings/public"),
  // `as`: an admin looking at a VA's lists.
  tasks: (as?: number | null) => call<TasksResponse>("GET", `/tasks?${qs({ as })}`),
  // Has anything changed since the last look, and is an import running: one small answer, asked every few seconds.
  pulse: () => call<{ pulse: number; importRunning: boolean }>("GET", "/pulse"),
  nextFirst: (campaignId?: number | null, templateId?: number | null) => call<{ next: NextText | null; blockers: string[] }>("GET", `/texts/next-first?${qs({ campaignId, templateId })}`),
  nextFollowup: (campaignId?: number | null) => call<{ next: NextText | null; blockers: string[] }>("GET", `/texts/next-followup?${qs({ campaignId })}`),
  myCampaigns: () => call<{ id: number; name: string; pending: number; templateIds: number[] }[]>("GET", "/texts/campaigns"),
  checkText: (text: string, kind: string, ownerId?: number) => call<TemplateCheck>("POST", "/texts/check", { text, kind, ownerId }),
  send: (input: { ownerId: number; kind: string; text: string; templateId?: number | null; followupId?: number | null; campaignId?: number | null; wantNext?: boolean; nextCampaignId?: number | null }) =>
    call<SendResult>("POST", "/texts/send", input),
  skip: (ownerId: number, campaignId: number) => call<{ ok: true }>("POST", "/texts/skip", { ownerId, campaignId }),
  // Inbox and Contacts come in pages of 200.
  inbox: (q: InboxQuery, page = 1) => call<ContactPage>("GET", `/inbox?${qs({ ...(q as Record<string, unknown>), page })}`),
  contacts: (q: { search?: string; status?: string; listId?: number; agentId?: number }, page = 1) => call<ContactPage>("GET", `/contacts?${qs({ ...q, page })}`),
  contact: (id: number, peek = false) => call<ContactDetail>("GET", `/contacts/${id}${peek ? "?peek=1" : ""}`),
  contactAction: <T = Record<string, unknown>>(id: number, action: string, body: unknown = {}) => call<T & { contact: ContactDetail }>("POST", `/contacts/${id}/${action}`, body),
  templates: (kind?: string) => call<TemplateRow[]>("GET", `/templates?${qs({ kind })}`),
  analytics: (from?: string, to?: string) => call<Analytics>("GET", `/analytics?${qs({ from, to })}`),

  // admin
  settings: () => call<SettingsShape>("GET", "/settings"),
  saveSettings: (patch: Partial<SettingsShape>) => call<SettingsShape>("PUT", "/settings", patch),
  server: () => call<ServerFacts>("GET", "/server"),
  numbers: () => call<NumberRow[]>("GET", "/numbers"),
  syncNumbers: () => call<{ total: number; eligible: number }>("POST", "/numbers/sync"),
  setNumberEnabled: (id: string, enabled: boolean) => call<{ ok: true }>("PATCH", `/numbers/${id}`, { enabled }),
  events: (limit = 30) => call<EventRow[]>("GET", `/events?limit=${limit}`),
  audit: (limit = 100) => call<AuditRow[]>("GET", `/audit?limit=${limit}`),
  users: () => call<UserRow[]>("GET", "/users"),
  createUser: (input: { email: string; password: string; firstName: string; lastName?: string; role: string; shiftStart?: number; shiftEnd?: number }) => call<UserRow>("POST", "/users", input),
  updateUser: (id: number, patch: Record<string, unknown>) => call<UserRow>("PATCH", `/users/${id}`, patch),
  // Names of the logins, for the VA pickers and filters; open to a VA whose switches need them (role control).
  team: () => call<TeamMember[]>("GET", "/team"),
  oversight: () => call<{ id: number; name: string; replies: number; leadsToSend: number; followupsDue: number; missingStatuses: number; oldestUnanswered: string | null }[]>("GET", "/oversight"),
  templateCheck: (body: string, kind: string) => call<TemplateCheck>("POST", "/templates/check", { body, kind }),
  createTemplate: (input: { name: string; kind: string; body: string; scriptStep?: string | null; simOnly?: boolean }) => call<TemplateRow>("POST", "/templates", input),
  updateTemplate: (id: number, patch: Record<string, unknown>) => call<TemplateRow>("PUT", `/templates/${id}`, patch),
  templateHistory: (id: number) => call<TemplateVersionRow[]>("GET", `/templates/${id}/history`),
  importTemplates: (kind: string, text: string) => call<{ added: number; skipped: { text: string; reason: string }[] }>("POST", "/templates/import", { kind, text }),
  importPreview: (csv: string, mapping?: ImportMapping) => call<ImportPreview>("POST", "/import/preview", { csv, mapping }),
  importCommit: (csv: string, mapping: ImportMapping, name: string, file: string) => call<{ listId: number; summary: ImportSummary }>("POST", "/import/commit", { csv, mapping, name, file }),
  importStatus: () => call<ImportStatus>("GET", "/import/status"),
  importCancel: () => call<{ ok: boolean }>("POST", "/import/cancel"),
  importHistory: (csv: string, mapping: ImportMapping, name: string, statusColumn?: string) =>
    call<{ rows: number; contacts: number; optedOut: number; skipped: number }>("POST", "/import/history", { csv, mapping, name, statusColumn }),
  lists: () => call<ListRow[]>("GET", "/lists"),
  deleteList: (id: number) => call<{ ok: true; contactsRemoved: number }>("DELETE", `/lists/${id}`),
  campaigns: () => call<CampaignRow[]>("GET", "/campaigns"),
  createCampaign: (input: { name: string; listIds: number[]; templateIds: number[]; agentIds: number[]; dailyTarget?: number; areaCode?: string; restrictions?: CampaignRestrictions | null; repeat?: boolean }) =>
    call<CampaignRow>("POST", "/campaigns", input),
  addCampaignLists: (id: number, listIds: number[]) => call<CampaignRow>("POST", `/campaigns/${id}/lists`, { listIds }),
  updateCampaign: (id: number, patch: Record<string, unknown>) => call<CampaignRow>("PATCH", `/campaigns/${id}`, patch),
  deleteCampaign: (id: number) => call<{ ok: true }>("DELETE", `/campaigns/${id}`),
  reassign: (ids: number[], userId: number | null) => call<{ ok: true; count: number }>("POST", "/contacts/reassign", { ids, userId }),
  reverseOptOut: (id: number, reason: string) => call<{ ok: true }>("POST", `/contacts/${id}/reverse-opt-out`, { reason }),
  resetContact: (id: number) => call<{ ok: true; messages: number }>("POST", `/contacts/${id}/reset`),
  optOuts: () => call<OptOutSummary>("GET", "/optouts"),
  waitingLeadsCsv: async () => {
    const res = await fetch("/api/crm/waiting.csv", { headers: { authorization: `Bearer ${await freshToken()}` } });
    return res.text();
  },
  flushLeads: () => call<{ sent: number; failed: number }>("POST", "/crm/flush"),
  weeklyEmail: () => call<EmailPreview>("GET", "/emails/weekly"),
  dailyEmail: () => call<EmailPreview>("GET", "/emails/daily"),
  undelivered: (from?: string, to?: string) => call<UndeliveredRow[]>("GET", `/analytics/undelivered?${qs({ from, to })}`),
  // Fetches a CSV with the login attached and hands it to the browser as a file.
  downloadCsv: async (path: string, filename: string) => {
    const res = await fetch(`/api${path}`, { headers: { authorization: `Bearer ${await freshToken()}` } });
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`);
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  simInbound: (from: string, text: string) => call<{ ok: true }>("POST", "/sim/inbound", { from, text }),
  simClear: () => call<{ messages: number; contactsReset: number; events: number; samples: number }>("POST", "/sim/clear"),
  simReset: () => call<{ messages: number; contactsReset: number; events: number; samples: number; people: number }>("POST", "/sim/reset"),
};
