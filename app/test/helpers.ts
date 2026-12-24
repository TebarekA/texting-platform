import { eq } from "drizzle-orm";
import { openDb, type Db, type OpenedDb } from "../src/server/db/client";
import { createContext, type AppContext } from "../src/server/app";
import { numbers, owners, phones, users } from "../src/server/db/schema";
import { hashPassword } from "../src/server/services/auth";
import { createCampaign } from "../src/server/services/campaigns";
import { setClock } from "../src/server/services/clock";
import { commitImport, previewImport } from "../src/server/services/import";
import { nextFirstText, sendText, type Actor } from "../src/server/services/send";
import { listTemplates, seedTemplates } from "../src/server/services/templates";
import type { CampaignRow } from "../src/shared/types";

export const OUR = "+15555550100";
// Eastern is UTC-5 in December. Dec 8, 2026 is a Tuesday.
export const et = (day: number, hour: number, minute = 0) => new Date(Date.UTC(2026, 11, day, hour + 5, minute));
export const TUE_NOON = et(8, 12);
export const PASSWORD = "correct-horse-battery";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Long enough for the simulator's fake "sent" and "delivered" events to land.
export const settle = () => sleep(60);

export interface World {
  opened: OpenedDb;
  db: Db;
  ctx: AppContext;
  admin: Actor;
  ana: Actor;
  ben: Actor;
  close: () => Promise<void>;
}

export async function makeWorld(): Promise<World> {
  process.env.AUTH_MODE = "local";
  setClock(TUE_NOON);
  const opened = await openDb({ memory: true });
  const ctx = createContext(opened.db, "pglite-memory", { simDelays: { sent: 2, finalized: 8 } });
  await ctx.settings.load();
  await ctx.settings.update({ activation: "simulation", perNumberDailyCap: 1000 });
  await seedTemplates(opened.db, await ctx.settings.get());
  await opened.db.insert(numbers).values({ id: "n1", phone: OUR, status: "active", enabled: true, campaignTcrId: "CEXAMPL", campaignStatus: "ASSIGNED" });
  const mk = async (name: string, role: string): Promise<Actor> => {
    const [u] = await opened.db
      .insert(users)
      .values({ name, firstName: name, email: `${name.toLowerCase()}@test.local`, role, passwordHash: hashPassword(PASSWORD), shiftStart: 9, shiftEnd: 17 })
      .returning();
    return { id: u.id, name: u.name, firstName: u.firstName, role: role === "admin" ? "admin" : "agent" };
  };
  const admin = await mk("Lee", "admin");
  const ana = await mk("Ana", "agent");
  const ben = await mk("Ben", "agent");
  return {
    opened,
    db: opened.db,
    ctx,
    admin,
    ana,
    ben,
    close: async () => {
      await sleep(40);
      setClock(null);
      await opened.close();
    },
  };
}

export const HEADER = "Owner Name,Property Address,Property City,Phone 1,Phone 1 Type,Phone 2,Phone 2 Type,DNC";

// rows: [name, address, phone1, phone2?, type1?, dnc?]
export function csvOf(rows: (string | undefined)[][]): string {
  return [HEADER, ...rows.map(([name, address, p1, p2, t1, dnc]) => [name, address ?? "", "York", p1 ?? "", t1 ?? "Mobile", p2 ?? "", p2 ? "Mobile" : "", dnc ?? ""].join(","))].join("\n");
}

export async function importList(w: World, name: string, csv: string): Promise<number> {
  const p = await previewImport(w.db, csv, undefined);
  const r = await commitImport(w.db, csv, p.mapping, name, w.admin.name, `${name}.csv`);
  return r.listId;
}

export async function firstTextTemplateIds(w: World, n: number): Promise<number[]> {
  return (await listTemplates(w.db, "first_text")).filter((t) => t.active).slice(0, n).map((t) => t.id);
}

export async function startCampaign(w: World, name: string, listIds: number[], agents: Actor[], nTemplates = 6): Promise<CampaignRow> {
  return createCampaign(
    w.db,
    { name, listIds, templateIds: await firstTextTemplateIds(w, nTemplates), agentIds: agents.map((a) => a.id), createdBy: w.admin.name },
    await w.ctx.settings.get(),
  );
}

// One click on New first texts: takes whoever is next and sends them the offered text.
export async function clickFirstText(w: World, actor: Actor, campaignId: number | null = null) {
  const { next, blockers } = await nextFirstText(w.ctx, actor, campaignId);
  if (!next) throw new Error(`nothing to send: ${blockers.join("; ")}`);
  if (blockers.length) throw new Error(blockers[0]);
  const r = await sendText(w.ctx, actor, { ownerId: next.ownerId, kind: "first_text", text: next.text, templateId: next.template!.id, campaignId: next.campaignId });
  return { ...next, result: r };
}

export async function owner(w: World, id: number) {
  const [o] = await w.db.select().from(owners).where(eq(owners.id, id));
  return o;
}

export async function ownerByPhone(w: World, phone: string) {
  const [p] = await w.db.select().from(phones).where(eq(phones.phone, phone));
  return owner(w, p.ownerId!);
}

export const inbound = (w: World, from: string, text: string) => w.ctx.sim.simulateInbound(from, OUR, text);
