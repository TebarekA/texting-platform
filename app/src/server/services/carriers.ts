import { sql, type SQL } from "drizzle-orm";
import { messages } from "../db/schema";

// T-Mobile's daily limit covers every company on T-Mobile's network. Telnyx reports the carrier by its legal name
// ("OMNIPOINT COMMUNICATIONS", "METROPCS, INC.", "POWERTEL ATLANTA LICENSES"), and in one live run only 4 of 181 such texts
// carried the word T-Mobile. This is the family as seen in Telnyx's records, matched without regard to case.
export const TMOBILE_FAMILY = "t-mobile|omnipoint|metropcs|powertel|aerial comm|suncom|sprint|voicestream";

export function isTmobileFamily(carrier: string | null | undefined): boolean {
  return Boolean(carrier && new RegExp(TMOBILE_FAMILY, "i").test(carrier));
}

// The same test in SQL, on a message's carrier.
export function tmobileCarrier(): SQL {
  return sql`${messages.carrier} ~* ${TMOBILE_FAMILY}`;
}

// Telnyx refuses a text to a number it has blocked after an earlier stop request with this code.
export const BLOCKED_BY_STOP = "40300";
