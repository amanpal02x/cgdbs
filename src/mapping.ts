import { createPlatformConfig } from './config.js';
import type {
  Direction,
  MappedCoach,
  PlatformConfig,
  RawCoachInput,
  StationConfig,
  ZoneGuidance,
} from './types.js';

export function resolveDirection(
  trainNo: string,
  stationCodesSequence: string[],
  config: StationConfig
): { direction: Direction; source: 'VERIFIED_CONFIG' | 'ROUTE_INFERRED' | 'UNKNOWN' } {
  const verified = config.trainDirections[trainNo];
  if (verified === 'UP' || verified === 'DOWN') {
    return { direction: verified, source: 'VERIFIED_CONFIG' };
  }

  if (stationCodesSequence.length > 0) {
    const upperSeq = stationCodesSequence.map((s) => s.trim().toUpperCase());
    const idx = upperSeq.indexOf(config.stationCode.toUpperCase());
    if (idx !== -1) {
      const before = upperSeq.slice(0, idx);
      const after = upperSeq.slice(idx + 1);

      const upSet = new Set(config.upNeighborCodes.map((c) => c.toUpperCase()));
      const downSet = new Set(config.downNeighborCodes.map((c) => c.toUpperCase()));

      const upAfter = after.some((c) => upSet.has(c));
      const downBefore = before.some((c) => downSet.has(c));
      const upBefore = before.some((c) => upSet.has(c));
      const downAfter = after.some((c) => downSet.has(c));

      if ((upAfter || downBefore) && !(upBefore || downAfter)) {
        return { direction: 'UP', source: 'ROUTE_INFERRED' };
      }
      if ((upBefore || downAfter) && !(upAfter || downBefore)) {
        return { direction: 'DOWN', source: 'ROUTE_INFERRED' };
      }
    }
  }

  return { direction: 'UNKNOWN', source: 'UNKNOWN' };
}

function classifyCoach(raw: RawCoachInput): {
  label: string;
  coachClass: string;
  category: MappedCoach['category'];
  isEngine: boolean;
  isMemuUnit: boolean;
  lengthM: number;
} {
  const label = (raw.number || raw.type || '?').trim().toUpperCase();
  const type = (raw.type || '').trim().toUpperCase();
  const coachType = (raw.coachType || '').trim().toUpperCase();
  const coachClass = (raw.coachClass || type || '').trim().toUpperCase();

  const isEngine =
    label === 'ENG' ||
    label === 'LOCO' ||
    type === 'ENG' ||
    type === 'LOCO' ||
    /^(WAP|WAG|WDP|WDG|WDM)/.test(label);

  const isMemuUnit =
    /^(MEMU|EMU|DEMU|DMC|TC|MC|MOTOR)/.test(label) ||
    /^(MEMU|EMU|DEMU)/.test(type) ||
    /^(MEMU|EMU|DEMU)/.test(coachType);

  let category: MappedCoach['category'] = 'OTHER';
  if (isEngine) category = 'ENGINE';
  else if (/^(H|HA|1A)/.test(label) || coachClass.includes('1A')) category = 'AC_1';
  else if (/^(A|AE|2A)/.test(label) || coachClass.includes('2A')) category = 'AC_2';
  else if (/^(B|BE|M|3A|3E|CC|EC)/.test(label) || coachClass.includes('3A') || coachClass.includes('CC'))
    category = 'AC_3';
  else if (/^S\d/.test(label) || coachClass === 'SL') category = 'SLEEPER';
  else if (/^(GS|GEN|UR|D\d|2S)/.test(label) || isMemuUnit) category = 'GEN';
  else if (/^(SLR|EOG|VP|DL|SLRD)/.test(label)) category = 'SLR';

  let lengthM = 22.5;
  if (isEngine) lengthM = 20.0;
  else if (isMemuUnit) lengthM = 21.3;
  else if (coachType.startsWith('L') || Boolean(raw.variant)) lengthM = 24.0; // LHB standard

  return { label, coachClass: coachClass || category, category, isEngine, isMemuUnit, lengthM };
}

export function getPlatformConfig(platformNo: string, config: StationConfig): PlatformConfig {
  const clean = String(platformNo || '1').trim();
  const found = config.platforms.find((p) => p.platformNo === clean);
  return found || config.platforms[0] || createPlatformConfig(clean || '1', 'STANDARD_550');
}

export function mapCoachesToZones(
  rawCoaches: RawCoachInput[],
  direction: Direction,
  platform: PlatformConfig,
  trainType?: string
): {
  zones: ZoneGuidance[];
  mappedCoaches: MappedCoach[];
  exceedsPlatform: boolean;
} {
  const emptyZones: ZoneGuidance[] = platform.zones.map((z) => ({
    zoneLabel: z.label,
    startM: z.startM,
    endM: z.endM,
    color: z.color,
    coaches: [],
  }));

  if (!rawCoaches.length || direction === 'UNKNOWN') {
    return { zones: emptyZones, mappedCoaches: [], exceedsPlatform: false };
  }

  const sorted = [...rawCoaches].sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));
  const classified = sorted.map(classifyCoach);

  const hasExplicitEngine = classified.some((c) => c.isEngine);
  const typeIsMemu = /^(MEMU|EMU|DEMU)/i.test(trainType || '');
  const isMemuRake = (typeIsMemu || classified.some((c) => c.isMemuUnit)) && !hasExplicitEngine;

  // If conventional locomotive-hauled rake lacks an explicit ENG entry at front,
  // offset passenger coaches by standard 20m loco length so boarding zones stay accurate.
  let cursorDist = !hasExplicitEngine && !isMemuRake ? 20.0 : 0.0;
  const offset = direction === 'UP' ? platform.upOffsetM : platform.downOffsetM;

  const mappedCoaches: MappedCoach[] = [];
  let exceedsPlatform = false;

  for (const c of classified) {
    const distStart = cursorDist;
    const distEnd = cursorDist + c.lengthM;
    cursorDist = distEnd;

    let startM: number;
    let endM: number;

    if (direction === 'UP') {
      // Leading end stops at offset from 0m (BSP end); coaches extend toward CPH end
      startM = offset + distStart;
      endM = offset + distEnd;
    } else {
      // Leading end stops at (L - offset) near CPH end; coaches extend toward 0m (BSP end)
      endM = platform.lengthM - offset - distStart;
      startM = platform.lengthM - offset - distEnd;
    }

    const centerM = (startM + endM) / 2;
    const outOfBounds = startM < -2 || endM > platform.lengthM + 2;
    if (outOfBounds) exceedsPlatform = true;

    const matchedZone = platform.zones.find((z) => centerM >= z.startM && centerM <= z.endM);
    const zoneLabel = matchedZone
      ? matchedZone.label
      : centerM < 0
        ? platform.zones[0].label
        : centerM > platform.lengthM
          ? platform.zones[platform.zones.length - 1].label
          : null;

    mappedCoaches.push({
      label: c.label,
      coachClass: c.coachClass,
      category: c.category,
      lengthM: c.lengthM,
      startM: Number(startM.toFixed(1)),
      endM: Number(endM.toFixed(1)),
      centerM: Number(centerM.toFixed(1)),
      zoneLabel,
      exceedsPlatform: outOfBounds,
    });
  }

  // Sort mappedCoaches left-to-right physically (0m -> L m) so diagrams and zones read cleanly
  mappedCoaches.sort((a, b) => a.centerM - b.centerM);

  const zones: ZoneGuidance[] = platform.zones.map((z) => ({
    zoneLabel: z.label,
    startM: z.startM,
    endM: z.endM,
    color: z.color,
    coaches: mappedCoaches.filter((mc) => mc.zoneLabel === z.label && mc.category !== 'ENGINE'),
  }));

  return { zones, mappedCoaches, exceedsPlatform };
}
