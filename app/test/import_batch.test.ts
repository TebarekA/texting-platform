import { beforeAll, describe, expect, it } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import { listMembers, owners, phones, properties } from "../src/server/db/schema";
import { commitImport, ImportCancelled, previewImport } from "../src/server/services/import";
import { finishImportJob, importStatus, requestImportCancel, resetImportJobs, startImportJob, updateImportJob } from "../src/server/services/importJobs";
import { lists } from "../src/server/db/schema";
import { csvOf, importList, makeWorld, type World } from "./helpers";

// The team's first real list (2,500 rows) ran for minutes as one query per row; a retry started while it
// was still going waited on the same phone and died on the statement timeout. The import is batched now.
describe("large imports", () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld();
  });

  const N = 1500;
  const phone1 = (i: number) => `555-300-${String(i).padStart(4, "0")}`;
  const phone2 = (i: number) => `555-301-${String(i).padStart(4, "0")}`;
  // Every 100th row repeats the previous row's first phone (a duplicate in the file, merged into that contact);
  // every 250th row has no phone at all.
  const isNone = (i: number) => i % 250 === 249;
  const isDup = (i: number) => i > 0 && i % 100 === 0 && !isNone(i - 1);
  const rows: (string | undefined)[][] = [];
  for (let i = 0; i < N; i++) {
    rows.push([`Owner ${String(i).padStart(4, "0")}`, `${i + 1} Elm St`, isNone(i) ? "" : isDup(i) ? phone1(i - 1) : phone1(i), isNone(i) || i % 2 ? undefined : phone2(i)]);
  }
  const noPhone = rows.filter((r) => !r[2]).length;
  const dups = rows.filter((_, i) => isDup(i)).length;
  const expectedNew = N - noPhone - dups;

  it("imports 1,500 rows in a few statements, with phones, positions, properties and list rows intact", async () => {
    const started = Date.now();
    const csv = csvOf(rows);
    const p = await previewImport(w.db, csv, undefined);
    expect(p.summary.newContacts).toBe(expectedNew);
    expect(p.summary.duplicatesInFile).toBe(dups);
    expect(p.summary.noUsablePhone).toBe(noPhone);

    const r = await commitImport(w.db, csv, p.mapping, "Big", w.admin.name, "big.csv");
    expect(r.summary.newContacts).toBe(expectedNew);
    expect(Date.now() - started).toBeLessThan(30_000);

    const [{ n: ownerCount }] = await w.db.select({ n: sql<number>`count(*)::int` }).from(owners).where(eq(owners.source, "import"));
    expect(ownerCount).toBe(expectedNew);
    const [{ n: members }] = await w.db.select({ n: sql<number>`count(*)::int` }).from(listMembers).where(eq(listMembers.listId, r.listId));
    expect(members).toBe(expectedNew);

    const uniquePhones = new Set(rows.flatMap((x) => [x[2], x[3]]).filter(Boolean)).size;
    const [{ n: phoneCount }] = await w.db.select({ n: sql<number>`count(*)::int` }).from(phones);
    expect(phoneCount).toBe(uniquePhones);
    // Every row with a phone carries its own address, merged rows included.
    const [{ n: props }] = await w.db.select({ n: sql<number>`count(*)::int` }).from(properties);
    expect(props).toBe(N - noPhone);

    // Row 100 was merged into row 99: one contact, phones numbered in order of appearance.
    const [p99] = await w.db.select().from(phones).where(eq(phones.phone, "+15553000099"));
    const merged = await w.db.select().from(phones).where(eq(phones.ownerId, p99.ownerId!)).orderBy(asc(phones.position));
    expect(merged.map((x) => [x.phone, x.position])).toEqual([
      ["+15553000099", 1],
      ["+15553010100", 2],
    ]);
    const [o] = await w.db.select().from(owners).where(eq(owners.id, p99.ownerId!));
    expect(o.fullName).toBe("Owner 0099");
  });

  it("a later file adds a phone to a known contact after its last position and leaves the rest alone", async () => {
    const before = await w.db.select({ n: sql<number>`count(*)::int` }).from(owners);
    const listId = await importList(w, "Later", csvOf([["Owner 0004 Again", "5 Elm St", phone1(4), "555-302-0004"]]));
    const after = await w.db.select({ n: sql<number>`count(*)::int` }).from(owners);
    expect(after[0].n).toBe(before[0].n);
    const [p4] = await w.db.select().from(phones).where(eq(phones.phone, "+15553000004"));
    const all = await w.db.select().from(phones).where(eq(phones.ownerId, p4.ownerId!)).orderBy(asc(phones.position));
    expect(all.map((x) => [x.phone, x.position])).toEqual([
      ["+15553000004", 1],
      ["+15553010004", 2],
      ["+15553020004", 3],
    ]);
    const [m] = await w.db.select().from(listMembers).where(eq(listMembers.listId, listId));
    expect(m.ownerId).toBe(p4.ownerId);
    expect(m.isNew).toBe(false);
  });
  it("deleting the big list removes its untexted contacts in a few statements and keeps the one still on another list", async () => {
    const { deleteList, listLists } = await import("../src/server/services/import");
    const big = (await listLists(w.db)).find((l) => l.name === "Big")!;
    const started = Date.now();
    const r = await deleteList(w.db, big.id);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(r.contactsRemoved).toBe(expectedNew - 1);
    const [{ n }] = await w.db.select({ n: sql<number>`count(*)::int` }).from(owners).where(eq(owners.source, "import"));
    expect(n).toBe(1);
    const [p4] = await w.db.select().from(phones).where(eq(phones.phone, "+15553000004"));
    expect(p4).toBeTruthy();
    const [{ n: left }] = await w.db.select({ n: sql<number>`count(*)::int` }).from(phones);
    expect(left).toBe(3);
  });
});

describe("import progress, cancel and the one-at-a-time rule", () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld();
    resetImportJobs();
  });

  const file = (prefix: string) => csvOf(Array.from({ length: 1200 }, (_, i) => [`${prefix} ${i}`, `${i + 1} Oak St`, `555-3${prefix === "P" ? "1" : "2"}0-${String(i).padStart(4, "0")}`]));

  it("reports progress after every statement and ends at the total", async () => {
    const seen: [string, number, number][] = [];
    const csv = file("P");
    const p = await previewImport(w.db, csv, undefined);
    await commitImport(w.db, csv, p.mapping, "P", w.admin.name, "p.csv", { progress: (phase, done, total) => seen.push([phase, done, total]) });
    expect(seen[0]).toEqual(["Reading the file", 0, 0]);
    const last = seen[seen.length - 1];
    expect(last[0]).toBe("Done");
    expect(last[1]).toBe(last[2]);
    expect(last[2]).toBe(1 + 3 + 2 + 2 + 2); // list, 3 contact batches of 500, phones, properties, list rows in 1,000s
    expect(seen.map((x) => x[0])).toContain("Saving phones");
    for (let i = 1; i < seen.length; i++) expect(seen[i][1]).toBeGreaterThanOrEqual(seen[i - 1][1]);
  });

  it("a cancelled import saves nothing", async () => {
    const [{ n: ownersBefore }] = await w.db.select({ n: sql<number>`count(*)::int` }).from(owners);
    const csv = file("C");
    const p = await previewImport(w.db, csv, undefined);
    let ticks = 0;
    await expect(
      commitImport(w.db, csv, p.mapping, "C", w.admin.name, "c.csv", { progress: () => ticks++, cancelled: () => ticks >= 3 }),
    ).rejects.toBeInstanceOf(ImportCancelled);
    const [{ n: ownersAfter }] = await w.db.select({ n: sql<number>`count(*)::int` }).from(owners);
    expect(ownersAfter).toBe(ownersBefore);
    expect(await w.db.select().from(lists).where(eq(lists.name, "C"))).toHaveLength(0);
  });

  it("a second import while one runs is refused at once, and the job can be watched and cancelled", () => {
    expect(importStatus().running).toBe(false);
    const job = startImportJob("Big list", "Sam");
    expect(() => startImportJob("Other", "Lee")).toThrow(/Import ongoing \("Big list", started by Sam\)\. Please wait until it finishes\./);
    updateImportJob(job, "Saving phones", 3, 10);
    const s = importStatus();
    expect(s.running).toBe(true);
    expect(s.job?.percent).toBe(30);
    expect(s.job?.phase).toBe("Saving phones");
    expect(requestImportCancel()).toBe(true);
    expect(job.cancelRequested).toBe(true);
    finishImportJob(job, "cancelled", "Import cancelled. Nothing was saved.");
    expect(importStatus().running).toBe(false);
    expect(importStatus().last?.outcome).toBe("cancelled");
    expect(requestImportCancel()).toBe(false);
  });
});
