import type { CampaignRestrictionKey, CampaignRestrictions, SettingsShape } from "./types";

// Plan item B: Settings → Restrictions holds the defaults; a campaign set to Custom carries its own
// values for these keys only. The server resolves the effective settings per campaign or per contact.
export const CAMPAIGN_RESTRICTION_KEYS: readonly CampaignRestrictionKey[] = [
  "quietHoursStart",
  "quietHoursEnd",
  "optOutLines",
  "bannedWords",
  "companyNames",
  "minTemplatesPerCampaign",
  "maxTemplatesPerCampaign",
  "noResponseFollowupDays",
  "conversationFollowup2Days",
  "quietAfterFollowup2Days",
  "rehashNoResponseDays",
  "rehashQuietDays",
  "rehashNotInterestedDays",
  "leadCheckboxes",
];

export function effectiveSettings(cfg: SettingsShape, override: CampaignRestrictions | null | undefined): SettingsShape {
  if (!override) return cfg;
  const out: Record<string, unknown> = { ...cfg };
  for (const k of CAMPAIGN_RESTRICTION_KEYS) if (override[k] !== undefined) out[k] = override[k];
  return out as unknown as SettingsShape;
}

// A campaign's own copy to start from: the current defaults, so switching to Custom changes nothing until edited.
export function restrictionsFrom(cfg: SettingsShape): CampaignRestrictions {
  const out: Record<string, unknown> = {};
  for (const k of CAMPAIGN_RESTRICTION_KEYS) out[k] = cfg[k];
  return out as CampaignRestrictions;
}
