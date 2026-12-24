import type { Permissions } from "./permissions";

export type TelnyxMode = "live" | "simulated";
// Activation status: simulation = nothing is sent · testing = real texts to TEST_PHONES only · live = the numbers on the lists
export type Activation = "simulation" | "testing" | "live";
// "agent" is the stored name of the VA role (the person who texts). Screens and messages say VA.
export type Role = "admin" | "agent";

export interface Me {
  id: number;
  name: string;
  firstName: string | null;
  email: string | null;
  role: Role;
  shiftStart: number;
  shiftEnd: number;
  // Role control: what this login may do beyond texting (all true for an admin).
  permissions: Permissions;
}

// A login as the pickers show it (move contacts to, a campaign's VAs): no email, no shift.
export interface TeamMember {
  id: number;
  name: string;
  firstName: string | null;
  role: Role;
  active: boolean;
}

export interface UserRow extends Me {
  active: boolean;
  createdAt: string;
}

export interface LoginResponse {
  token: string;
  refreshToken: string | null;
  expiresAt: number;
  user: Me;
}

export interface NumberRow {
  id: string;
  phone: string;
  status: string | null;
  profileId: string | null;
  profileName: string | null;
  campaignTcrId: string | null;
  campaignStatus: string | null;
  tags: string[];
  enabled: boolean;
  pausedReason: string | null;
  dailyCap: number | null;
  sentToday: number;
  syncedAt: string | null;
}

export interface ScriptStep {
  id: string;
  label: string;
  checkbox?: string;
}

export interface SettingsShape {
  activation: Activation;
  // Content rules
  companyNames: string[];
  optOutLines: string[];
  bannedWords: string[];
  // Sending rules
  quietHoursStart: number;
  quietHoursEnd: number;
  timeZone: string;
  holidays: { date: string; name: string }[];
  burstSize: number;
  cooldownMinutes: number;
  perNumberDailyCap: number;
  globalDailyCap: number;
  tmobileDailyCap: number;
  autoPauseMinDelivery: number;
  autoPauseWindow: number;
  autoPauseMinSent: number;
  // A template or number is flagged when its opt-out rate is this many times the average of the period shown.
  stopAlertFactor: number;
  approvedCampaigns: string[];
  platformProfileIds: string[];
  // Workflow
  minTemplatesPerCampaign: number;
  maxTemplatesPerCampaign: number;
  noResponseFollowupDays: number;
  // the team's follow-up flow: nudge 1 the next sending day after the day's close, nudge 2 this many sending
  // days after nudge 1, then "No Response · went quiet" this many days after nudge 2 with no reply.
  conversationFollowup2Days: number;
  quietAfterFollowup2Days: number;
  // Repeat campaigns: days after the last text before a contact in that status may get a new first text.
  rehashNoResponseDays: number;
  rehashQuietDays: number;
  rehashNotInterestedDays: number;
  leadCheckboxes: number;
  scriptSteps: ScriptStep[];
  targetReplyMinutesOnShift: number;
  targetReplyMinutesNextShift: number;
  targetFirstTextsPerDay: number;
  // Hand-off and email
  crmEnabled: boolean;
  crmWebhookUrl: string;
  // Calls to the texting numbers forward to the company's phone system. Empty = not set.
  callForwardTo: string;
  weeklyEmailTo: string;
  dailyEmailTo: string;
  importMappings: Record<string, ImportMapping>;
}

// Plan item B: the restriction keys a campaign may carry its own values for ("Custom"). Everything else in
// Settings → Restrictions is account-wide: the numbers, caps and pacing protect the account as a whole.
export type CampaignRestrictionKey =
  | "quietHoursStart"
  | "quietHoursEnd"
  | "optOutLines"
  | "bannedWords"
  | "companyNames"
  | "minTemplatesPerCampaign"
  | "maxTemplatesPerCampaign"
  | "noResponseFollowupDays"
  | "conversationFollowup2Days"
  | "quietAfterFollowup2Days"
  | "rehashNoResponseDays"
  | "rehashQuietDays"
  | "rehashNotInterestedDays"
  | "leadCheckboxes";
export type CampaignRestrictions = Partial<Pick<SettingsShape, CampaignRestrictionKey>>;

export interface HealthResponse {
  ok: boolean;
  mode: TelnyxMode;
  activation: Activation;
  testPhonesOnly: boolean;
  hasApiKey: boolean;
  signatureCheck: boolean;
  db: string;
  auth: "supabase" | "local";
  time: string;
}

// What the Settings screen shows about the server itself. `webhooks`: the platform's Telnyx profiles and whether
// their replies are delivered to this server (`ok`).
export interface ServerFacts {
  hosted: boolean;
  testPhones: number;
  auth: "supabase" | "local";
  publicUrl: string | null;
  webhooks: { id: string; name: string; webhookUrl: string | null; ok: boolean }[];
}

export interface EventRow {
  id: number;
  telnyxEventId: string | null;
  eventType: string;
  simulated: boolean;
  signatureValid: boolean | null;
  processed: boolean;
  error: string | null;
  receivedAt: string;
  summary: string;
}

// ---- templates ------------------------------------------------------------------------------------

export type TemplateKind = "first_text" | "no_response_followup" | "quick_reply";

export interface TemplateRow {
  id: number;
  name: string;
  kind: TemplateKind | string;
  body: string;
  active: boolean;
  scriptStep: string | null;
  version: number;
  simOnly: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
  createdAt: string;
}

export interface TemplateVersionRow {
  version: number;
  name: string;
  body: string;
  editedBy: string | null;
  at: string;
}

export interface TemplateCheck {
  ok: boolean;
  errors: string[];
  warnings: string[];
  chars: number;
  segments: number;
  encoding: "GSM-7" | "UCS-2";
}

// ---- import -------------------------------------------------------------------------------------------

export interface ImportMapping {
  fullName?: string;
  firstName?: string;
  lastName?: string;
  mailingAddress?: string;
  mailingCity?: string;
  mailingState?: string;
  mailingZip?: string;
  propertyAddress?: string;
  propertyCity?: string;
  propertyState?: string;
  propertyZip?: string;
  parcelId?: string;
  dnc?: string;
  phones: string[];
  phoneTypes?: Record<string, string>;
}

export interface ImportRowNote {
  row: number;
  name: string;
  detail: string;
}

export interface ImportSummary {
  rows: number;
  newContacts: number;
  existingContacts: number;
  duplicatesInFile: number;
  invalidNumbers: number;
  landlines: number;
  optedOut: number;
  noUsablePhone: number;
  phonesAdded: number;
  propertiesAdded: number;
  details: {
    newContacts: ImportRowNote[];
    existingContacts: ImportRowNote[];
    duplicatesInFile: ImportRowNote[];
    invalidNumbers: ImportRowNote[];
    landlines: ImportRowNote[];
    optedOut: ImportRowNote[];
    noUsablePhone: ImportRowNote[];
  };
}

export interface ImportPreview {
  headers: string[];
  mapping: ImportMapping;
  summary: ImportSummary;
}

export interface ListRow {
  id: number;
  name: string;
  importedAt: string;
  importedBy: string | null;
  rows: number;
  contacts: number;
  newContacts: number;
  inCampaign: string | null;
  // Every contact on it is practice data: hidden in Live.
  practice: boolean;
}

// ---- campaigns ----------------------------------------------------------------------------------------

export interface CampaignRow {
  id: number;
  name: string;
  status: string;
  areaCode: string;
  dailyTarget: number;
  templateIds: number[];
  agentIds: number[];
  agents: string[];
  lists: string[];
  total: number;
  sent: number;
  pending: number;
  waiting: number;
  suppressed: number;
  skipped: number;
  sentToday: number;
  daysLeft: number | null;
  createdAt: string;
  problems: string[];
  // null = follows Settings → Restrictions; an object = this campaign's own values for those keys.
  restrictions: CampaignRestrictions | null;
  // Evergreen: re-queues its own contacts when their repeat gap has passed.
  repeat: boolean;
  // Every contact in it is practice data (samples or numbers nobody can own): hidden in Live.
  practice: boolean;
}

// ---- contacts, inbox, tasks -----------------------------------------------------------------------------

export interface ContactListItem {
  id: number;
  name: string;
  phone: string | null;
  status: string;
  unread: boolean;
  unanswered: boolean;
  unansweredSince: string | null;
  lastText: string | null;
  lastDirection: string | null;
  lastMessageAt: string | null;
  checkboxes: number;
  assignedUserId: number | null;
  assignedName: string | null;
  campaignName: string | null;
  snoozeUntil: string | null;
}

export interface MessageRow {
  id: number;
  direction: string;
  kind: string | null;
  text: string;
  status: string;
  errorCode: string | null;
  sentBy: string | null;
  phone: string;
  at: string;
}

export interface PhoneRow {
  id: number;
  phone: string;
  status: string;
  position: number;
  lineType: string | null;
}

export interface PropertyRow {
  id: number;
  address: string;
  city: string | null;
  state: string | null;
  zip: string | null;
}

export interface FollowupRow {
  id: number;
  kind: string;
  number: number;
  dueAt: string;
  sentAt: string | null;
  cancelledAt: string | null;
}

export interface StatusHistoryRow {
  from: string | null;
  to: string;
  by: string | null;
  source: string;
  reason: string | null;
  at: string;
}

export interface ContactDetail {
  id: number;
  fullName: string;
  firstName: string | null;
  lastName: string | null;
  mailingAddress: string | null;
  mailingCity: string | null;
  mailingState: string | null;
  mailingZip: string | null;
  status: string;
  assignedUserId: number | null;
  assignedName: string | null;
  campaign: { id: number; name: string } | null;
  ourNumber: string | null;
  unanswered: boolean;
  snoozeUntil: string | null;
  excludedReason: string | null;
  checkboxes: Record<string, string | null>;
  phones: PhoneRow[];
  properties: PropertyRow[];
  lists: { id: number; name: string; importedAt: string }[];
  messages: MessageRow[];
  followups: FollowupRow[];
  history: StatusHistoryRow[];
  canText: { ok: boolean; reason: string | null };
  nextStep: string | null;
  optedOutNote: string | null;
  // The latest decision on this contact as a Lead (send / hold), if any.
  leadDecision: LeadDecisionRow | null;
}

export interface LeadDecisionRow {
  decision: "send" | "hold";
  reason: string;
  note: string | null;
  by: string | null;
  at: string;
}

// One text waiting for a click: a first text or a no-response follow-up.
export interface NextText {
  kind: "first_text" | "no_response_followup";
  ownerId: number;
  followupId: number | null;
  campaignId: number | null;
  campaignName: string | null;
  name: string;
  firstName: string | null;
  phone: string;
  template: { id: number; name: string } | null;
  text: string;
  optOutLine: string | null;
  from: string | null;
  check: TemplateCheck;
  remaining: number;
}

export interface SendCounters {
  sentToday: number;
  target: number;
  capacity: number;
  numbersOn: number;
  globalSentToday: number;
  globalCap: number;
  queued: number;
  burstRemaining: number;
  cooldownSeconds: number;
  tmobileToday: number;
}

export interface FollowupItem extends ContactListItem {
  followupId: number;
  followupNumber: number;
  dueAt: string;
}

export interface TasksResponse {
  mode: TelnyxMode;
  activation: Activation;
  sending: { ok: boolean; reason: string | null; nextAllowedAt: string | null };
  replies: ContactListItem[];
  // Leads (3 of 4 answers) the VA has not yet sent or held.
  leadsToSend: ContactListItem[];
  followupsDue: FollowupItem[];
  missingStatuses: ContactListItem[];
  // Per campaign of the contact, longest waiting first; id 0 is contacts whose campaign no longer exists.
  noResponseFollowups: { count: number; campaigns: { id: number; name: string; due: number }[] };
  newFirstTexts: { count: number; campaigns: { id: number; name: string; pending: number }[] };
  counters: SendCounters;
  last: { to: string; status: string; at: string; errorCode: string | null }[];
}

export interface SendResult {
  messageId: number;
  status: string;
  errorCode: string | null;
  errorText: string | null;
  // The next owner of the same list, so the screen needs no second request (first texts and no-response follow-ups).
  next?: NextText | null;
  blockers?: string[];
}

// One page of the Inbox or of Contacts. `more` says a next page exists.
export interface ContactPage {
  items: ContactListItem[];
  page: number;
  // rows a full page holds
  size: number;
  more: boolean;
}

export type InboxFilter = "all" | "unread" | "unanswered" | "opted_out" | "excluded";

export interface InboxQuery {
  filter?: InboxFilter;
  status?: string;
  agentId?: number;
  campaignId?: number;
  search?: string;
  firstFrom?: string;
  firstTo?: string;
  lastFrom?: string;
  lastTo?: string;
}

export interface OptOutSummary {
  // People who asked to stop and have not opted back in, counted by phone number.
  total: number;
  last30Days: number;
  // When a file of earlier opt-outs (previous tool history) was last imported, if ever.
  lastImportAt: string | null;
}

// ---- analytics -----------------------------------------------------------------------------------------

export interface DateRange {
  from: string;
  to: string;
}

export interface Funnel {
  texted: number;
  delivered: number;
  // Everyone who wrote back, stop requests included.
  replied: number;
  // Those who wrote back and did not opt out.
  repliedNoOptOut: number;
  interested: number;
  leads: number;
  sentToCrm: number;
  optedOut: number;
  optOutRate: number | null;
  cost: number;
  costPerLead: number | null;
}

export interface CampaignAnalyticsRow extends Funnel {
  id: number;
  name: string;
}

export interface TemplateAnalyticsRow {
  id: number;
  name: string;
  kind: string;
  active: boolean;
  sent: number;
  delivered: number;
  failed: number;
  deliveryRate: number | null;
  // Replied, excluding opt-outs: the figure the ranking uses.
  responseRate: number | null;
  // Replied, including opt-outs.
  responseRateAll: number | null;
  optOutRate: number | null;
  leads: number;
  campaigns: string[];
  stopAlert: boolean;
}

export interface AgentAnalyticsRow {
  id: number;
  name: string;
  role: string;
  firstTexts: number;
  firstTextsTarget: number;
  repliesSent: number;
  medianReplyMinutesOnShift: number | null;
  medianReplyMinutesOffShift: number | null;
  repliesWithinTarget: number | null;
  unansweredNow: number;
  oldestUnansweredAt: string | null;
  followupsDue: number;
  followupsSent: number;
  missingStatuses: number;
  leads: number;
}

export interface NumberAnalyticsRow {
  phone: string;
  enabled: boolean;
  pausedReason: string | null;
  sent: number;
  delivered: number;
  failed: number;
  deliveryRate: number | null;
  recentRate: number | null;
  recentCount: number;
  optOuts: number;
  optOutRate: number | null;
  stopAlert: boolean;
}

export interface FailureRow {
  code: string;
  meaning: string;
  category: "setup" | "list" | "blocked" | "other";
  count: number;
}

// What Telnyx charged for the days of the range, read from its own records by the nightly check. Days not checked
// yet are counted from the platform's own figures and named, so the total is never silently incomplete.
export interface ChargedCost {
  total: number;
  checkedDays: number;
  uncheckedDays: number;
  unchecked: number;
  lastCheckedDay: string | null;
}

export interface Analytics {
  range: DateRange;
  overview: Funnel;
  charged: ChargedCost | null;
  campaigns: CampaignAnalyticsRow[];
  templates: TemplateAnalyticsRow[];
  agents: AgentAnalyticsRow[];
  numbers: NumberAnalyticsRow[] | null;
  failures: FailureRow[];
  // Why leads were sent or held, counted (admin).
  leadReasons: { decision: string; reason: string; count: number }[];
}

// One undelivered (failed) outbound text, with who it was for and the error in plain words.
export interface UndeliveredRow {
  id: number;
  at: string;
  to: string;
  from: string;
  kind: string | null;
  contact: string | null;
  address: string | null;
  code: string | null;
  meaning: string;
  text: string | null;
}

export interface EmailPreview {
  to: string;
  subject: string;
  text: string;
}

export interface AuditRow {
  id: number;
  at: string;
  user: string | null;
  action: string;
  detail: unknown;
}

// The running import (one at a time), as every screen sees it.
export interface ImportJobView {
  id: number;
  name: string;
  by: string;
  startedAt: string;
  phase: string;
  done: number;
  total: number;
  percent: number | null;
  cancelRequested: boolean;
}
export interface ImportJobResult {
  id: number;
  name: string;
  by: string;
  startedAt: string;
  finishedAt: string;
  outcome: "done" | "failed" | "cancelled";
  detail: string;
}
export interface ImportStatus {
  running: boolean;
  job: ImportJobView | null;
  last: ImportJobResult | null;
}
