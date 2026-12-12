import type { PageRef, Page } from "../wire/volume.js";
import type { DeviceGrant, StationPlan } from "../wire/records.js";
import { linkedStation } from "./migrations.js";
import { pagesOf, type Archive } from "./intake.js";

export interface Window {
  station: number;
  start: number;
  end: number;
}

export interface DeclaredPlan {
  plan: StationPlan;
  evidence: PageRef[];
}

export interface RegisteredDevice {
  grant: DeviceGrant;
  evidence: PageRef[];
}

export type PlanResult =
  | { status: "available"; plan: DeclaredPlan }
  | { status: "no-plan" | "plan-conflict" | "off-grid"; evidence: PageRef[] };

export type DeviceResult =
  | { status: "authorised"; device: RegisteredDevice }
  | { status: "no-device" | "handoff-conflict"; evidence: PageRef[] };

export function assertWindow(window: Window): void {
  if (!Number.isInteger(window.station) || window.station < 1 || window.station > 65_535) {
    throw new RangeError("invalid station");
  }
  if (!Number.isInteger(window.start) || !Number.isInteger(window.end)
      || window.start < 0 || window.end > 20_000_000 || window.end <= window.start) {
    throw new RangeError("invalid observation window");
  }
}

function samePlan(a: StationPlan, b: StationPlan): boolean {
  return a.start === b.start && a.end === b.end && a.interval === b.interval && a.band === b.band;
}

function planUsableFor(archive: Archive, page: Page, window: Window): boolean {
  const record = page.record;
  if (record.kind !== "plan") {
    return false;
  }
  if (record.station === window.station) {
    return true;
  }
  // A plan filed under the partner number only governs the queried station
  // while a verifiable migration links the two numbers inside the window.
  const overlapStart = Math.max(record.start, window.start);
  const overlapEnd = Math.min(record.end, window.end);
  if (overlapStart >= overlapEnd) {
    return false;
  }
  for (let tick = overlapStart; tick < overlapEnd; tick++) {
    if (linkedStation(archive, window.station, tick) !== record.station) {
      return false;
    }
  }
  return true;
}

export function choosePlan(archive: Archive, window: Window): PlanResult {
  assertWindow(window);
  const stations = new Set<number>([window.station]);
  for (const page of archive.pages) {
    if (page.record.kind !== "migration") {
      continue;
    }
    const declaration = page.record;
    if (declaration.start >= window.end || declaration.end <= window.start) {
      continue;
    }
    if (declaration.station === window.station) {
      stations.add(declaration.target);
    } else if (declaration.target === window.station) {
      stations.add(declaration.station);
    }
  }
  const pages = Array.from(stations)
    .flatMap(station => pagesOf(archive, station, "plan"))
    .filter(page => planUsableFor(archive, page, window));
  const candidates = pages.filter(({ record }) => record.start <= window.start && record.end >= window.end);
  if (!candidates.length) {
    return { status: "no-plan", evidence: [] };
  }
  let revision = 0;
  for (const candidate of candidates) {
    revision = Math.max(revision, candidate.record.revision);
  }
  const matching = candidates.filter(page => page.record.revision === revision);
  const first = matching[0].record;
  const evidence = matching.map(page => page.ref);
  if (matching.some(page => !samePlan(page.record, first))) {
    return { status: "plan-conflict", evidence };
  }
  if ((window.start - first.start) % first.interval !== 0
      || (window.end - first.start) % first.interval !== 0) {
    return { status: "off-grid", evidence };
  }
  return { status: "available", plan: { plan: first, evidence } };
}

function grantKey(grant: DeviceGrant): string {
  return [grant.device, grant.grant, grant.start, grant.end].join(":");
}

export function registerDevices(archive: Archive, station: number): RegisteredDevice[] {
  const groups = new Map<string, RegisteredDevice>();
  for (const { record, ref } of pagesOf(archive, station, "grant")) {
    const key = grantKey(record);
    const previous = groups.get(key);
    if (previous) {
      previous.evidence.push(ref);
    } else {
      groups.set(key, { grant: record, evidence: [ref] });
    }
  }
  return Array.from(groups.values());
}

/**
 * Grants physically filed under either number of a migration pair form one
 * registry, but a grant only carries authority on a tick where a
 * non-conflicting migration links its station number to the queried one.
 */
export function registerLogicalDevices(archive: Archive, station: number): RegisteredDevice[] {
  const groups = new Map<string, RegisteredDevice>();
  const stations = new Set<number>([station]);
  for (const page of archive.pages) {
    if (page.record.kind !== "migration") {
      continue;
    }
    const declaration = page.record;
    if (declaration.station === station) {
      stations.add(declaration.target);
    } else if (declaration.target === station) {
      stations.add(declaration.station);
    }
  }
  const collect = (owner: number): void => {
    for (const { record, ref } of pagesOf(archive, owner, "grant")) {
      const key = grantKey(record);
      const previous = groups.get(key);
      if (previous) {
        if (!previous.evidence.some(item => item.volume === ref.volume && item.sequence === ref.sequence)) {
          previous.evidence.push(ref);
        }
      } else {
        groups.set(key, { grant: record, evidence: [ref] });
      }
    }
  };
  for (const owner of stations) {
    collect(owner);
  }
  // Per-tick eligibility is decided by authorisedDevice against the alias
  // active at that exact tick, so grants are retained unfiltered here.
  return Array.from(groups.values());
}

export function authorisedDevice(
  archive: Archive,
  devices: RegisteredDevice[],
  station: number,
  tick: number,
): DeviceResult {
  const matching = devices.filter(({ grant }) => {
    if (!(grant.start <= tick && tick < grant.end)) {
      return false;
    }
    if (grant.station === station) {
      return true;
    }
    // A grant under the old or new number only applies while the migration
    // linking that number to the queried station actually covers the tick.
    return linkedStation(archive, station, tick) === grant.station;
  });
  if (matching.length === 0) {
    return { status: "no-device", evidence: [] };
  }
  if (matching.length > 1) {
    return { status: "handoff-conflict", evidence: matching.flatMap(device => device.evidence) };
  }
  return { status: "authorised", device: matching[0] };
}

export interface DeviceInterval {
  start: number;
  end: number;
  authority: DeviceResult["status"];
  devices: number[];
}

export function describeHandoffs(archive: Archive, window: Window): DeviceInterval[] {
  assertWindow(window);
  const devices = registerLogicalDevices(archive, window.station);
  const endpoints = new Set([window.start, window.end]);
  for (const { grant } of devices) {
    if (window.start < grant.start && grant.start < window.end) {
      endpoints.add(grant.start);
    }
    if (window.start < grant.end && grant.end < window.end) {
      endpoints.add(grant.end);
    }
  }
  // Alias starts and ends change which grants carry authority, so split there.
  for (const page of archive.pages) {
    if (page.record.kind !== "migration") {
      continue;
    }
    const declaration = page.record;
    if (declaration.station !== window.station && declaration.target !== window.station) {
      continue;
    }
    for (const boundary of [declaration.start, declaration.end]) {
      if (window.start < boundary && boundary < window.end) {
        endpoints.add(boundary);
      }
    }
  }
  const ordered = Array.from(endpoints).sort((a, b) => a - b);
  const intervals: DeviceInterval[] = [];
  for (let index = 1; index < ordered.length; index++) {
    const start = ordered[index - 1];
    const active = devices
      .filter(({ grant }) => grant.start <= start && start < grant.end
        && (grant.station === window.station
          || linkedStation(archive, window.station, start) === grant.station))
      .map(({ grant }) => grant.device);
    intervals.push({
      start,
      end: ordered[index],
      authority: authorisedDevice(archive, devices, window.station, start).status,
      devices: Array.from(new Set(active)).sort((a, b) => a - b),
    });
  }
  return intervals;
}
