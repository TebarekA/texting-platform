import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { CampaignRestrictions } from "../../shared/types";
import type { Permissions } from "../../shared/permissions";

const ts = (name: string) => timestamp(name, { withTimezone: true });

// People who log in. role: admin | agent (agent = the VA, the person who texts). auth_id = Supabase Auth user id (hosted); password_hash = local logins.
export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  name: text("name").notNull().unique(),
  email: text("email").unique(),
  authId: text("auth_id").unique(),
  role: text("role").default("agent").notNull(),
  firstName: text("first_name"),
  shiftStart: integer("shift_start").default(9).notNull(),
  shiftEnd: integer("shift_end").default(17).notNull(),
  active: boolean("active").default(true).notNull(),
  passwordHash: text("password_hash"),
  // Role control: the switches an admin turned on for a VA login. NULL = none.
  permissions: jsonb("permissions").$type<Partial<Permissions>>(),
  createdAt: ts("created_at").defaultNow().notNull(),
});

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: ts("updated_at").defaultNow().notNull(),
});

// Our Telnyx numbers, synced from the account. `enabled` is the platform's own switch.
export const numbers = pgTable("numbers", {
  id: text("id").primaryKey(),
  phone: text("phone").notNull().unique(),
  status: text("status"),
  profileId: text("profile_id"),
  profileName: text("profile_name"),
  campaignTcrId: text("campaign_tcr_id"),
  campaignStatus: text("campaign_status"),
  tags: jsonb("tags").$type<string[]>().default([]).notNull(),
  health: jsonb("health"),
  enabled: boolean("enabled").default(false).notNull(),
  pausedReason: text("paused_reason"),
  dailyCap: integer("daily_cap"),
  syncedAt: ts("synced_at"),
  createdAt: ts("created_at").defaultNow().notNull(),
});

// A contact = one owner, with all their phones and properties. One status per contact.
export const owners = pgTable(
  "owners",
  {
    id: serial("id").primaryKey(),
    fullName: text("full_name").notNull(),
    firstName: text("first_name"),
    lastName: text("last_name"),
    mailingAddress: text("mailing_address"),
    mailingCity: text("mailing_city"),
    mailingState: text("mailing_state"),
    mailingZip: text("mailing_zip"),
    createdAt: ts("created_at").defaultNow().notNull(),
    // workflow state
    status: text("status").default("new").notNull(),
    statusSetBy: text("status_set_by"),
    statusSetAt: ts("status_set_at"),
    assignedUserId: integer("assigned_user_id"),
    firstCampaignId: integer("first_campaign_id"),
    firstTextAt: ts("first_text_at"),
    ourNumber: text("our_number"),
    cbTimelineAt: ts("cb_timeline_at"),
    cbConditionAt: ts("cb_condition_at"),
    cbMotivationAt: ts("cb_motivation_at"),
    cbPriceAt: ts("cb_price_at"),
    unread: boolean("unread").default(false).notNull(),
    unanswered: boolean("unanswered").default(false).notNull(),
    unansweredSince: ts("unanswered_since"),
    lastInboundAt: ts("last_inbound_at"),
    lastOutboundAt: ts("last_outbound_at"),
    lastMessageAt: ts("last_message_at"),
    snoozeUntil: ts("snooze_until"),
    excludedReason: text("excluded_reason"),
    crmSentAt: ts("crm_sent_at"),
    source: text("source"),
  },
  (t) => [index("owners_status_idx").on(t.status), index("owners_assigned_idx").on(t.assignedUserId), index("owners_unanswered_idx").on(t.unanswered)],
);

export const properties = pgTable(
  "properties",
  {
    id: serial("id").primaryKey(),
    ownerId: integer("owner_id")
      .references(() => owners.id)
      .notNull(),
    address: text("address").notNull(),
    city: text("city"),
    state: text("state"),
    zip: text("zip"),
    parcelId: text("parcel_id"),
    createdAt: ts("created_at").defaultNow().notNull(),
  },
  (t) => [index("properties_owner_idx").on(t.ownerId)],
);

// Each phone number belongs to one contact only. status: active | failed | wrong_number | opted_out
export const phones = pgTable(
  "phones",
  {
    id: serial("id").primaryKey(),
    ownerId: integer("owner_id").references(() => owners.id),
    phone: text("phone").notNull(),
    status: text("status").default("active").notNull(),
    position: integer("position").default(1).notNull(),
    lineType: text("line_type"),
    createdAt: ts("created_at").defaultNow().notNull(),
  },
  (t) => [uniqueIndex("phones_phone_idx").on(t.phone), index("phones_owner_idx").on(t.ownerId)],
);

export const lists = pgTable("lists", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  sourceFile: text("source_file"),
  rowCount: integer("row_count").default(0).notNull(),
  importedBy: text("imported_by"),
  importedAt: ts("imported_at").defaultNow().notNull(),
  summary: jsonb("summary"),
});

// Every list a contact appeared in. `isNew` = this list created the contact.
export const listMembers = pgTable(
  "list_members",
  {
    listId: integer("list_id")
      .references(() => lists.id)
      .notNull(),
    ownerId: integer("owner_id")
      .references(() => owners.id)
      .notNull(),
    isNew: boolean("is_new").default(true).notNull(),
  },
  (t) => [primaryKey({ columns: [t.listId, t.ownerId] })],
);

// status: active | paused | done. restrictions: null = the defaults in Settings → Restrictions; an object = this
// campaign's own values for the per-campaign keys. hours_start/hours_end are older and unused.
export const campaigns = pgTable("campaigns", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  status: text("status").default("active").notNull(),
  areaCode: text("area_code").default("555").notNull(),
  dailyTarget: integer("daily_target").default(500).notNull(),
  hoursStart: integer("hours_start").default(9).notNull(),
  hoursEnd: integer("hours_end").default(19).notNull(),
  templateIds: jsonb("template_ids").$type<number[]>().default([]).notNull(),
  agentIds: jsonb("agent_ids").$type<number[]>().default([]).notNull(),
  restrictions: jsonb("restrictions").$type<CampaignRestrictions>(),
  // Evergreen: the campaign re-queues its own contacts when their repeat gap has passed.
  repeat: boolean("repeat").default(false).notNull(),
  createdBy: text("created_by"),
  createdAt: ts("created_at").defaultNow().notNull(),
});

export const campaignLists = pgTable(
  "campaign_lists",
  {
    campaignId: integer("campaign_id")
      .references(() => campaigns.id)
      .notNull(),
    listId: integer("list_id")
      .references(() => lists.id)
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.campaignId, t.listId] })],
);

// One target per contact per campaign. state: pending | waiting (repeat gap not over, see wait_until) | sent | skipped | suppressed
export const campaignTargets = pgTable(
  "campaign_targets",
  {
    id: serial("id").primaryKey(),
    campaignId: integer("campaign_id")
      .references(() => campaigns.id)
      .notNull(),
    ownerId: integer("owner_id")
      .references(() => owners.id)
      .notNull(),
    phoneId: integer("phone_id").references(() => phones.id),
    state: text("state").default("pending").notNull(),
    reason: text("reason"),
    messageId: integer("message_id"),
    waitUntil: ts("wait_until"),
    updatedAt: ts("updated_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("campaign_targets_owner_unique").on(t.campaignId, t.ownerId),
    index("campaign_targets_state_idx").on(t.campaignId, t.state),
  ],
);

// kind: first_text | no_response_followup | quick_reply. simOnly = placeholder wording, never used in live sends.
export const templates = pgTable("templates", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  kind: text("kind").default("first_text").notNull(),
  body: text("body").notNull(),
  active: boolean("active").default(true).notNull(),
  scriptStep: text("script_step"),
  version: integer("version").default(1).notNull(),
  simOnly: boolean("sim_only").default(false).notNull(),
  updatedBy: text("updated_by"),
  updatedAt: ts("updated_at"),
  createdAt: ts("created_at").defaultNow().notNull(),
});

// Every saved wording of a template, so analytics stay tied to the text that was sent.
export const templateVersions = pgTable(
  "template_versions",
  {
    id: serial("id").primaryKey(),
    templateId: integer("template_id")
      .references(() => templates.id)
      .notNull(),
    version: integer("version").notNull(),
    name: text("name").notNull(),
    body: text("body").notNull(),
    editedBy: text("edited_by"),
    at: ts("at").defaultNow().notNull(),
  },
  (t) => [uniqueIndex("template_versions_unique").on(t.templateId, t.version)],
);

// Deprecated since the workflow build: threads are per contact now (messages.owner_id). Kept for old rows.
export const conversations = pgTable(
  "conversations",
  {
    id: serial("id").primaryKey(),
    phoneId: integer("phone_id")
      .references(() => phones.id)
      .notNull(),
    ownerId: integer("owner_id").references(() => owners.id),
    ourNumber: text("our_number"),
    status: text("status").default("no_status").notNull(),
    unread: boolean("unread").default(false).notNull(),
    lastMessageAt: ts("last_message_at"),
    lastInboundAt: ts("last_inbound_at"),
    followUpCount: integer("follow_up_count").default(0).notNull(),
    followUpDue: date("follow_up_due"),
    recontactDate: date("recontact_date"),
    updatedAt: ts("updated_at").defaultNow().notNull(),
  },
  (t) => [uniqueIndex("conversations_phone_idx").on(t.phoneId), index("conversations_status_idx").on(t.status)],
);

// direction: outbound | inbound. status: queued | sent | delivered | failed | received
// kind: first_text | no_response_followup | reply | conversation_followup | inbound
export const messages = pgTable(
  "messages",
  {
    id: serial("id").primaryKey(),
    telnyxId: text("telnyx_id"),
    conversationId: integer("conversation_id").references(() => conversations.id),
    ownerId: integer("owner_id").references(() => owners.id),
    phoneId: integer("phone_id").references(() => phones.id),
    campaignId: integer("campaign_id").references(() => campaigns.id),
    templateId: integer("template_id").references(() => templates.id),
    templateVersion: integer("template_version"),
    kind: text("kind"),
    optOutLine: text("opt_out_line"),
    direction: text("direction").notNull(),
    fromNumber: text("from_number").notNull(),
    toNumber: text("to_number").notNull(),
    text: text("text").notNull(),
    status: text("status").notNull(),
    errorCode: text("error_code"),
    errorText: text("error_text"),
    carrier: text("carrier"),
    lineType: text("line_type"),
    parts: integer("parts"),
    cost: numeric("cost", { precision: 10, scale: 5 }),
    sentBy: text("sent_by"),
    sentByUserId: integer("sent_by_user_id"),
    clickedAt: ts("clicked_at"),
    sentAt: ts("sent_at"),
    completedAt: ts("completed_at"),
    createdAt: ts("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("messages_telnyx_id_idx").on(t.telnyxId),
    index("messages_conversation_idx").on(t.conversationId),
    index("messages_owner_idx").on(t.ownerId),
    index("messages_from_created_idx").on(t.fromNumber, t.createdAt),
  ],
);

// Scheduled follow-ups. kind: no_response (one, from the library) | conversation (two, written by the VA).
export const followups = pgTable(
  "followups",
  {
    id: serial("id").primaryKey(),
    ownerId: integer("owner_id")
      .references(() => owners.id)
      .notNull(),
    kind: text("kind").notNull(),
    number: integer("number").default(1).notNull(),
    dueAt: ts("due_at").notNull(),
    sentAt: ts("sent_at"),
    cancelledAt: ts("cancelled_at"),
    cancelReason: text("cancel_reason"),
    messageId: integer("message_id"),
    createdAt: ts("created_at").defaultNow().notNull(),
  },
  (t) => [index("followups_owner_idx").on(t.ownerId), index("followups_due_idx").on(t.dueAt)],
);

// Every status change: who, from, to, when. source: agent (the VA) | platform | admin
export const statusHistory = pgTable(
  "status_history",
  {
    id: serial("id").primaryKey(),
    ownerId: integer("owner_id")
      .references(() => owners.id)
      .notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status").notNull(),
    byUser: text("by_user"),
    source: text("source").notNull(),
    reason: text("reason"),
    at: ts("at").defaultNow().notNull(),
  },
  (t) => [index("status_history_owner_idx").on(t.ownerId)],
);

// Checkbox ticks and unticks with timestamps (kept for the phase-2 comparison).
export const checkboxEvents = pgTable("checkbox_events", {
  id: serial("id").primaryKey(),
  ownerId: integer("owner_id")
    .references(() => owners.id)
    .notNull(),
  box: text("box").notNull(),
  ticked: boolean("ticked").notNull(),
  byUser: text("by_user"),
  at: ts("at").defaultNow().notNull(),
});

// A VA's decision on a Lead: sending to the CRM is the VA's act, with a reason; so is holding.
// decision: send | hold. reason: three_of_four | two_plus_motivation | phone_call | other
export const leadDecisions = pgTable(
  "lead_decisions",
  {
    id: serial("id").primaryKey(),
    ownerId: integer("owner_id")
      .references(() => owners.id)
      .notNull(),
    decision: text("decision").notNull(),
    reason: text("reason").notNull(),
    note: text("note"),
    byUser: text("by_user"),
    at: ts("at").defaultNow().notNull(),
  },
  (t) => [index("lead_decisions_owner_idx").on(t.ownerId)],
);

// Permanent history. source: keyword | ai | manual | start | history_import | telnyx_block (Telnyx blocked the
// sender after a stop request the platform did not catch) | telnyx_refused (Telnyx refused a text with 40300)
export const optOuts = pgTable(
  "opt_outs",
  {
    id: serial("id").primaryKey(),
    phone: text("phone").notNull(),
    source: text("source").notNull(),
    keyword: text("keyword"),
    ourNumber: text("our_number"),
    note: text("note"),
    at: ts("at").defaultNow().notNull(),
  },
  (t) => [index("opt_outs_phone_idx").on(t.phone)],
);

// Every raw webhook (and every simulated one).
export const events = pgTable(
  "events",
  {
    id: serial("id").primaryKey(),
    telnyxEventId: text("telnyx_event_id"),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload").notNull(),
    signatureValid: boolean("signature_valid"),
    simulated: boolean("simulated").default(false).notNull(),
    processed: boolean("processed").default(false).notNull(),
    error: text("error"),
    receivedAt: ts("received_at").defaultNow().notNull(),
  },
  (t) => [uniqueIndex("events_telnyx_id_idx").on(t.telnyxEventId)],
);

// One row per Eastern day the nightly check has compared with Telnyx's own message records: what Telnyx charged
// (texts in and out, its own confirmations and the AI detection fee) and what the check found and repaired.
// A row of zeros still means "checked".
export const telnyxDaily = pgTable("telnyx_daily", {
  day: date("day").primaryKey(),
  cost: numeric("cost", { precision: 12, scale: 5 }).default("0").notNull(),
  outbound: integer("outbound").default(0).notNull(),
  inbound: integer("inbound").default(0).notNull(),
  autoReplies: integer("auto_replies").default(0).notNull(),
  unknownOutbound: integer("unknown_outbound").default(0).notNull(),
  replayedInbound: integer("replayed_inbound").default(0).notNull(),
  optedOut: integer("opted_out").default(0).notNull(),
  notSent: integer("not_sent").default(0).notNull(),
  checkedAt: ts("checked_at").defaultNow().notNull(),
});

export const auditLog = pgTable("audit_log", {
  id: serial("id").primaryKey(),
  userName: text("user_name"),
  action: text("action").notNull(),
  detail: jsonb("detail"),
  at: ts("at").defaultNow().notNull(),
});
