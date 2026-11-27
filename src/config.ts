import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadStationsFromDb, saveStationsToDb } from './db.js';
import type { PlatformConfig, PlatformPresetKey, StationConfig, ZoneDefinition } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const LEGACY_CONFIG_FILE = path.join(DATA_DIR, 'station-config.runtime.json');
const STORE_FILE = path.join(DATA_DIR, 'stations-store.runtime.json');

export interface StationsStore {
  activeStationCode: string;
  stations: StationConfig[];
}

export const PLATFORM_PRESETS: Record<
  Exclude<PlatformPresetKey, 'CUSTOM'>,
  { label: string; lengthM: number; zoneCount: number }
> = {
  SHORT_360: { label: 'Short / Halt (360m · 4 Zones)', lengthM: 360, zoneCount: 4 },
  MEDIUM_450: { label: 'Medium (450m · 5 Zones)', lengthM: 450, zoneCount: 5 },
  STANDARD_550: { label: 'Standard BG (550m · 6 Zones)', lengthM: 550, zoneCount: 6 },
  LONG_600: { label: 'Long Express (600m · 6 Zones)', lengthM: 600, zoneCount: 6 },
};

const ZONE_COLORS = [
  '#3B82F6',
  '#10B981',
  '#F59E0B',
  '#8B5CF6',
  '#EC4899',
  '#06B6D4',
  '#F97316',
  '#84CC16',
];

export function buildZones(lengthM: number, zoneCount: number): ZoneDefinition[] {
  const safeCount = Math.max(1, Math.min(12, Math.round(zoneCount)));
  const safeLength = Math.max(50, Math.min(1500, Math.round(lengthM)));
  const step = safeLength / safeCount;
  return Array.from({ length: safeCount }, (_, i) => {
    const label = String(i + 1);
    const startM = Math.round(i * step);
    const endM = i === safeCount - 1 ? safeLength : Math.round((i + 1) * step);
    return {
      id: `ZONE-${label}`,
      label,
      startM,
      endM,
      color: ZONE_COLORS[i % ZONE_COLORS.length],
    };
  });
}

export function createPlatformConfig(
  platformNo: string,
  preset: PlatformPresetKey = 'STANDARD_550',
  customLengthM?: number,
  customZoneCount?: number
): PlatformConfig {
  const base =
    preset === 'CUSTOM'
      ? {
          lengthM: customLengthM ?? 550,
          zoneCount: customZoneCount ?? 6,
        }
      : PLATFORM_PRESETS[preset];

  return {
    platformNo,
    preset,
    lengthM: base.lengthM,
    zoneCount: base.zoneCount,
    upOffsetM: 20,
    downOffsetM: 20,
    zones: buildZones(base.lengthM, base.zoneCount),
  };
}

export function getDefaultStationConfig(
  stationCode = 'GTW',
  overrides?: Partial<StationConfig>
): StationConfig {
  const code = stationCode.trim().toUpperCase() || 'GTW';
  const isGtw = code === 'GTW';
  return {
    stationCode: code,
    stationName: overrides?.stationName || (isGtw ? 'Gatora' : code),
    stationNameHindi: overrides?.stationNameHindi || (isGtw ? 'गतोरा' : code),
    zoneCode: overrides?.zoneCode || 'SECR',
    division: overrides?.division || 'Bilaspur',
    upTowardsLabel: overrides?.upTowardsLabel || (isGtw ? 'Bilaspur (BSP)' : 'UP Side'),
    downTowardsLabel: overrides?.downTowardsLabel || (isGtw ? 'Champa (CPH)' : 'DOWN Side'),
    upNeighborCodes:
      overrides?.upNeighborCodes ||
      (isGtw ? ['BSP', 'USL', 'KGB', 'PND', 'APR', 'BYL', 'BYT', 'R', 'DURG', 'G', 'NGP'] : []),
    downNeighborCodes:
      overrides?.downNeighborCodes ||
      (isGtw ? ['JRMG', 'AKT', 'NIA', 'CPH', 'RIG', 'JSG', 'KRBA', 'ROU', 'TATA', 'HWH'] : []),
    platforms:
      overrides?.platforms && overrides.platforms.length > 0
        ? overrides.platforms
        : [createPlatformConfig('1', 'STANDARD_550'), createPlatformConfig('2', 'STANDARD_550')],
    stoppingTrains: overrides?.stoppingTrains || [],
    trainDirections: overrides?.trainDirections || {},
    customRakes: overrides?.customRakes || {},
    demoMode: overrides?.demoMode || 'LIVE',
    windowMode: overrides?.windowMode || 'STRICT_60_15_10',
    rotationSeconds: overrides?.rotationSeconds ?? 12,
    languageIntervalSeconds: overrides?.languageIntervalSeconds ?? 8,
    announcementText: overrides?.announcementText ?? '',
    devTestClockHHMM: overrides?.devTestClockHHMM ?? null,
    devTestTrain: overrides?.devTestTrain ?? null,
  };
}

export function normalizeStationConfig(cfg: Partial<StationConfig>): StationConfig {
  const base = getDefaultStationConfig(cfg.stationCode || 'GTW');
  const platformsInput =
    Array.isArray(cfg.platforms) && cfg.platforms.length > 0 ? cfg.platforms : base.platforms;

  return {
    ...base,
    ...cfg,
    stationCode: (cfg.stationCode || base.stationCode).trim().toUpperCase(),
    stationName: (cfg.stationName || base.stationName).trim(),
    stationNameHindi: (cfg.stationNameHindi || cfg.stationName || base.stationNameHindi).trim(),
    zoneCode: (cfg.zoneCode || base.zoneCode).trim().toUpperCase(),
    division: (cfg.division || base.division).trim(),
    upNeighborCodes: Array.isArray(cfg.upNeighborCodes)
      ? cfg.upNeighborCodes.map((s) => s.trim().toUpperCase()).filter(Boolean)
      : base.upNeighborCodes,
    downNeighborCodes: Array.isArray(cfg.downNeighborCodes)
      ? cfg.downNeighborCodes.map((s) => s.trim().toUpperCase()).filter(Boolean)
      : base.downNeighborCodes,
    stoppingTrains: Array.isArray(cfg.stoppingTrains) ? cfg.stoppingTrains : base.stoppingTrains,
    platforms: platformsInput.map((pf) => {
      const preset = pf.preset || (pf.lengthM || pf.zoneCount ? 'CUSTOM' : 'STANDARD_550');
      const presetDims = preset === 'CUSTOM' ? null : PLATFORM_PRESETS[preset];
      const lengthM = presetDims
        ? presetDims.lengthM
        : Math.max(50, Math.min(1500, Number(pf.lengthM) || 550));
      const zoneCount = presetDims
        ? presetDims.zoneCount
        : Math.max(1, Math.min(12, Number(pf.zoneCount) || 6));
      return {
        ...pf,
        platformNo: String(pf.platformNo).trim() || '1',
        preset,
        lengthM,
        zoneCount,
        upOffsetM: Math.max(0, Math.min(80, Number(pf.upOffsetM) ?? 20)),
        downOffsetM: Math.max(0, Math.min(80, Number(pf.downOffsetM) ?? 20)),
        zones: buildZones(lengthM, zoneCount),
      };
    }),
  };
}

let memoryStore: StationsStore | null = null;

function readDiskStore(): StationsStore {
  const envDefaultCode = (process.env.STATION_CODE || 'GTW').trim().toUpperCase();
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
      const migrated: StationsStore = {
        activeStationCode: legacy.stationCode,
        stations: [legacy],
      };
      return migrated;
    }
  } catch {
    // Fallback to default store
  }

  const initial = getDefaultStationConfig(envDefaultCode);
  return {
    activeStationCode: initial.stationCode,
    stations: [initial],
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

export function saveStationsStore(store: StationsStore): StationsStore {
  const stations = store.stations.map(normalizeStationConfig);
  const hasActive = stations.some((s) => s.stationCode === store.activeStationCode.toUpperCase());
  const normalized: StationsStore = {
    activeStationCode: hasActive
      ? store.activeStationCode.toUpperCase()
      : stations[0]?.stationCode || 'GTW',
    stations,
  };
  memoryStore = normalized;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STORE_FILE, JSON.stringify(normalized, null, 2), 'utf-8');
  } catch {
    // Non-fatal on ephemeral/read-only cloud disks
  }
  void saveStationsToDb(normalized);
  return normalized;
}

export function loadStationConfig(): StationConfig {
  const store = loadStationsStore();
  return (
    store.stations.find((s) => s.stationCode === store.activeStationCode) ||
    store.stations[0] ||
    getDefaultStationConfig('GTW')
  );
}

export function saveStationConfig(next: StationConfig): StationConfig {
  const store = loadStationsStore();
  const normalized = normalizeStationConfig(next);
  const idx = store.stations.findIndex((s) => s.stationCode === normalized.stationCode);
  if (idx >= 0) {
    store.stations[idx] = normalized;
  } else {
    store.stations.push(normalized);
  }
  store.activeStationCode = normalized.stationCode;
  saveStationsStore(store);
  return normalized;
}
