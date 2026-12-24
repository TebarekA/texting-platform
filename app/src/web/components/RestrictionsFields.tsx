import { Num } from "../ui";
import type { CampaignRestrictions } from "../../shared/types";

const lines = (s: string) =>
  s
    .split("\n")
    .map((x) => x.trim())
    .filter(Boolean);

export type RestrictionsValue = Required<CampaignRestrictions>;

// A campaign's own copy of the restrictions: the same fields as Settings → Restrictions, for one campaign.
export function RestrictionsFields({ value, onChange }: { value: RestrictionsValue; onChange: (v: RestrictionsValue) => void }) {
  const set = <K extends keyof RestrictionsValue>(k: K, v: RestrictionsValue[K]) => onChange({ ...value, [k]: v });
  return (
    <div className="stack">
      <div className="grid">
        <Num label="Texts start (hour, 9 or later)" value={value.quietHoursStart} min={9} max={18} onChange={(v) => set("quietHoursStart", v)} />
        <Num label="Texts end (hour, 19 or earlier)" value={value.quietHoursEnd} min={10} max={19} onChange={(v) => set("quietHoursEnd", v)} />
        <Num label="Fewest first-text templates" value={value.minTemplatesPerCampaign} min={1} onChange={(v) => set("minTemplatesPerCampaign", v)} />
        <Num label="Most first-text templates" value={value.maxTemplatesPerCampaign} min={1} onChange={(v) => set("maxTemplatesPerCampaign", v)} />
        <Num label="No-response follow-up after days" value={value.noResponseFollowupDays} min={1} onChange={(v) => set("noResponseFollowupDays", v)} />
        <Num label="Nudge 2, sending days after nudge 1" value={value.conversationFollowup2Days} min={1} onChange={(v) => set("conversationFollowup2Days", v)} />
        <Num label="Went quiet, days after nudge 2" value={value.quietAfterFollowup2Days} min={1} onChange={(v) => set("quietAfterFollowup2Days", v)} />
        <Num label="Answers needed for a Lead" value={value.leadCheckboxes} min={1} max={4} onChange={(v) => set("leadCheckboxes", v)} />
        <Num label="Repeat: No Response, days" value={value.rehashNoResponseDays} min={1} onChange={(v) => set("rehashNoResponseDays", v)} />
        <Num label="Repeat: went quiet, days" value={value.rehashQuietDays} min={1} onChange={(v) => set("rehashQuietDays", v)} />
        <Num label="Repeat: Not interested, days" value={value.rehashNotInterestedDays} min={1} onChange={(v) => set("rehashNotInterestedDays", v)} />
      </div>
      <div className="grid wide">
        <label className="field">
          Opt-out lines, one per line, used in turn
          <textarea value={value.optOutLines.join("\n")} onChange={(e) => set("optOutLines", lines(e.target.value))} />
        </label>
        <label className="field">
          Banned words, one per line
          <textarea value={value.bannedWords.join("\n")} onChange={(e) => set("bannedWords", lines(e.target.value))} />
        </label>
        <label className="field">
          Company names never allowed in a text
          <textarea value={value.companyNames.join("\n")} onChange={(e) => set("companyNames", lines(e.target.value))} />
        </label>
      </div>
    </div>
  );
}
