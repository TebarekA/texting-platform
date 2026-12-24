import { desc, eq, sql } from "drizzle-orm";
import { optOuts } from "../db/schema";
import type { Db } from "../db/client";
import type { OptOutSummary } from "../../shared/types";

// The opt-outs the platform holds: people who asked to stop (a keyword, a VA's click, Telnyx's own block or refusal,
// or a history import), counted by phone. A phone whose latest entry is START has opted back in and is not counted.
// Telnyx's opt-out list is no longer copied in: it shows numbers masked, so its rows matched nobody.
// Rows an older version copied from it are left out of the count.
export async function optOutSummary(db: Db): Promise<OptOutSummary> {
  const latest = sql`(select distinct on (phone) phone, source, at from opt_outs where source <> 'telnyx_import' order by phone, id desc) as l`;
  const count = async (since?: Date): Promise<number> => {
    const r: any = await db.execute(sql`select count(*)::int as n from ${latest} where l.source <> 'start'${since ? sql` and l.at >= ${since}` : sql``}`);
    return Number(((r.rows ?? r) as { n: number }[])[0]?.n ?? 0);
  };
  const [last] = await db.select({ at: optOuts.at }).from(optOuts).where(eq(optOuts.source, "history_import")).orderBy(desc(optOuts.at)).limit(1);
  return { total: await count(), last30Days: await count(new Date(Date.now() - 30 * 86400000)), lastImportAt: last?.at ? last.at.toISOString() : null };
}
