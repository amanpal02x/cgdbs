import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config/env.js';
import { normalizeStationConfig } from '../config/presets.js';
import {
  findDivisionByCode,
  findDivisionById,
  invalidateDivisionCache,
  listDivisions,
} from '../db/division.repo.js';
import { loadStationsFromDb, saveStationsToDb, type StationsStore } from '../db/station.repo.js';
import { invalidateBoardStateCache } from './scheduler.service.js';
import type { StationConfig, UserRecord } from '../types/index.js';

const LEGACY_CONFIG_FILE = path.join(DATA_DIR, 'station-config.runtime.json');
const STORE_FILE = path.join(DATA_DIR, 'stations-store.runtime.json');

let memoryStore: StationsStore | null = null;

function readDiskStore(): StationsStore {
  try {
    if (fs.existsSync(STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf-8')) as Partial<StationsStore>;
      if (Array.isArray(parsed.stations) && parsed.stations.length > 0) {
        const stations = parsed.stations.map(normalizeStationConfig);
        const activeCode = (parsed.activeStationCode || stations[0].stationCode).toUpperCase();
        const hasActive = stations.some((s) => s.stationCode === activeCode);
        return {
          activeStationCode: hasActive ? activeCode : stations[0].stationCode,
          stations,
        };
      }
    }

    if (fs.existsSync(LEGACY_CONFIG_FILE)) {
      const legacy = normalizeStationConfig(
        JSON.parse(fs.readFileSync(LEGACY_CONFIG_FILE, 'utf-8')) as Partial<StationConfig>
      );
      return {
        activeStationCode: legacy.stationCode,
        stations: [legacy],
      };
    }
  } catch {
    // Fallback to empty multi-station store
  }

  return {
    activeStationCode: '',
    stations: [],
  };
}

export async function hydrateStationsStoreFromDb(): Promise<void> {
  const local = loadStationsStore();
  const fromDb = await loadStationsFromDb();
  if (fromDb && fromDb.stations.length > 0) {
    const stations = fromDb.stations.map(normalizeStationConfig);
    const hasActive = stations.some((s) => s.stationCode === fromDb.activeStationCode);
    memoryStore = {
      activeStationCode: hasActive ? fromDb.activeStationCode : stations[0].stationCode,
      stations,
    };
  } else {
    memoryStore = local;
    await saveStationsToDb(local);
  }
}

export function loadStationsStore(): StationsStore {
  if (!memoryStore) {
    memoryStore = readDiskStore();
  }
  return {
    activeStationCode: memoryStore.activeStationCode,
    stations: memoryStore.stations.map((s) => ({ ...s })),
  };
}

export function saveStationsStore(
  store: StationsStore,
  options?: { invalidateStationCode?: string }
): StationsStore {
  const stations = store.stations.map(normalizeStationConfig);
  const hasActive = stations.some((s) => s.stationCode === store.activeStationCode.toUpperCase());
  const normalized: StationsStore = {
    activeStationCode: hasActive
      ? store.activeStationCode.toUpperCase()
      : stations[0]?.stationCode || '',
    stations,
  };
  memoryStore = normalized;
  invalidateDivisionCache();
  invalidateBoardStateCache(options?.invalidateStationCode);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STORE_FILE, JSON.stringify(normalized, null, 2), 'utf-8');
  } catch {
    // Non-fatal on read-only cloud disks
  }
  void saveStationsToDb(normalized);
  return normalized;
}

export function loadStationConfig(): StationConfig | null {
  const store = loadStationsStore();
  return (
    store.stations.find((s) => s.stationCode === store.activeStationCode) ||
    store.stations[0] ||
    null
  );
}

export function saveStationConfig(
  next: StationConfig,
  options?: { preserveActive?: boolean }
): StationConfig {
  const store = loadStationsStore();
  const normalized = normalizeStationConfig(next);
  const idx = store.stations.findIndex((s) => s.stationCode === normalized.stationCode);
  if (idx >= 0) {
    store.stations[idx] = normalized;
  } else {
    store.stations.push(normalized);
  }
  if (!options?.preserveActive) {
    store.activeStationCode = normalized.stationCode;
  }
  saveStationsStore(store, { invalidateStationCode: normalized.stationCode });
  return normalized;
}

export function getStationsForActor(actor: UserRecord): StationConfig[] {
  const store = loadStationsStore();
  if (actor.role === 'SUPER_ADMIN') {
    return store.stations;
  }
  if (actor.role === 'DIVISIONAL_ADMIN') {
    return store.stations.filter(
      (s) =>
        (actor.divisionId && s.divisionId === actor.divisionId) ||
        (actor.divisionName &&
          s.division.trim().toLowerCase() === actor.divisionName.trim().toLowerCase())
    );
  }
  return store.stations.filter((s) => s.stationCode === actor.stationCode);
}

export function canActorAccessStation(actor: UserRecord, station: StationConfig): boolean {
  if (actor.role === 'SUPER_ADMIN') return true;
  if (actor.role === 'DIVISIONAL_ADMIN') {
    if (actor.divisionId && station.divisionId) {
      return station.divisionId === actor.divisionId;
    }
    if (actor.divisionName) {
      return station.division.trim().toLowerCase() === actor.divisionName.trim().toLowerCase();
    }
    return false;
  }
  return station.stationCode === actor.stationCode;
}

export function buildDisplayUrlPath(station: Pick<StationConfig, 'stationCode' | 'displayToken'>): string {
  const code = station.stationCode.toLowerCase();
  return station.displayToken ? `/display/${code}?k=${station.displayToken}` : `/display/${code}`;
}

export async function resolveDivisionAssignment(divisionId?: string | null, divisionName?: string) {
  if (divisionId) {
    const byId = await findDivisionById(divisionId);
    if (byId) return byId;
  }
  if (divisionName) {
    const byCode = await findDivisionByCode(divisionName);
    if (byCode) return byCode;
    const all = await listDivisions();
    const byName = all.find((d) => d.name.trim().toLowerCase() === divisionName.trim().toLowerCase());
    if (byName) return byName;
  }
  return null;
}
