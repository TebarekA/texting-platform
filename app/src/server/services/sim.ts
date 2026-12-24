import { and, eq, inArray, isNull, like, or } from "drizzle-orm";
import { events, messages, owners } from "../db/schema";
import type { Db } from "../db/client";
import type { Actor } from "./send";
import { resetContact } from "./contacts";
import { deleteContacts, removeSamples, seedSamples } from "./samples";
import type { SettingsShape } from "../../shared/types";

export interface ClearResult {
  messages: number;
  contactsReset: number;
  events: number;
  samples: number;
}

// Removes everything the simulator produced, so a list practised in Simulation can be texted for real.
// A contact that only ever had simulated texts goes back to "not texted yet". Real texts are never touched.
export async function clearSimulated(db: Db): Promise<ClearResult> {
  // Sample contacts go first, whole, so their texts are not counted below.
  const samples = await removeSamples(db);
  const sim = await db
    .select({ id: messages.id, ownerId: messages.ownerId })
    .from(messages)
    .where(or(like(messages.telnyxId, "sim-%"), and(isNull(messages.telnyxId), eq(messages.status, "queued"))));
  const ownerIds = [...new Set(sim.map((m) => m.ownerId).filter((x): x is number => x != null))];
  let contactsReset = 0;
  for (const id of ownerIds) {
    const all = await db.select({ id: messages.id, telnyxId: messages.telnyxId }).from(messages).where(eq(messages.ownerId, id));
    const real = all.filter((m) => m.telnyxId && !m.telnyxId.startsWith("sim-"));
    if (real.length === 0) {
      await resetContact(db, id);
      contactsReset++;
    }
  }
  const left = sim.map((m) => m.id);
  if (left.length) await db.delete(messages).where(inArray(messages.id, left));
  // Unknown numbers the simulator invented leave no trace.
  const unknown = await db
    .select({ id: owners.id })
    .from(owners)
    .where(and(eq(owners.source, "unknown"), isNull(owners.lastMessageAt), eq(owners.status, "new")));
  await deleteContacts(
    db,
    unknown.map((u) => u.id),
  );
  const ev = await db.delete(events).where(eq(events.simulated, true)).returning({ id: events.id });
  return { messages: sim.length, contactsReset, events: ev.length, samples };
}

// "Reset test values": the simulated history is cleared and every VA gets a fresh set of sample contacts,
// in one transaction, so a failure half-way leaves everything as it was.
export async function resetTestValues(db: Db, cfg: SettingsShape, actor: Pick<Actor, "id" | "name" | "firstName">): Promise<ClearResult & { people: number }> {
  return db.transaction(async (txn) => {
    const tx = txn as unknown as Db;
    const cleared = await clearSimulated(tx);
    const seeded = await seedSamples(tx, cfg, actor);
    return { ...cleared, ...seeded };
  });
}
