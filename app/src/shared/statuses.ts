// The status list .
// Keys are stable; labels live here only.
// group: auto = set by the platform · agent = set by the VA (or by the platform at the end of the day) · outcome = VA-only outcomes · closed = no more texts
export const STATUSES = [
  { id: "new", label: "Not texted yet", group: "auto" },
  { id: "no_response", label: "No Response", group: "auto" },
  { id: "no_status", label: "No Status", group: "auto" },
  { id: "followup", label: "Follow-Up", group: "agent" },
  { id: "no_response_quiet", label: "No Response · went quiet", group: "auto" },
  { id: "interested", label: "Interested", group: "agent" },
  { id: "lead", label: "Lead", group: "auto" },
  { id: "sent_to_crm", label: "Sent to the CRM", group: "auto" },
  { id: "failed_text", label: "Failed Text", group: "auto" },
  { id: "not_interested", label: "Not interested", group: "outcome" },
  { id: "sold", label: "Sold", group: "outcome" },
  { id: "listed", label: "Listed", group: "outcome" },
  { id: "opted_out", label: "Opted Out", group: "closed" },
  { id: "excluded_wrong_number", label: "Excluded: wrong number", group: "closed" },
  { id: "excluded_hostile", label: "Excluded: hostile", group: "closed" },
  { id: "excluded_other", label: "Excluded: other", group: "closed" },
] as const;

export type StatusId = (typeof STATUSES)[number]["id"];

export const STATUS_IDS: string[] = STATUSES.map((s) => s.id);

// Earlier keys, so old rows and old screens still read.
export const OLD_STATUS_KEYS: Record<string, StatusId> = {
  pending_first_reply: "no_response",
  pending_first_reply_fu1: "no_response",
  first_reply_received: "no_status",
  stopped_replying_fu1: "followup",
  stopped_replying_fu2: "followup",
};

export function statusLabel(id: string): string {
  const key = OLD_STATUS_KEYS[id] ?? id;
  return STATUSES.find((s) => s.id === key)?.label ?? id.replace(/_/g, " ");
}

// Never texted again, from any number.
export const NEVER_TEXT: string[] = ["opted_out", "excluded_wrong_number", "excluded_hostile", "excluded_other"];

// Statuses that close a conversation without a reply being owed.
export const NO_REPLY_NEEDED: string[] = [...NEVER_TEXT, "not_interested", "sold", "listed"];

// Statuses after which the contact is out of My Tasks until the owner writes again.
export const OUT_OF_TASKS: string[] = [...NO_REPLY_NEEDED, "sent_to_crm", "no_response_quiet", "failed_text"];

// Statuses the end-of-day close looks at: a replied, answered contact here gets a follow-up.
export const FOLLOWUP_CANDIDATES: string[] = ["no_status", "interested", "followup"];

// Repeat campaigns: a contact in one of these may be first-texted again once the setting's gap has passed.
// Only a real opt-out closes a contact for good; a hostile or other exclusion returns after the
// Not-interested gap. A wrong number is about the phone and never returns on that phone.
export const REENTRY_GAP_SETTING = {
  no_response: "rehashNoResponseDays",
  no_response_quiet: "rehashQuietDays",
  not_interested: "rehashNotInterestedDays",
  excluded_hostile: "rehashNotInterestedDays",
  excluded_other: "rehashNotInterestedDays",
} as const;

// Why a VA sends a contact to the CRM, or holds a Lead back.
export const LEAD_REASONS = [
  { id: "three_of_four", label: "Answered 3 of 4" },
  { id: "two_plus_motivation", label: "2 of 4, strong motivation" },
  { id: "phone_call", label: "Phone-call lead" },
  { id: "other", label: "Other (say why)" },
] as const;

export const EXCLUDE_REASONS = [
  { id: "wrong_number", label: "Wrong number", status: "excluded_wrong_number" },
  { id: "hostile", label: "Hostile", status: "excluded_hostile" },
  { id: "other", label: "Other", status: "excluded_other" },
] as const;

export const CHECKBOXES = [
  { id: "timeline", label: "Timeline" },
  { id: "condition", label: "Condition" },
  { id: "motivation", label: "Motivation" },
  { id: "price", label: "Price" },
] as const;

export type CheckboxId = (typeof CHECKBOXES)[number]["id"];
