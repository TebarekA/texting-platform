import { inArray, sql } from "drizzle-orm";
import { owners } from "../db/schema";
import type { Db } from "../db/client";
import type { SettingsShape } from "../../shared/types";

// Practice data: the sample contacts, contacts whose numbers nobody can own (practice lists), and
// practice wording in the library. All of it shows in Simulation and Testing and leaves every screen, count and
// file in Live. Nothing is deleted, so switching back brings it back.
export const PRACTICE_SOURCES = ["sample", "practice"];

export const hidePractice = (cfg: SettingsShape) => cfg.activation === "live";

export const isPracticeSource = (source: string | null | undefined) => source != null && PRACTICE_SOURCES.includes(source);

// A condition on owners: real contacts only when Live, everyone otherwise.
export function realOnly(cfg: SettingsShape) {
  return hidePractice(cfg) ? sql`(${owners.source} is null or ${owners.source} not in ('sample', 'practice'))` : undefined;
}

export async function practiceOwnerIds(db: Db): Promise<number[]> {
  return (await db.select({ id: owners.id }).from(owners).where(inArray(owners.source, PRACTICE_SOURCES))).map((o) => o.id);
}
