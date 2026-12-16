import crypto from 'node:crypto';
import type { PlatformConfig, PlatformPresetKey, StationConfig, ZoneDefinition } from '../types/index.js';

export const PLATFORM_PRESETS: Record<
  Exclude<PlatformPresetKey, 'CUSTOM'>,
  { label: string; lengthM: number; zoneCount: number }
> = {
  SHORT_360: { label: 'Short / Halt (360m · 4 Zones)', lengthM: 360, zoneCount: 4 },
  MEDIUM_450: { label: 'Medium (450m · 5 Zones)', lengthM: 450, zoneCount: 5 },
  STANDARD_550: { label: 'Standard BG (550m · 6 Zones)', lengthM: 550, zoneCount: 6 },
  LONG_600: { label: 'Long Express (600m · 6 Zones)', lengthM: 600, zoneCount: 6 },
};

export const DEFAULT_CUSTOM_RAKES: Record<string, string[]> = {
  '18239': [
    'ENG',
    'SLR',
    'GS',
    'GS',
    'S1',
    'S2',
    'S3',
    'S4',
    'S5',
    'S6',
    'S7',
    'M1',
    'B1',
    'B2',
    'B3',
    'B4',
    'B5',
    'A1',
    'A2',
    'HA1',
    'GS',
    'GS',
    'EOG',
  ],
  '18240': [
    'ENG',
    'EOG',
    'GS',
    'GS',
    'HA1',
    'A2',
    'A1',
    'B5',
    'B4',
    'B3',
    'B2',
    'B1',
    'M1',
    'S7',
    'S6',
    'S5',
    'S4',
    'S3',
    'S2',
    'S1',
    'GS',
    'GS',
    'SLR',
  ],
};

export const DEFAULT_COACH_GUIDANCE_WINDOW_MINUTES = 30;
export const DEFAULT_LEFT_END_LABEL = 'HWH END';
export const DEFAULT_RIGHT_END_LABEL = 'BSP END';
export const DEFAULT_ZONE1_AT: 'DOWN' | 'UP' = 'DOWN';

export function sanitizeCoachGuidanceWindowMinutes(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_COACH_GUIDANCE_WINDOW_MINUTES;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    return DEFAULT_COACH_GUIDANCE_WINDOW_MINUTES;
  }
  return Math.max(5, Math.min(240, Math.round(num)));
}

function sanitizeCustomRakes(
  raw?: Record<string, string[]>
): Record<string, string[]> {
  if (!raw || typeof raw !== 'object') return {};
  const cleaned: Record<string, string[]> = {};
  for (const [trainNo, coaches] of Object.entries(raw)) {
    const key = String(trainNo).trim();
    if (!key || !Array.isArray(coaches)) continue;
    const normalized = coaches
      .map((c) => String(c || '').trim().toUpperCase())
      .filter((c) => c.length > 0 && c !== 'X')
      .map((c) => (c === 'L' ? 'ENG' : c));
    if (normalized.length > 0) {
      cleaned[key] = normalized;
    }
  }
  return cleaned;
}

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

export function generateDisplayToken(): string {
  return crypto.randomBytes(12).toString('hex');
}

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
  stationCode = '',
  overrides?: Partial<StationConfig>
): StationConfig {
  const code = stationCode.trim().toUpperCase();
  return {
    stationCode: code,
    stationName: overrides?.stationName || code,
    stationNameHindi: overrides?.stationNameHindi || overrides?.stationName || code,
    zoneCode: overrides?.zoneCode || '',
    division: overrides?.division || '',
    divisionId: overrides?.divisionId ?? null,
    displayToken: overrides?.displayToken || generateDisplayToken(),
    displayEnabled: overrides?.displayEnabled ?? true,
    coachGuidanceEnabled: overrides?.coachGuidanceEnabled ?? true,
    coachGuidanceWindowMinutes: sanitizeCoachGuidanceWindowMinutes(
      overrides?.coachGuidanceWindowMinutes
    ),
    leftEndLabel: (overrides?.leftEndLabel || DEFAULT_LEFT_END_LABEL).trim(),
    rightEndLabel: (overrides?.rightEndLabel || DEFAULT_RIGHT_END_LABEL).trim(),
    zone1At:
      overrides?.zone1At === 'UP' || overrides?.zone1At === 'DOWN'
        ? overrides.zone1At
        : DEFAULT_ZONE1_AT,
    upTowardsLabel: overrides?.upTowardsLabel || 'UP Side',
    downTowardsLabel: overrides?.downTowardsLabel || 'DOWN Side',
    upNeighborCodes: overrides?.upNeighborCodes || [],
    downNeighborCodes: overrides?.downNeighborCodes || [],
    platforms:
      overrides?.platforms && overrides.platforms.length > 0
        ? overrides.platforms
        : [createPlatformConfig('1', 'STANDARD_550'), createPlatformConfig('2', 'STANDARD_550')],
    stoppingTrains: overrides?.stoppingTrains || [],
    trainDirections: overrides?.trainDirections || {},
    hiddenCoachTrains: overrides?.hiddenCoachTrains || [],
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
  const base = getDefaultStationConfig(cfg.stationCode || '');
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
    divisionId: cfg.divisionId ?? base.divisionId ?? null,
    displayToken: cfg.displayToken || base.displayToken || generateDisplayToken(),
    displayEnabled: cfg.displayEnabled ?? base.displayEnabled ?? true,
    coachGuidanceEnabled: cfg.coachGuidanceEnabled ?? base.coachGuidanceEnabled ?? true,
    coachGuidanceWindowMinutes: sanitizeCoachGuidanceWindowMinutes(
      cfg.coachGuidanceWindowMinutes ?? base.coachGuidanceWindowMinutes
    ),
    leftEndLabel: (cfg.leftEndLabel || base.leftEndLabel || DEFAULT_LEFT_END_LABEL).trim(),
    rightEndLabel: (cfg.rightEndLabel || base.rightEndLabel || DEFAULT_RIGHT_END_LABEL).trim(),
    zone1At:
      cfg.zone1At === 'UP' || cfg.zone1At === 'DOWN'
        ? cfg.zone1At
        : DEFAULT_ZONE1_AT,
    upNeighborCodes: Array.isArray(cfg.upNeighborCodes)
      ? cfg.upNeighborCodes.map((s) => s.trim().toUpperCase()).filter(Boolean)
      : base.upNeighborCodes,
    downNeighborCodes: Array.isArray(cfg.downNeighborCodes)
      ? cfg.downNeighborCodes.map((s) => s.trim().toUpperCase()).filter(Boolean)
      : base.downNeighborCodes,
    stoppingTrains: Array.isArray(cfg.stoppingTrains) ? cfg.stoppingTrains : base.stoppingTrains,
    hiddenCoachTrains: Array.isArray(cfg.hiddenCoachTrains)
      ? Array.from(new Set(cfg.hiddenCoachTrains.map((s) => String(s).trim()).filter(Boolean)))
      : base.hiddenCoachTrains,
    customRakes: sanitizeCustomRakes(cfg.customRakes ?? base.customRakes),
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
