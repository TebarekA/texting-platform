import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { optOuts, owners, phones, properties } from "../src/server/db/schema";
import { commitImport, deleteList, listLists, previewImport } from "../src/server/services/import";
import { detectMapping, parseCsv, splitName } from "../src/server/services/csv";
import { csvOf, importList, makeWorld, ownerByPhone, type World } from "./helpers";

const FILE = csvOf([
  ["JOHN SMITH", "12 Main St", "555-200-0001", "555-200-0002"],
  ["Jane Doe", "40 Oak Ave", "(555) 200-0003"],
  ["J Smith", "99 Elm St", "555-200-0001"], // same phone as row 1
  ["Land Line", "1 Mill Rd", "555-200-0004", undefined, "Landline"],
  ["Bad Number", "2 Mill Rd", "12345"],
  ["Opted Person", "3 Mill Rd", "555-200-0009"],
  ["Dnc Person", "4 Mill Rd", "555-200-0010", undefined, "Mobile", "yes"],
]);

describe("csv", () => {
  it("parses quotes, doubled quotes, CRLF and a BOM", () => {
    const { headers, rows } = parseCsv('﻿Name,Address,Phone 1\r\n"Smith, John","12 Main St, Apt ""B""",555-555-0100\r\n\r\nJane Doe,,(555) 555-0101\r\n');
    expect(headers).toEqual(["Name", "Address", "Phone 1"]);
    expect(rows).toEqual([
      ["Smith, John", '12 Main St, Apt "B"', "555-555-0100"],
      ["Jane Doe", "", "(555) 555-0101"],
    ]);
  });

  it("recognises previous tool and the list tool columns, phone types and a DNC column", () => {
    const m = detectMapping(["Property Address", "Property City", "Owner Name", "Mailing Address", "Phone 1", "Phone 1 Type", "Phone 2", "Phone 2 Type", "DNC"]);
    expect(m.fullName).toBe("Owner Name");
    expect(m.phones).toEqual(["Phone 1", "Phone 2"]);
    expect(m.phoneTypes).toEqual({ "Phone 1": "Phone 1 Type", "Phone 2": "Phone 2 Type" });
    expect(m.dnc).toBe("DNC");
    const r = detectMapping(["First Name", "Last Name", "Mailing Street", "Property Street", "APN", "Phone1", "Phone1 Type", "Mobile 1"]);
    expect(r.firstName).toBe("First Name");
    expect(r.parcelId).toBe("APN");
    expect(r.phones).toEqual(["Phone1", "Mobile 1"]);
    expect(r.phoneTypes).toEqual({ Phone1: "Phone1 Type" });
    expect(splitName("Smith, John A")).toEqual({ first: "John", last: "Smith" });
    expect(splitName("Acme Holdings LLC")).toEqual({ first: null, last: null });
  });
});

describe("importing a list (workflow plan §5.2)", () => {
  let w: World;
  beforeAll(async () => {
    w = await makeWorld();
    await w.db.insert(optOuts).values({ phone: "+15552000009", source: "telnyx_import", keyword: "STOP" });
  });
  afterAll(() => w.close());

  it("shows the summary groups before anything is saved", async () => {
    const p = await previewImport(w.db, FILE, undefined);
    expect(p.summary).toMatchObject({
      rows: 7,
      newContacts: 2,
      existingContacts: 0,
      duplicatesInFile: 1,
      invalidNumbers: 1,
      landlines: 1,
      optedOut: 2,
      noUsablePhone: 2,
    });
    expect(p.summary.details.duplicatesInFile[0].detail).toContain("row 2");
    expect(p.summary.details.landlines[0].name).toBe("Land Line");
    expect(p.summary.details.invalidNumbers[0].detail).toContain("12345");
    expect(await w.db.select().from(owners)).toHaveLength(0);
  });

  it("saves one contact per owner, merges the duplicate, drops landline, invalid and opted-out rows", async () => {
    const listId = await importList(w, "York A", FILE);
    const all = await w.db.select().from(owners);
    expect(all.map((o) => o.fullName).sort()).toEqual(["Jane Doe", "John Smith"]);
    const john = await ownerByPhone(w, "+15552000001");
    expect(john.status).toBe("new");
    const johnPhones = await w.db.select().from(phones).where(eq(phones.ownerId, john.id));
    expect(johnPhones.map((p) => [p.phone, p.position])).toEqual([
      ["+15552000001", 1],
      ["+15552000002", 2],
    ]);
    const johnProps = await w.db.select().from(properties).where(eq(properties.ownerId, john.id));
    expect(johnProps.map((p) => p.address).sort()).toEqual(["12 Main St", "99 Elm St"]);
    expect((await w.db.select().from(phones)).length).toBe(3);
    const [l] = await listLists(w.db);
    expect(l).toMatchObject({ id: listId, name: "York A", rows: 7, contacts: 2, newContacts: 2 });
  });

  it("importing the same file again adds nothing", async () => {
    const p = await previewImport(w.db, FILE, undefined);
    expect(p.summary).toMatchObject({ newContacts: 0, existingContacts: 2, duplicatesInFile: 0, phonesAdded: 0, propertiesAdded: 0 });
    expect(p.summary.details.existingContacts[0].detail).toBe("Not texted yet");
    await commitImport(w.db, FILE, p.mapping, "York A again", "Lee", null);
    expect(await w.db.select().from(owners)).toHaveLength(2);
    expect(await w.db.select().from(phones)).toHaveLength(3);
    expect(await w.db.select().from(properties)).toHaveLength(3);
    const [again] = await listLists(w.db);
    expect(again).toMatchObject({ name: "York A again", contacts: 2, newContacts: 0 });
  });

  it("a known contact in a later list gains its new phone and property, and records the appearance", async () => {
    const later = csvOf([["John Smith", "7 New Rd", "555-200-0001", "555-200-0077"]]);
    const p = await previewImport(w.db, later, undefined);
    expect(p.summary).toMatchObject({ newContacts: 0, existingContacts: 1, phonesAdded: 1, propertiesAdded: 1 });
    await commitImport(w.db, later, p.mapping, "York B", "Lee", null);
    const john = await ownerByPhone(w, "+15552000077");
    expect(john.fullName).toBe("John Smith");
    const ph = await w.db.select().from(phones).where(eq(phones.ownerId, john.id));
    expect(ph.find((x) => x.phone === "+15552000077")?.position).toBe(3);
    expect(await w.db.select().from(properties).where(eq(properties.ownerId, john.id))).toHaveLength(3);
  });

  it("a list no campaign uses can be deleted; contacts on other lists stay", async () => {
    const before = (await w.db.select().from(owners)).length;
    const lists = await listLists(w.db);
    await deleteList(w.db, lists.find((l) => l.name === "York B")!.id);
    expect((await w.db.select().from(owners)).length).toBe(before);
  });
});
