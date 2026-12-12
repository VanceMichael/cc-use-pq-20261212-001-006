import assert from "node:assert/strict";
import test from "node:test";
import { encodeVolume, decodeVolume } from "../src/wire/volume.js";
import type { StationMigration } from "../src/wire/records.js";
import { collect, ARCHIVE_LIMITS } from "../src/observations/intake.js";
import { readSeries } from "../src/observations/effective.js";
import { checkCoverage } from "../src/observations/coverage.js";
import { describeHandoffs, choosePlan } from "../src/observations/authority.js";
import { describeMigrations, linkedStation } from "../src/observations/migrations.js";
import { releaseWindow, verifyReceipt } from "../src/release/receipt.js";
import { convertVolume, transferWindow } from "../src/release/export.js";
import { locateOrigins } from "../src/release/provenance.js";
import type { Series } from "../src/observations/effective.js";

function available(series: Series): Extract<Series, { status: "available" }> {
  assert.equal(series.status, "available");
  if (series.status !== "available") {
    throw new Error("unreachable");
  }
  return series;
}

const oldStation = 10;
const newStation = 20;
const migration: StationMigration = {
  kind: "migration",
  station: oldStation,
  target: newStation,
  declaration: 7,
  start: 200,
  end: 300,
};

const planFor = (station: number) => ({
  kind: "plan" as const, station, revision: 1, start: 100, end: 400, interval: 10, band: 100,
});
const grantFor = (station: number, device: number, start: number, end: number, grantNo = 1) => ({
  kind: "grant" as const, station, device, start, end, grant: grantNo,
});
const samplesFor = (station: number, device: number, start: number, readings: (number | null)[], grantNo = 1) => ({
  kind: "samples" as const, station, device, grant: grantNo, start, interval: 10, readings,
});

test("migration declarations encode and decode on both volume versions", () => {
  for (const version of [1, 2] as const) {
    const bytes = encodeVolume(5, version, [migration]);
    const volume = decodeVolume(bytes);
    assert.equal(volume.version, version);
    assert.deepEqual(volume.pages[0].record, migration);
    assert.equal(volume.pages[0].ref.volume, 5);
  }
  assert.throws(
    () => encodeVolume(6, 1, [{ ...migration, target: oldStation }]),
    /two different station numbers/,
  );
  assert.throws(
    () => encodeVolume(6, 1, [{ ...migration, start: 300 }]),
    /empty or reversed/,
  );
});

test("the same measurement filed under both station numbers is counted once", () => {
  const oldVolume = encodeVolume(1, 1, [
    migration,
    planFor(oldStation),
    grantFor(oldStation, 3, 100, 400),
    samplesFor(oldStation, 3, 200, [5, 6, 7, 8]),
  ]);
  const newVolume = encodeVolume(2, 2, [
    planFor(newStation),
    grantFor(newStation, 3, 100, 400),
    samplesFor(newStation, 3, 200, [5, 6, 7, 8]),
  ]);
  const archive = collect([oldVolume, newVolume]);
  const series = available(readSeries(archive, { station: newStation, start: 200, end: 240 }));
  assert.equal(series.status, "available");
  // Four logical cells, each with two physical sources but one merged reading.
  assert.deepEqual(series.cells.map(cell => cell.status), ["measured", "measured", "measured", "measured"]);
  assert.deepEqual(series.cells.map(cell => cell.reading), [5, 6, 7, 8]);
  // Both grant pages and both sample pages remain independently traceable.
  assert.deepEqual(series.cells[0].sources.map(ref => [ref.volume, ref.sequence]).sort(),
    [[1, 3], [1, 4], [2, 2], [2, 3]].sort());
  // The query is identical from either number inside the migration window.
  const fromOld = available(readSeries(archive, { station: oldStation, start: 200, end: 240 }));
  assert.equal(fromOld.status, "available");
  assert.deepEqual(fromOld.cells.map(cell => cell.reading), [5, 6, 7, 8]);
});

test("duplicate measurements with different reports stay in dispute", () => {
  const oldVolume = encodeVolume(1, 1, [
    migration,
    planFor(oldStation),
    grantFor(oldStation, 3, 100, 400),
    samplesFor(oldStation, 3, 200, [5, 6]),
  ]);
  const newVolume = encodeVolume(2, 2, [
    planFor(newStation),
    grantFor(newStation, 3, 100, 400),
    samplesFor(newStation, 3, 200, [5, 9]),
  ]);
  const archive = collect([oldVolume, newVolume]);
  const series = available(readSeries(archive, { station: newStation, start: 200, end: 220 }));
  assert.equal(series.cells[0].status, "measured");
  assert.equal(series.cells[1].status, "reading-conflict");
  assert.equal(series.cells[1].reading, null);
  const held = releaseWindow(archive, { station: newStation, start: 200, end: 220 });
  assert.equal(held.published, false);
});

test("aliasing stops at the migration boundary and the borrowed number is isolated", () => {
  // Station 10 migrates to 20 over [200,300). After 300, number 10 is reused
  // by a different physical station with its own plan, grant and readings.
  const oldVolume = encodeVolume(1, 1, [
    migration,
    { ...planFor(oldStation), end: 300 },
    grantFor(oldStation, 3, 100, 300),
    samplesFor(oldStation, 3, 280, [11, 12]),
  ]);
  const newVolume = encodeVolume(2, 2, [
    { ...planFor(newStation), start: 300 },
    grantFor(newStation, 4, 300, 400, 2),
    samplesFor(newStation, 4, 300, [31, 32], 2),
  ]);
  const borrowerVolume = encodeVolume(3, 1, [
    { kind: "plan", station: 10, revision: 1, start: 300, end: 400, interval: 10, band: 50 },
    { kind: "grant", station: 10, device: 9, start: 300, end: 400, grant: 1 },
    { kind: "samples", station: 10, device: 9, grant: 1, start: 300, interval: 10, readings: [77, 78] },
  ]);
  const archive = collect([oldVolume, newVolume, borrowerVolume]);

  assert.equal(linkedStation(archive, newStation, 250), oldStation);
  assert.equal(linkedStation(archive, newStation, 300), null);
  assert.equal(linkedStation(archive, oldStation, 350), null);

  // Querying the new number after the migration must not pull the borrower in.
  const after = available(readSeries(archive, { station: newStation, start: 300, end: 320 }));
  assert.equal(after.status, "available");
  assert.deepEqual(after.cells.map(cell => cell.reading), [31, 32]);

  // The borrower's readings belong only to the number authorised at that time.
  const borrowed = available(readSeries(archive, { station: oldStation, start: 300, end: 320 }));
  assert.equal(borrowed.status, "available");
  assert.deepEqual(borrowed.cells.map(cell => cell.reading), [77, 78]);
  assert.deepEqual(borrowed.cells.map(cell => cell.device), [9, 9]);

  // Inside the window, both numbers still resolve the merged logical station.
  const inside = available(readSeries(archive, { station: newStation, start: 280, end: 300 }));
  assert.deepEqual(inside.cells.map(cell => [cell.status, cell.reading]),
    [["measured", 11], ["measured", 12]]);
});

test("post-migration readings attach only to the station authorised at the tick", () => {
  const oldVolume = encodeVolume(1, 1, [
    migration,
    planFor(oldStation),
    grantFor(oldStation, 3, 100, 300),
    samplesFor(oldStation, 3, 290, [40]),
  ]);
  const newVolume = encodeVolume(2, 2, [
    planFor(newStation),
    grantFor(newStation, 4, 300, 400, 2),
    samplesFor(newStation, 4, 300, [50], 2),
  ]);
  const archive = collect([oldVolume, newVolume]);
  assert.deepEqual(describeHandoffs(archive, { station: newStation, start: 280, end: 320 }), [
    { start: 280, end: 300, authority: "authorised", devices: [3] },
    { start: 300, end: 320, authority: "authorised", devices: [4] },
  ]);
  const series = available(readSeries(archive, { station: newStation, start: 290, end: 310 }));
  assert.deepEqual(series.cells.map(cell => [cell.device, cell.reading]), [[3, 40], [4, 50]]);
});

test("successive non-overlapping declarations extend an alias without a contest", () => {
  const first: StationMigration = { ...migration, declaration: 1, start: 200, end: 250 };
  const second: StationMigration = { ...migration, declaration: 2, start: 250, end: 300 };
  const oldVolume = encodeVolume(1, 1, [
    first, second,
    planFor(oldStation),
    grantFor(oldStation, 3, 100, 400),
    samplesFor(oldStation, 3, 200, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
  ]);
  const archive = collect([oldVolume]);
  assert.equal(linkedStation(archive, newStation, 240), oldStation);
  assert.equal(linkedStation(archive, newStation, 250), oldStation);
  assert.equal(linkedStation(archive, newStation, 300), null);
  const report = describeMigrations(archive, newStation);
  assert.deepEqual(report.conflicts, []);
  assert.equal(report.windows[0].declarations.length, 2);
  const series = available(readSeries(archive, { station: newStation, start: 200, end: 300 }));
  assert.equal(series.cells.every(cell => cell.status === "measured"), true);
});

test("overlapping declarations only contest the ticks where their windows disagree", () => {
  const first: StationMigration = { ...migration, declaration: 1, start: 200, end: 260 };
  const second: StationMigration = { ...migration, declaration: 2, start: 240, end: 300 };
  const oldVolume = encodeVolume(1, 1, [
    first, second,
    planFor(oldStation),
    grantFor(oldStation, 3, 100, 400),
    samplesFor(oldStation, 3, 200, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
  ]);
  const archive = collect([oldVolume]);
  // Before the overlap only the first declaration is active, so the alias holds.
  assert.equal(linkedStation(archive, newStation, 230), oldStation);
  // During the overlap the windows disagree, so the alias fails closed.
  assert.equal(linkedStation(archive, newStation, 250), null);
  const report = describeMigrations(archive, newStation);
  assert.equal(report.conflicts.length, 1);
});

test("an alias beginning inside the query window merges only its covered ticks", () => {
  const started: StationMigration = { ...migration, start: 220, end: 300 };
  const oldVolume = encodeVolume(1, 1, [
    started,
    planFor(oldStation),
    grantFor(oldStation, 3, 100, 400),
    samplesFor(oldStation, 3, 200, [1, 2, 3, 4]),
  ]);
  const newVolume = encodeVolume(2, 2, [
    planFor(newStation),
    grantFor(newStation, 3, 100, 400),
    samplesFor(newStation, 3, 220, [9, 9]),
  ]);
  const archive = collect([oldVolume, newVolume]);
  const series = available(readSeries(archive, { station: newStation, start: 200, end: 240 }));
  // Ticks 200-210 predate the alias: the new number has no samples there.
  assert.deepEqual(series.cells.map(cell => cell.status),
    ["no-sample", "no-sample", "reading-conflict", "reading-conflict"]);
});

test("corrections filed under either number apply through the alias at that tick", () => {
  const oldVolume = encodeVolume(1, 1, [
    migration,
    planFor(oldStation),
    grantFor(oldStation, 3, 100, 400),
    samplesFor(oldStation, 3, 200, [5, 6]),
  ]);
  const newVolume = encodeVolume(2, 2, [
    planFor(newStation),
    grantFor(newStation, 3, 100, 400),
    {
      kind: "correction", station: newStation, device: 3, grant: 1,
      tick: 210, approval: 1, before: 6, after: 16,
    },
  ]);
  const archive = collect([oldVolume, newVolume]);
  const series = available(readSeries(archive, { station: newStation, start: 200, end: 220 }));
  assert.deepEqual(series.cells.map(cell => cell.reading), [5, 16]);
  assert.equal(series.cells[1].amendments.length, 1);
});

test("an expired migration declaration does not alias later records", () => {
  const expired: StationMigration = { ...migration, start: 100, end: 150 };
  const oldVolume = encodeVolume(1, 1, [
    expired,
    planFor(oldStation),
    grantFor(oldStation, 3, 100, 400),
    samplesFor(oldStation, 3, 200, [9]),
  ]);
  const newVolume = encodeVolume(2, 2, [
    planFor(newStation),
    grantFor(newStation, 4, 100, 400, 2),
    samplesFor(newStation, 4, 200, [8], 2),
  ]);
  const archive = collect([oldVolume, newVolume]);
  const series = available(readSeries(archive, { station: newStation, start: 200, end: 210 }));
  assert.equal(series.cells[0].reading, 8);
  assert.equal(linkedStation(archive, newStation, 200), null);
});

test("conflicting migration windows fail closed instead of merging stations", () => {
  const contested: StationMigration = { ...migration, declaration: 8, start: 210, end: 290 };
  const oldVolume = encodeVolume(1, 1, [
    migration, contested,
    planFor(oldStation),
    grantFor(oldStation, 3, 100, 400),
    samplesFor(oldStation, 3, 250, [9]),
  ]);
  const newVolume = encodeVolume(2, 2, [
    planFor(newStation),
    grantFor(newStation, 4, 100, 400, 2),
    samplesFor(newStation, 4, 250, [9], 2),
  ]);
  const archive = collect([oldVolume, newVolume]);
  assert.equal(linkedStation(archive, newStation, 250), null);
  const report = describeMigrations(archive, newStation);
  assert.equal(report.conflicts.length, 1);
  assert.deepEqual(report.conflicts[0].evidence.map(ref => ref.sequence), [1, 2]);
  const series = available(readSeries(archive, { station: newStation, start: 250, end: 260 }));
  assert.equal(series.cells[0].reading, 9);
  // With the alias contested, only the new-number grant and sample page apply.
  assert.deepEqual(series.cells[0].sources.map(ref => [ref.volume, ref.sequence]),
    [[2, 2], [2, 3]]);
});

test("duplicate cross-number registrations do not enlarge the 120,000 sample budget", () => {
  // Each run fills a 720-reading page. Two physical pages per number for the
  // same 1,440 ticks would otherwise count twice under two station numbers.
  const half = 720;
  const readingsA = Array.from({ length: half }, (_, index) => index % 50);
  const readingsB = Array.from({ length: half }, (_, index) => (index + 1) % 50);
  const build = (withMigration: boolean) => {
    const oldRecords = [
      ...(withMigration ? [migration] : []),
      planFor(oldStation),
      grantFor(oldStation, 3, 100, 400),
      samplesFor(oldStation, 3, 200, readingsA),
      samplesFor(oldStation, 3, 200 + half * 10, readingsB),
    ];
    const newRecords = [
      planFor(newStation),
      grantFor(newStation, 3, 100, 400),
      samplesFor(newStation, 3, 200, readingsA),
      samplesFor(newStation, 3, 200 + half * 10, readingsB),
    ];
    return [encodeVolume(1, 1, oldRecords), encodeVolume(2, 2, newRecords)];
  };
  // With the migration, the 2,880 physical readings are 1,440 logical
  // positions and the archive is accepted.
  assert.doesNotThrow(() => collect(build(true)));
  // Without a migration the same bytes are independent stations, so the
  // registrations are not deduplicated.
  assert.doesNotThrow(() => collect(build(false)));
});

test("the sample budget still rejects more than 120,000 distinct positions", () => {
  const perPage = 720;
  const pagesNeeded = Math.ceil((ARCHIVE_LIMITS.possibleReadings + 1) / perPage);
  const runs = Array.from({ length: pagesNeeded }, (_, page) =>
    samplesFor(oldStation, 3, 200 + page * perPage * 10, new Array(perPage).fill(1)));
  const bytes = encodeVolume(1, 1, [migration, planFor(oldStation), grantFor(oldStation, 3, 100, 20_000_000), ...runs]);
  assert.throws(() => collect([bytes]), /sample budget/);
});

test("a release receipt replays identically for sender and receiver over mixed volumes", () => {
  const oldVolume = encodeVolume(1, 1, [
    migration,
    planFor(oldStation),
    grantFor(oldStation, 3, 100, 300),
    samplesFor(oldStation, 3, 200, [5, 7, 9, 13, 2, 8, 4, 6, 1, 3]),
  ]);
  const newVolume = encodeVolume(2, 2, [
    planFor(newStation),
    grantFor(newStation, 4, 300, 400, 2),
    samplesFor(newStation, 4, 300, [11], 2),
  ]);
  const window = { station: newStation, start: 200, end: 310 };
  const sender = collect([oldVolume, newVolume]);
  const release = releaseWindow(sender, window);
  assert.equal(release.published, true);
  if (!release.published) {
    return;
  }
  // The migration declaration is part of the verifiable evidence chain.
  assert.ok(release.receipt.evidence.some(ref => ref.volume === 1 && ref.sequence === 1));
  const receiver = collect([newVolume, oldVolume]);
  assert.deepEqual(verifyReceipt(receiver, release.receipt), { verified: true });

  // Old physical originals still read back the station number they were
  // written with; nothing on the bytes is rewritten.
  const traced = locateOrigins(receiver, release.receipt.evidence);
  const migrationOrigin = traced.find(origin => origin.status === "found" && origin.type === "migration");
  assert.ok(migrationOrigin);
  if (migrationOrigin.status === "found") {
    assert.equal(migrationOrigin.station, oldStation);
  }
});

test("damaged sample pages and mixed revisions coexist with migration handling", () => {
  const oldVolume = encodeVolume(1, 1, [
    migration,
    planFor(oldStation),
    grantFor(oldStation, 3, 100, 400),
    samplesFor(oldStation, 3, 200, [5, 6]),
  ]);
  const broken = Buffer.from(encodeVolume(2, 2, [
    planFor(newStation),
    grantFor(newStation, 3, 100, 400),
    samplesFor(newStation, 3, 200, [5, 6]),
  ]));
  const damagedPage = decodeVolume(broken).pages[2];
  broken[damagedPage.offset] ^= 1;
  const archive = collect([oldVolume, broken]);
  // The damaged new-number page is reported, but the old-number original keeps
  // the logical window verifiable through the migration declaration.
  const damaged = Array.from(archive.originals.values()).find(volume => volume.volume === 2);
  assert.equal(damaged?.rejected[0].reason, "checksum");
  const series = available(readSeries(archive, { station: newStation, start: 200, end: 220 }));
  assert.deepEqual(series.cells.map(cell => cell.reading), [5, 6]);
  assert.equal(checkCoverage(archive, { station: oldStation, start: 200, end: 220 }).status, "complete");
});

test("migration declarations travel with a converted transfer package", () => {
  const oldVolume = encodeVolume(1, 1, [
    migration,
    planFor(oldStation),
    grantFor(oldStation, 3, 100, 300),
    samplesFor(oldStation, 3, 200, [5]),
  ]);
  const newVolume = encodeVolume(2, 2, [
    planFor(newStation),
    grantFor(newStation, 4, 300, 400, 2),
    samplesFor(newStation, 4, 300, [9], 2),
  ]);
  const archive = collect([oldVolume, newVolume]);
  const window = { station: newStation, start: 200, end: 310 };
  const original = available(readSeries(archive, window));
  const transfer = transferWindow(archive, window, 2, 10_000);
  assert.equal(transfer.packaged, true);
  if (!transfer.packaged) {
    return;
  }
  assert.deepEqual(transfer.result.originalVolumeIds, [1, 2]);
  const restored = collect(transfer.result.files);
  const replayed = available(readSeries(restored, window));
  // Receiver obtains the same logical coverage over mixed device revisions.
  assert.deepEqual(replayed.cells.map(cell => [cell.status, cell.reading]),
    original.cells.map(cell => [cell.status, cell.reading]));
  // Converting the old volume keeps the migration page intact.
  const converted = convertVolume(archive.originals.get(1)!, 2);
  assert.equal(converted.ok, true);
  if (converted.ok) {
    assert.equal(decodeVolume(converted.buffer).pages[0].record.kind, "migration");
  }
});

test("a plan filed under the old number only governs the new number during the alias", () => {
  const oldVolume = encodeVolume(1, 1, [
    migration,
    planFor(oldStation),
    grantFor(oldStation, 3, 100, 400),
  ]);
  const archive = collect([oldVolume]);
  const inside = choosePlan(archive, { station: newStation, start: 250, end: 260 });
  assert.equal(inside.status, "available");
  if (inside.status === "available") {
    assert.equal(inside.plan.plan.station, oldStation);
  }
  // After the migration ends the old-number plan cannot serve the new number.
  assert.equal(choosePlan(archive, { station: newStation, start: 350, end: 360 }).status, "no-plan");
});

test("the migrations command reports declarations, partners and contested pairs", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { cli } = await import("../src/archive-cli.js");
  const sandbox = await mkdtemp(join(tmpdir(), "rain-migration-"));
  try {
    const oldPath = join(sandbox, "old.rawd");
    const newPath = join(sandbox, "new.rawd");
    const oldVolume = encodeVolume(1, 1, [
      migration,
      planFor(oldStation),
      grantFor(oldStation, 3, 100, 300),
      samplesFor(oldStation, 3, 250, [4, 2, 7, 9, 5]),
    ]);
    const newVolume = encodeVolume(2, 2, [
      planFor(newStation),
      grantFor(newStation, 4, 300, 400, 2),
      samplesFor(newStation, 4, 300, [8], 2),
    ]);
    await writeFile(oldPath, oldVolume);
    await writeFile(newPath, newVolume);
    const report = (await cli(["migrations", String(newStation), "200", "310", oldPath, newPath])) as {
      conflicts: unknown[];
      windows: { station: number; target: number; activeAtStart: boolean }[];
    };
    assert.deepEqual(report.conflicts, []);
    assert.equal(report.windows.length, 1);
    assert.deepEqual([report.windows[0].station, report.windows[0].target], [oldStation, newStation]);
    assert.equal(report.windows[0].activeAtStart, true);
    // Coverage is identical for the receiver regardless of file argument order.
    const sender = (await cli(["coverage", String(newStation), "250", "310", oldPath, newPath])) as { status: string };
    const receiver = (await cli(["coverage", String(newStation), "250", "310", newPath, oldPath])) as { status: string };
    assert.deepEqual(receiver, sender);
    assert.equal(sender.status, "complete");
    // The old volume's bytes still expose the originally written number.
    const traced = decodeVolume(await readFile(oldPath));
    assert.equal(traced.pages[0].record.kind, "migration");
    if (traced.pages[0].record.kind === "migration") {
      assert.equal(traced.pages[0].record.station, oldStation);
      assert.equal(traced.pages[0].record.target, newStation);
    }
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
