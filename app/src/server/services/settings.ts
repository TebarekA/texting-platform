import { settings as settingsTable } from "../db/schema";
import type { Db } from "../db/client";
import type { SettingsShape } from "../../shared/types";
import { seedHolidays } from "./holidays";

// Defaults from the workflow plan. Everything here is a setting, not code, so wording,
// thresholds and lists can change when the team's approval and the team's script arrive.
export const DEFAULT_SETTINGS: SettingsShape = {
  // By design: one setting with three values, no server-side lock on Live.
  activation: "simulation",

  // C2: the company name never appears in any text. These phrases are blocked everywhere.
  companyNames: ["Example Home Buyers", "Example Homes", "Example Co"],
  // C1: one of these is appended to every first text and no-response follow-up, in turn.
  optOutLines: ["Reply STOP to opt out", "Reply QUIT to end", "Text STOP to unsubscribe", "Reply END to stop texts"],
  // C5: placeholder until the team's list arrives.
  bannedWords: ["cash offer", "offer", "cash", "foreclosure"],

  // S1: Pennsylvania Act 47 of 2026.
  quietHoursStart: 9,
  quietHoursEnd: 19,
  timeZone: "America/New_York",
  holidays: seedHolidays(2026, 3),

  burstSize: 300,
  cooldownMinutes: 10,
  perNumberDailyCap: 100,
  globalDailyCap: 5000,
  tmobileDailyCap: 2000,
  autoPauseMinDelivery: 0.9,
  autoPauseWindow: 50,
  autoPauseMinSent: 20,
  stopAlertFactor: 1.5,
  approvedCampaigns: ["CEXAMPL"],
  platformProfileIds: ["00000000-0000-4000-8000-000000000000"],

  minTemplatesPerCampaign: 5,
  maxTemplatesPerCampaign: 10,
  noResponseFollowupDays: 3,
  // Nudge 1 the next sending day, nudge 2 the day after, went quiet a day after that.
  conversationFollowup2Days: 1,
  quietAfterFollowup2Days: 1,
  // Repeat campaigns.
  rehashNoResponseDays: 60,
  rehashQuietDays: 60,
  rehashNotInterestedDays: 180,
  leadCheckboxes: 3,
  // Placeholder script until the team's arrives: the steps and the quick replies under them are editable.
  scriptSteps: [
    { id: "confirm", label: "Confirm the right person" },
    { id: "introduce", label: "Introduce yourself" },
    { id: "which_property", label: "Which property" },
    { id: "timeline", label: "Timeline", checkbox: "timeline" },
    { id: "condition", label: "Condition", checkbox: "condition" },
    { id: "motivation", label: "Motivation", checkbox: "motivation" },
    { id: "price", label: "Price", checkbox: "price" },
    { id: "other_properties", label: "Any other properties" },
  ],
  targetReplyMinutesOnShift: 15,
  targetReplyMinutesNextShift: 30,
  targetFirstTextsPerDay: 500,

  crmEnabled: false,
  crmWebhookUrl: "",
  callForwardTo: "",
  weeklyEmailTo: "",
  dailyEmailTo: "",
  importMappings: {},
};

function sameShape(expected: unknown, value: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(value);
  return typeof expected === typeof value && !Array.isArray(value);
}

export class SettingsService {
  private cache: SettingsShape | null = null;

  constructor(private readonly db: Db) {}

  async load(): Promise<SettingsShape> {
    const rows = await this.db.select().from(settingsTable);
    const merged: Record<string, unknown> = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      if (row.key in DEFAULT_SETTINGS && sameShape((DEFAULT_SETTINGS as unknown as Record<string, unknown>)[row.key], row.value)) merged[row.key] = row.value;
    }
    this.cache = merged as unknown as SettingsShape;
    return this.cache;
  }

  async get(): Promise<SettingsShape> {
    return this.cache ?? this.load();
  }

  async update(patch: Partial<SettingsShape>): Promise<SettingsShape> {
    for (const [key, value] of Object.entries(patch)) {
      if (!(key in DEFAULT_SETTINGS) || value === undefined) continue;
      const expected = (DEFAULT_SETTINGS as unknown as Record<string, unknown>)[key];
      if (!sameShape(expected, value)) throw new Error(`Setting ${key} has the wrong type`);
      await this.db
        .insert(settingsTable)
        .values({ key, value: value as object })
        .onConflictDoUpdate({ target: settingsTable.key, set: { value: value as object, updatedAt: new Date() } });
    }
    return this.load();
  }
}
