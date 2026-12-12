import type { PageRef } from "../wire/volume.js";
import type { StationMigration } from "../wire/records.js";
import { type Archive, type RecordPage, pagesOf } from "./intake.js";

/**
 * A station-number migration is a declared, time-bounded alias between two
 * physical station numbers. Aliasing only holds while at least one
 * non-conflicting declaration covering the tick links the two numbers.
 */

export interface MigrationEdge {
  declaration: StationMigration;
  evidence: PageRef[];
}

export interface MigrationWindow {
  station: number;
  target: number;
  start: number;
  end: number;
  declarations: {
    declaration: number;
    start: number;
    end: number;
    evidence: PageRef[];
  }[];
}

function migrationKey(a: number, b: number): string {
  return a < b ? a + "->" + b : b + "->" + a;
}

function pairOf(record: StationMigration): [number, number] {
  return [Math.min(record.station, record.target), Math.max(record.station, record.target)];
}

function sameWindow(a: StationMigration, b: StationMigration): boolean {
  return a.start === b.start && a.end === b.end;
}

/**
 * Index every verifiable migration declaration by the unordered pair of
 * station numbers it links. A pair whose declarations do not agree on a
 * single window is contested and can never establish an alias.
 */
export function migrationEdges(archive: Archive): Map<string, MigrationEdge[]> {
  const groups = new Map<string, MigrationEdge[]>();
  for (const page of archive.pages) {
    if (page.record.kind !== "migration") {
      continue;
    }
    const record = page.record;
    const key = migrationKey(record.station, record.target);
    const edges = groups.get(key) ?? [];
    edges.push({ declaration: record, evidence: [page.ref] });
    groups.set(key, edges);
  }
  return groups;
}

function edgesBetween(edges: Map<string, MigrationEdge[]>, a: number, b: number): MigrationEdge[] {
  return edges.get(migrationKey(a, b)) ?? [];
}

/**
 * The other station number that `station` was declared to share an identity
 * with at `tick`, or null when no verifiable alias covers the tick. A
 * contested declaration pair or multiple possible partners fail closed.
 */
export function linkedStation(archive: Archive, station: number, tick: number): number | null {
  const edges = migrationEdges(archive);
  let partner: number | null = null;
  for (const { declaration } of Array.from(edges.values()).flat()) {
    const covers = declaration.start <= tick && tick < declaration.end;
    if (!covers || (declaration.station !== station && declaration.target !== station)) {
      continue;
    }
    const other = declaration.station === station ? declaration.target : declaration.station;
    // Every declaration of this pair that covers the tick must agree on one
    // window; declarations for other time spans do not contest this tick.
    const active = edgesBetween(edges, station, other)
      .filter(edge => edge.declaration.start <= tick && tick < edge.declaration.end);
    if (active.some(edge => !sameWindow(edge.declaration, declaration))) {
      return null;
    }
    if (partner !== null && partner !== other) {
      return null;
    }
    partner = other;
  }
  return partner;
}

/**
 * Whether a page physically written under `pageStation` may be read as part
 * of the logical station queried as `station` at `tick`.
 */
export function stationAliasedAt(
  archive: Archive,
  station: number,
  pageStation: number,
  tick: number,
): boolean {
  if (pageStation === station) {
    return true;
  }
  return linkedStation(archive, station, tick) === pageStation;
}

/**
 * Stable identity of the logical station owning a sample position: the two
 * members of an active, uncontested alias share one position, so a
 * measurement registered under both numbers is the same position once.
 */
export function logicalStationKey(archive: Archive, station: number, tick: number): string {
  const partner = linkedStation(archive, station, tick);
  if (partner === null) {
    return "s:" + station;
  }
  const low = Math.min(station, partner);
  const high = Math.max(station, partner);
  return "g:" + low + ":" + high;
}

export function migrationPages(archive: Archive, station: number): RecordPage<"migration">[] {
  return pagesOf(archive, station, "migration");
}

/**
 * Describe the declarations that can be checked when querying `station`,
 * including declarations physically filed under the partner number.
 * Contested pairs are reported separately and never alias anything.
 */
export function describeMigrations(archive: Archive, station: number): {
  windows: MigrationWindow[];
  conflicts: { station: number; target: number; evidence: PageRef[] }[];
} {
  const related: MigrationEdge[] = [];
  for (const edges of migrationEdges(archive).values()) {
    if (edges.some(({ declaration }) => declaration.station === station || declaration.target === station)) {
      related.push(...edges);
    }
  }
  const byPair = new Map<string, MigrationEdge[]>();
  for (const edge of related) {
    const key = migrationKey(edge.declaration.station, edge.declaration.target);
    const list = byPair.get(key) ?? [];
    list.push(edge);
    byPair.set(key, list);
  }
  const windows: MigrationWindow[] = [];
  const conflicts: { station: number; target: number; evidence: PageRef[] }[] = [];
  for (const [, edges] of Array.from(byPair).sort(([a], [b]) => a.localeCompare(b))) {
    const first = edges[0].declaration;
    const evidence = edges.flatMap(edge => edge.evidence)
      .sort((a, b) => a.volume - b.volume || a.sequence - b.sequence);
    // Only declarations that actually overlap in time can contradict.
    const contested = edges.some(edge => edges.some(other =>
      edge !== other
      && Math.max(edge.declaration.start, other.declaration.start)
        < Math.min(edge.declaration.end, other.declaration.end)
      && !sameWindow(edge.declaration, other.declaration)));
    if (contested) {
      conflicts.push({
        station: Math.min(first.station, first.target),
        target: Math.max(first.station, first.target),
        evidence,
      });
      continue;
    }
    const declarations = new Map<number, { start: number; end: number; evidence: PageRef[] }>();
    for (const edge of edges) {
      const row = declarations.get(edge.declaration.declaration) ?? {
        start: edge.declaration.start,
        end: edge.declaration.end,
        evidence: [],
      };
      for (const ref of edge.evidence) {
        if (!row.evidence.some(item => item.volume === ref.volume && item.sequence === ref.sequence)) {
          row.evidence.push(ref);
        }
      }
      declarations.set(edge.declaration.declaration, row);
    }
    const [low, high] = pairOf(first);
    windows.push({
      station: low,
      target: high,
      start: Math.min(...edges.map(edge => edge.declaration.start)),
      end: Math.max(...edges.map(edge => edge.declaration.end)),
      declarations: Array.from(declarations.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([declaration, row]) => ({
          declaration,
          start: row.start,
          end: row.end,
          evidence: row.evidence.sort((a, b) => a.volume - b.volume || a.sequence - b.sequence),
        })),
    });
  }
  windows.sort((a, b) => a.station - b.station || a.target - b.target || a.start - b.start);
  conflicts.sort((a, b) => a.station - b.station || a.target - b.target);
  return { windows, conflicts };
}
