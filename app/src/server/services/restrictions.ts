import { eq } from "drizzle-orm";
import { campaigns, owners } from "../db/schema";
import type { Db } from "../db/client";
import { DEFAULT_SETTINGS } from "./settings";
import { validateSettingsPatch } from "./rules";
import { CAMPAIGN_RESTRICTION_KEYS, effectiveSettings } from "../../shared/restrictions";
import type { CampaignRestrictions, SettingsShape } from "../../shared/types";

// Per-campaign restrictions. A campaign follows Settings → Restrictions unless it carries its own
// values; these helpers say which values apply to a campaign, or to a contact through the campaign they follow.

export async function settingsForCampaign(db: Db, cfg: SettingsShape, campaignId: number | null | undefined): Promise<SettingsShape> {
  if (campaignId == null) return cfg;
  const [c] = await db.select({ restrictions: campaigns.restrictions }).from(campaigns).where(eq(campaigns.id, campaignId));
  return effectiveSettings(cfg, c?.restrictions ?? null);
}

export async function settingsForOwner(db: Db, cfg: SettingsShape, ownerId: number): Promise<SettingsShape> {
  const [o] = await db.select({ firstCampaignId: owners.firstCampaignId }).from(owners).where(eq(owners.id, ownerId));
  return settingsForCampaign(db, cfg, o?.firstCampaignId ?? null);
}

// Only the per-campaign keys, with the right shape, inside the same limits the defaults must respect
// (hours never wider than 9am–7pm, at least one opt-out line, a sane template range, whole days).
export function validateCampaignRestrictions(input: unknown, cfg: SettingsShape): CampaignRestrictions {
  if (input == null || typeof input !== "object" || Array.isArray(input)) throw new Error("Restrictions must be an object");
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    if (!(CAMPAIGN_RESTRICTION_KEYS as readonly string[]).includes(k)) throw new Error(`${k} cannot be set per campaign`);
    const expected = (DEFAULT_SETTINGS as unknown as Record<string, unknown>)[k];
    const okShape = Array.isArray(expected) ? Array.isArray(v) : typeof expected === typeof v && !Array.isArray(v);
    if (!okShape) throw new Error(`${k} has the wrong type`);
    out[k] = v;
  }
  const errors = validateSettingsPatch(out as Partial<SettingsShape>, cfg);
  if (errors.length) throw new Error(errors.join(". "));
  return out as CampaignRestrictions;
}
