import { createPlatformConfig } from '../config/presets.js';
import type {
  Direction,
  MappedCoach,
  PlatformConfig,
  RawCoachInput,
  StationConfig,
  ZoneGuidance,
} from '../types/index.js';

export interface DirectionContext {
  upSet: Set<string>;
  downSet: Set<string>;
}

export function parseEngineeringSectionAnchors(engineeringSection?: string | null): {
  up: string[];
  down: string[];
} {
  if (!engineeringSection || typeof engineeringSection !== 'string') {
    return { up: [], down: [] };
  }
  const match = /^\s*([A-Z0-9]{1,5})\s*-\s*([A-Z0-9]{1,5})\s+(UP|DN|DOWN)\b/i.exec(
    engineeringSection.trim()
  );
  if (!match) return { up: [], down: [] };
  const left = match[1].toUpperCase();
  const right = match[2].toUpperCase();
  const suffix = match[3].toUpperCase();
  if (suffix === 'UP') {
    return { up: [left], down: [right] };
  }
  return { up: [right], down: [left] };
}

function getTrainSequenceForConfig(
  trainNo: string,
  config: StationConfig,
  routeByTrain?: Map<string, string[]>
): string[] {
  const cached = routeByTrain?.get(trainNo);
  if (cached && cached.length > 0) {
    return cached.map((c) => c.trim().toUpperCase()).filter(Boolean);
  }
  const st = config.stoppingTrains.find((t) => t.trainNo === trainNo);
  if (!st) return [];
  const src = (st.source || '').trim().toUpperCase();
  const dst = (st.destination || '').trim().toUpperCase();
  const stn = config.stationCode.trim().toUpperCase();
  const seq: string[] = [];
  if (src && src !== stn) seq.push(src);
  seq.push(stn);
  if (dst && dst !== stn) seq.push(dst);
  return seq;
}

export function buildDirectionContext(
  config: StationConfig,
  routeByTrain?: Map<string, string[]>,
  engineeringSection?: string | null
): DirectionContext {
  const stn = config.stationCode.trim().toUpperCase();
  const upSet = new Set(config.upNeighborCodes.map((c) => c.trim().toUpperCase()).filter((c) => c && c !== stn));
  const downSet = new Set(
    config.downNeighborCodes.map((c) => c.trim().toUpperCase()).filter((c) => c && c !== stn && !upSet.has(c))
  );

  // Seed anchors from RailKit station engineeringSection (e.g. "BSP-CPH UP", "CPH- GAD UP")
  const sectionAnchors = parseEngineeringSectionAnchors(engineeringSection);
  for (const code of sectionAnchors.up) {
    if (code !== stn && !downSet.has(code)) upSet.add(code);
  }
  for (const code of sectionAnchors.down) {
    if (code !== stn && !upSet.has(code)) downSet.add(code);
  }

  // Seed anchors from user-verified trainDirections
  for (const [trainNo, dir] of Object.entries(config.trainDirections || {})) {
    if (dir !== 'UP' && dir !== 'DOWN') continue;
    const seq = getTrainSequenceForConfig(trainNo, config, routeByTrain);
    const idx = seq.indexOf(stn);
    if (idx === -1) continue;
    const before = seq.slice(0, idx);
    const after = seq.slice(idx + 1);
    if (dir === 'UP') {
      for (const c of after) if (c !== stn && !downSet.has(c)) upSet.add(c);
      for (const c of before) if (c !== stn && !upSet.has(c)) downSet.add(c);
    } else {
      for (const c of before) if (c !== stn && !downSet.has(c)) upSet.add(c);
      for (const c of after) if (c !== stn && !upSet.has(c)) downSet.add(c);
    }
  }

  // Propagate UP/DOWN polarity transitively across all stoppingTrains + cached RailKit routes
  const sequences: string[][] = [];
  for (const st of config.stoppingTrains || []) {
    const seq = getTrainSequenceForConfig(st.trainNo, config, routeByTrain);
    if (seq.length >= 2) sequences.push(seq);
  }
  if (routeByTrain) {
    for (const seq of routeByTrain.values()) {
      if (seq.length >= 2) sequences.push(seq.map((c) => c.trim().toUpperCase()).filter(Boolean));
    }
  }

  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false;
    for (const seq of sequences) {
      const idx = seq.indexOf(stn);
      if (idx === -1) continue;
      const before = seq.slice(0, idx);
      const after = seq.slice(idx + 1);

      const upAfter = after.some((c) => upSet.has(c));
      const downBefore = before.some((c) => downSet.has(c));
      const upBefore = before.some((c) => upSet.has(c));
      const downAfter = after.some((c) => downSet.has(c));

      if ((upAfter || downBefore) && !(upBefore || downAfter)) {
        for (const c of after) {
          if (c !== stn && !upSet.has(c) && !downSet.has(c)) {
            upSet.add(c);
            changed = true;
          }
        }
        for (const c of before) {
          if (c !== stn && !downSet.has(c) && !upSet.has(c)) {
            downSet.add(c);
            changed = true;
          }
        }
      } else if ((upBefore || downAfter) && !(upAfter || downBefore)) {
        for (const c of before) {
          if (c !== stn && !upSet.has(c) && !downSet.has(c)) {
            upSet.add(c);
            changed = true;
          }
        }
        for (const c of after) {
          if (c !== stn && !downSet.has(c) && !upSet.has(c)) {
            downSet.add(c);
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }

  return { upSet, downSet };
}

export function resolveDirection(
  trainNo: string,
  stationCodesSequence: string[],
  config: StationConfig,
  context?: DirectionContext
): { direction: Direction; source: 'VERIFIED_CONFIG' | 'ROUTE_INFERRED' | 'UNKNOWN' } {
  const verified = config.trainDirections[trainNo];
  if (verified === 'UP' || verified === 'DOWN') {
    return { direction: verified, source: 'VERIFIED_CONFIG' };
  }

  if (stationCodesSequence.length > 0) {
    const upperSeq = stationCodesSequence.map((s) => s.trim().toUpperCase()).filter(Boolean);
    const idx = upperSeq.indexOf(config.stationCode.toUpperCase());
    if (idx !== -1) {
      const before = upperSeq.slice(0, idx);
      const after = upperSeq.slice(idx + 1);

      const upSet = context?.upSet ?? new Set(config.upNeighborCodes.map((c) => c.toUpperCase()));
      const downSet =
        context?.downSet ?? new Set(config.downNeighborCodes.map((c) => c.toUpperCase()));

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

export function computeInferredTrainDirections(
  config: StationConfig,
  routeByTrain?: Map<string, string[]>,
  engineeringSection?: string | null
): {
  upCodes: string[];
  downCodes: string[];
  directions: Record<string, 'UP' | 'DOWN'>;
  unresolvedTrainNos: string[];
} {
  const ctx = buildDirectionContext(config, routeByTrain, engineeringSection);
  const directions: Record<string, 'UP' | 'DOWN'> = {};
  const unresolvedTrainNos: string[] = [];

  for (const st of config.stoppingTrains || []) {
    const seq = getTrainSequenceForConfig(st.trainNo, config, routeByTrain);
    const res = resolveDirection(st.trainNo, seq, config, ctx);
    if (res.direction === 'UP' || res.direction === 'DOWN') {
      directions[st.trainNo] = res.direction;
    } else {
      unresolvedTrainNos.push(st.trainNo);
    }
  }

  return {
    upCodes: Array.from(ctx.upSet),
    downCodes: Array.from(ctx.downSet),
    directions,
    unresolvedTrainNos,
  };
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
  else if (coachType.startsWith('L') || Boolean(raw.variant)) lengthM = 24.0;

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
      startM = offset + distStart;
      endM = offset + distEnd;
    } else {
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
