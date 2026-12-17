import {
  DEFAULT_CUSTOM_RAKES,
  DEFAULT_LEFT_END_LABEL,
  DEFAULT_RIGHT_END_LABEL,
  DEFAULT_ZONE1_AT,
  sanitizeCoachGuidanceWindowMinutes,
} from '../config/presets.js';
import {
  buildDirectionContext,
  getPlatformConfig,
  mapCoachesToZones,
  resolveDirection,
} from './mapping.service.js';
import {
  fetchLiveAtStation,
  fetchLiveTrain,
  fetchLiveTrainV2,
  fetchRecentTrainHistoryCoaches,
  fetchStationDetails,
  fetchTrainInfo,
  getApiHealth,
  getCachedStationDetails,
  getCachedTrainRouteCodes,
  getLiveCacheSavedAt,
  toRailKitDateDDMMYYYY,
} from './railkit.service.js';
import { getSimulatedTrainsForStation } from './simulator.service.js';
import { getStationReloadToken } from './sse.service.js';
import { loadStationsStore } from './station.service.js';
import type {
  DisplayBoardState,
  RawCoachInput,
  ScheduleStage,
  StationConfig,
  TrainBoardItem,
} from '../types/index.js';

function getCurrentIstHHMM(): { totalMinutes: number; formatted: string } {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const hh = ist.getUTCHours();
  const mm = ist.getUTCMinutes();
  const ss = ist.getUTCSeconds();
  return {
    totalMinutes: hh * 60 + mm,
    formatted: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`,
  };
}

const UPCOMING_HORIZON_STEPS_MIN = [240, 360, 480] as const; // 4h -> 6h -> 8h fallback
const MAX_ENRICHED_TRAINS = 40;

function selectUpcomingTrainsWithFallback(enriched: TrainBoardItem[]): TrainBoardItem[] {
  for (const horizonMin of UPCOMING_HORIZON_STEPS_MIN) {
    const matched = enriched.filter((t) => {
      if (t.statusNote === 'Dev Test Override') return true;
      if (t.liveStatus === 'DEPARTED') return t.etaMinutes !== null && t.etaMinutes >= -3;
      if (t.liveStatus === 'ARRIVED') return true;
      if (t.etaMinutes === null) return true;
      return t.etaMinutes >= -10 && t.etaMinutes <= horizonMin;
    });
    if (matched.length > 0) {
      return matched;
    }
  }
  return [];
}

function extractHHMM(raw?: string): string | null {
  if (!raw) return null;
  const m = /(\d{1,2}:\d{2})/.exec(raw);
  return m ? m[1].padStart(5, '0') : null;
}

function normalizePlatformToken(raw: unknown): string {
  const cleaned = String(raw || '').replace(/[^\dA-Za-z]/g, '').trim();
  if (!cleaned || cleaned === '0') return '';
  return cleaned;
}

function hasTrainCoachGuidance(train: TrainBoardItem): boolean {
  return (
    train.coachSource !== 'UNAVAILABLE' &&
    train.direction !== 'UNKNOWN' &&
    (train.mappedCoaches.length > 0 || train.zones.some((z) => z.coaches.length > 0))
  );
}

function orderPriorityTrainsForGuidance(trains: TrainBoardItem[]): TrainBoardItem[] {
  const withGuidance: TrainBoardItem[] = [];
  const withoutGuidance: TrainBoardItem[] = [];
  for (const t of trains) {
    if (hasTrainCoachGuidance(t)) withGuidance.push(t);
    else withoutGuidance.push(t);
  }
  return [...withGuidance, ...withoutGuidance];
}

function rakeLabelsToRawCoaches(labels: string[]): RawCoachInput[] {
  return labels
    .map((label) => String(label || '').trim().toUpperCase())
    .filter((label) => label.length > 0 && label !== 'X')
    .map((label, cIdx) => {
      const normalized = label === 'L' ? 'ENG' : label;
      return {
        type: normalized,
        number: normalized,
        position: String(cIdx),
      };
    });
}

function pickTrainArrivalTimes(t: any): {
  expectedArrival: string;
  scheduledArrival: string;
} {
  const scheduledArrival =
    extractHHMM(t.arrival?.scheduled) || extractHHMM(t.departure?.scheduled) || '--:--';
  const expectedArrival =
    extractHHMM(t.arrival?.actual) ||
    extractHHMM(t.departure?.actual) ||
    scheduledArrival;
  return { expectedArrival, scheduledArrival };
}

function parseHHMMToMinutes(timeStr?: string): number | null {
  if (!timeStr) return null;
  const m = /(\d{1,2}):(\d{2})/.exec(timeStr);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

function parseDelayMinutes(
  raw: unknown,
  scheduledStr?: string,
  actualStr?: string,
  delayedFlag?: boolean
): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.round(raw));
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s || /^(on\s*time|right\s*time|rt)$/i.test(s)) {
      return 0;
    }
    const hmColon = /(\d{1,2}):(\d{2})/.exec(s);
    if (hmColon) {
      return Number(hmColon[1]) * 60 + Number(hmColon[2]);
    }
    const hmWords = /(\d+)\s*h(?:r|rs|our|ours)?\s*(?:(\d+)\s*m)?/i.exec(s);
    if (hmWords) {
      return Number(hmWords[1]) * 60 + Number(hmWords[2] || 0);
    }
    const num = /(\d+)/.exec(s);
    if (num) return Number(num[1]);
  }
  if (delayedFlag && scheduledStr && actualStr) {
    const sch = parseHHMMToMinutes(scheduledStr);
    const act = parseHHMMToMinutes(actualStr);
    if (sch !== null && act !== null) {
      let diff = act - sch;
      if (diff < 0) diff += 1440;
      if (diff > 0 && diff < 720) return diff;
    }
  }
  return 0;
}

function computeEtaMinutes(expectedTimeStr?: string, nowMinutesOverride?: number): number | null {
  const targetMin = parseHHMMToMinutes(expectedTimeStr);
  if (targetMin === null) return null;
  const nowMin = nowMinutesOverride ?? getCurrentIstHHMM().totalMinutes;
  let diff = targetMin - nowMin;
  if (diff < -720) diff += 1440;
  if (diff > 720) diff -= 1440;
  return diff;
}

function classifyStage(
  etaMinutes: number | null,
  cancelled: boolean,
  liveStatus?: TrainBoardItem['liveStatus']
): ScheduleStage {
  if (cancelled) {
    if (etaMinutes !== null && (etaMinutes > 60 || etaMinutes < -10)) return 'MONITORED';
    return etaMinutes === null ? 'MONITORED' : 'CANCELLED';
  }
  if (liveStatus === 'DEPARTED') return 'DEPARTED';
  if (liveStatus === 'ARRIVED') return 'PRIORITY';
  if (etaMinutes === null) return 'MONITORED';
  if (etaMinutes <= 10 && etaMinutes >= -10) return 'PRIORITY';
  if (etaMinutes <= 15 && etaMinutes > 10) return 'APPROACHING';
  if (etaMinutes <= 60 && etaMinutes > 15) return 'UPCOMING';
  return 'MONITORED';
}

function extractCoachesAtStation(liveTrainData: any, stationCode: string): RawCoachInput[] {
  if (!liveTrainData) return [];

  if (Array.isArray(liveTrainData.coachPositionTimeline) && liveTrainData.coachPositionTimeline.length > 0) {
    const timelineStations = Array.isArray(liveTrainData.timeline) ? liveTrainData.timeline : [];
    const targetIdx = timelineStations.findIndex(
      (s: any) => String(s.stationCode || '').toUpperCase() === stationCode.toUpperCase()
    );
    let chosen = liveTrainData.coachPositionTimeline[0]?.coachPosition;
    for (const entry of liveTrainData.coachPositionTimeline) {
      const entryIdx = timelineStations.findIndex(
        (s: any) => String(s.stationCode || '').toUpperCase() === String(entry.fromStationCode || '').toUpperCase()
      );
      if (targetIdx === -1 || entryIdx === -1 || entryIdx <= targetIdx) {
        if (Array.isArray(entry.coachPosition) && entry.coachPosition.length > 0) {
          chosen = entry.coachPosition;
        }
      }
    }
    if (Array.isArray(chosen) && chosen.length > 0) return chosen;
  }

  if (Array.isArray(liveTrainData.coachPosition)) {
    return liveTrainData.coachPosition;
  }
  return [];
}

const lastNearestEtaByStation = new Map<string, number | null>();
const BOARD_STATE_TTL_MS = 10_000;
const boardStateCache = new Map<string, { state: DisplayBoardState; expiresAt: number }>();
const boardStateInflight = new Map<string, Promise<DisplayBoardState>>();
const lastKnownGoodBoard = new Map<string, DisplayBoardState>();

export function invalidateBoardStateCache(stationCode?: string) {
  if (stationCode) {
    boardStateCache.delete(stationCode.trim().toUpperCase());
  } else {
    boardStateCache.clear();
  }
}

export async function buildDisplayBoardState(config: StationConfig): Promise<DisplayBoardState> {
  const key = config.stationCode.trim().toUpperCase();
  const now = Date.now();
  const cached = boardStateCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.state;
  }

  const pending = boardStateInflight.get(key);
  if (pending) {
    return pending;
  }

  const promise = computeDisplayBoardState(config)
    .then((state) => {
      boardStateCache.set(key, { state, expiresAt: Date.now() + BOARD_STATE_TTL_MS });
      return state;
    })
    .finally(() => {
      boardStateInflight.delete(key);
    });

  boardStateInflight.set(key, promise);
  return promise;
}

async function computeDisplayBoardState(config: StationConfig): Promise<DisplayBoardState> {
  const ist = getCurrentIstHHMM();
  const coachGuidanceEnabled = config.coachGuidanceEnabled !== false;
  const coachGuidanceWindowMinutes = sanitizeCoachGuidanceWindowMinutes(
    config.coachGuidanceWindowMinutes
  );
  const stationLeftEndLabel = (config.leftEndLabel || DEFAULT_LEFT_END_LABEL).trim();
  const stationRightEndLabel = (config.rightEndLabel || DEFAULT_RIGHT_END_LABEL).trim();
  const zone1At: 'DOWN' | 'UP' =
    config.zone1At === 'UP' || config.zone1At === 'DOWN' ? config.zone1At : DEFAULT_ZONE1_AT;
  const hiddenCoachTrains = Array.from(
    new Set((config.hiddenCoachTrains || []).map((t) => String(t).trim()).filter(Boolean))
  );
  const hiddenCoachSet = new Set(hiddenCoachTrains);
  const reloadToken = getStationReloadToken(config.stationCode);
  const testClockMinutes = parseHHMMToMinutes(config.devTestClockHHMM || undefined);
  const effectiveNowMin = testClockMinutes ?? ist.totalMinutes;
  const effectiveClockStr =
    testClockMinutes !== null && config.devTestClockHHMM
      ? `${config.devTestClockHHMM}:00 (TEST)`
      : ist.formatted;

  if (config.displayEnabled === false) {
    return {
      generatedAt: new Date().toISOString(),
      dataUpdatedAt:
        config.demoMode === 'SIMULATED'
          ? new Date().toISOString()
          : getLiveCacheSavedAt(config.stationCode, 8) || getApiHealth().lastSuccessAt || null,
      istTime: effectiveClockStr,
      station: {
        code: config.stationCode,
        name: config.stationName,
        nameHindi: config.stationNameHindi,
        zoneCode: config.zoneCode,
        division: config.division,
        upTowardsLabel: config.upTowardsLabel,
        downTowardsLabel: config.downTowardsLabel,
        leftEndLabel: stationLeftEndLabel,
        rightEndLabel: stationRightEndLabel,
        zone1At,
      },
      mode: config.demoMode,
      displayEnabled: false,
      coachGuidanceEnabled,
      coachGuidanceWindowMinutes,
      hiddenCoachTrains,
      reloadToken,
      windowMode: config.windowMode,
      rotationSeconds: config.rotationSeconds,
      languageIntervalSeconds: config.languageIntervalSeconds || 8,
      announcementText: config.announcementText,
      apiHealth: getApiHealth(),
      upcomingTrains: [],
      priorityTrains: [],
      isPreviewFallback: false,
    };
  }

  if (config.demoMode === 'SIMULATED') {
    const simTrains = getSimulatedTrainsForStation(config);
    const items: TrainBoardItem[] = simTrains.map((t) => {
      const stage = classifyStage(t.etaOffsetMinutes, t.cancelled);
      const { direction, source: dirSource } = resolveDirection(t.trainNo, t.routeCodes, config);
      const simConfigured = config.stoppingTrains.find((st) => st.trainNo === t.trainNo);
      const simManualPf = normalizePlatformToken(simConfigured?.defaultPlatform);
      const simPlatform = t.cancelled ? '-' : simManualPf || normalizePlatformToken(t.platform) || '-';
      const pf = getPlatformConfig(simPlatform, config);
      const { zones, mappedCoaches, exceedsPlatform } = mapCoachesToZones(
        t.coachPosition,
        direction,
        pf,
        t.trainType,
        zone1At
      );
      return {
        trainNo: t.trainNo,
        trainName: t.trainName,
        trainNameHindi: t.trainNameHindi,
        source: t.source,
        sourceName: t.sourceName,
        dest: t.dest,
        destName: t.destName,
        trainType: t.trainType,
        scheduledArrival: t.scheduledArrival,
        expectedArrival: t.expectedArrival,
        delayMinutes: t.delayMinutes,
        etaMinutes: t.etaOffsetMinutes,
        platform: simPlatform,
        cancelled: t.cancelled,
        stage,
        direction,
        directionSource: dirSource,
        engineSideLabel:
          direction === 'UP'
            ? config.upTowardsLabel
            : direction === 'DOWN'
              ? config.downTowardsLabel
              : 'Unverified',
        coachSource: mappedCoaches.length > 0 ? 'LIVE_API' : 'UNAVAILABLE',
        statusNote: t.statusNote,
        lastUpdate: `${ist.formatted} IST (Simulated)`,
        zones,
        mappedCoaches,
        exceedsPlatform,
        platformLengthM: pf.lengthM,
        upOffsetM: pf.upOffsetM,
        downOffsetM: pf.downOffsetM,
      };
    });

    const filteredUpcoming =
      config.windowMode === 'STRICT_60_15_10'
        ? items.filter((i) => i.stage !== 'MONITORED')
        : items;

    const strictPriority = filteredUpcoming.filter(
      (i) => i.stage === 'PRIORITY' && !i.cancelled && !hiddenCoachSet.has(i.trainNo.trim())
    );
    const previewCandidate = filteredUpcoming.find(
      (i) => !i.cancelled && !hiddenCoachSet.has(i.trainNo.trim())
    );
    const isPreviewFallback =
      coachGuidanceEnabled && strictPriority.length === 0 && Boolean(previewCandidate);
    const priorityTrains = !coachGuidanceEnabled
      ? []
      : strictPriority.length > 0
        ? orderPriorityTrainsForGuidance(strictPriority)
        : config.windowMode === 'PREVIEW_ALL' && previewCandidate
          ? [previewCandidate]
          : [];

    const health = getApiHealth();
    return {
      generatedAt: new Date().toISOString(),
      dataUpdatedAt: new Date().toISOString(),
      istTime: ist.formatted,
      station: {
        code: config.stationCode,
        name: config.stationName,
        nameHindi: config.stationNameHindi,
        zoneCode: config.zoneCode,
        division: config.division,
        upTowardsLabel: config.upTowardsLabel,
        downTowardsLabel: config.downTowardsLabel,
        leftEndLabel: stationLeftEndLabel,
        rightEndLabel: stationRightEndLabel,
        zone1At,
      },
      mode: 'SIMULATED',
      displayEnabled: true,
      coachGuidanceEnabled,
      coachGuidanceWindowMinutes,
      hiddenCoachTrains,
      reloadToken,
      windowMode: config.windowMode,
      rotationSeconds: config.rotationSeconds,
      languageIntervalSeconds: config.languageIntervalSeconds || 8,
      announcementText: config.announcementText,
      apiHealth: {
        ...health,
        status: 'SIMULATED',
      },
      upcomingTrains: filteredUpcoming,
      priorityTrains,
      isPreviewFallback,
    };
  }

  const prevNearest = lastNearestEtaByStation.get(config.stationCode) ?? null;
  let liveTtlMs = 10 * 60 * 1000;
  if (prevNearest !== null && prevNearest <= 20) {
    liveTtlMs = 2 * 60 * 1000;
  } else if (prevNearest !== null && prevNearest <= 60) {
    liveTtlMs = 5 * 60 * 1000;
  }

  const liveStation = await fetchLiveAtStation(config.stationCode, 8, liveTtlMs);
  const rawTrains: any[] = Array.isArray(liveStation?.trains) ? liveStation.trains : [];

  const preSorted = [...rawTrains].sort((a, b) => {
    const ea = computeEtaMinutes(
      pickTrainArrivalTimes(a).expectedArrival,
      effectiveNowMin
    );
    const eb = computeEtaMinutes(
      pickTrainArrivalTimes(b).expectedArrival,
      effectiveNowMin
    );
    if (ea === null && eb === null) return 0;
    if (ea === null) return 1;
    if (eb === null) return -1;
    return ea - eb;
  });

  const nearestEta =
    preSorted.length > 0
      ? computeEtaMinutes(
          pickTrainArrivalTimes(preSorted[0]).expectedArrival,
          effectiveNowMin
        )
      : null;
  lastNearestEtaByStation.set(config.stationCode, nearestEta);

  const routeByTrain = new Map<string, string[]>();
  for (const st of config.stoppingTrains || []) {
    const cached = getCachedTrainRouteCodes(st.trainNo);
    if (cached.length > 0) routeByTrain.set(st.trainNo, cached);
  }

  const maxHorizonMin = UPCOMING_HORIZON_STEPS_MIN[UPCOMING_HORIZON_STEPS_MIN.length - 1];
  const windowCandidates = preSorted
    .filter((t) => {
      const eta = computeEtaMinutes(
        pickTrainArrivalTimes(t).expectedArrival,
        effectiveNowMin
      );
      if (eta === null) return true;
      return eta >= -15 && eta <= maxHorizonMin + 10;
    })
    .slice(0, MAX_ENRICHED_TRAINS);

  let activeCounter = 0;
  const activeRankByIdx = windowCandidates.map((candidate) => {
    if (Boolean(candidate.cancelled)) return -1;
    const rank = activeCounter;
    activeCounter += 1;
    return rank;
  });

  const enrichedRaw = await Promise.all(
    windowCandidates.map(async (t, idx) => {
      const trainNo = String(t.trainNo || '').trim();
      const times = pickTrainArrivalTimes(t);
      let expectedArrival = times.expectedArrival;
      const scheduledArrival = times.scheduledArrival;
      const cancelled = Boolean(t.cancelled);
      let delayMinutes = parseDelayMinutes(
        t.arrival?.delay ?? t.departure?.delay,
        scheduledArrival,
        expectedArrival,
        Boolean(t.arrival?.delayed ?? t.departure?.delayed)
      );
      let etaMinutes = computeEtaMinutes(
        cancelled ? scheduledArrival : expectedArrival,
        effectiveNowMin
      );
      const configuredStop = config.stoppingTrains.find((st) => st.trainNo === trainNo);
      const manualPlatformNo = normalizePlatformToken(configuredStop?.defaultPlatform);
      let platformNo = cancelled
        ? '-'
        : manualPlatformNo || normalizePlatformToken(t.platform) || '';

      let liveTrain: any = null;
      let liveTrainV2: any = null;
      let routeCodes: string[] = getCachedTrainRouteCodes(trainNo);
      let trainNameHindi: string | undefined;
      let liveStatus: TrainBoardItem['liveStatus'] = 'UPCOMING';
      let v1TargetStop: any = null;
      let v2TargetStop: any = null;

      const activeRank = activeRankByIdx[idx];
      const shouldFetchDetails =
        !cancelled &&
        /^\d{5}$/.test(trainNo) &&
        ((config.windowMode === 'PREVIEW_ALL' && activeRank === 0) ||
          (activeRank >= 0 && activeRank < 8 && (etaMinutes === null || etaMinutes <= 240)));

      const shouldFetchV2Live =
        !cancelled &&
        /^\d{5}$/.test(trainNo) &&
        ((config.windowMode === 'PREVIEW_ALL' && activeRank === 0) ||
          (activeRank >= 0 && activeRank < 8 && (etaMinutes === null || etaMinutes <= 240)));

      if (shouldFetchDetails || shouldFetchV2Live) {
        const journeyDate = toRailKitDateDDMMYYYY(t.runDate);
        const [v1Res, v2Res] = await Promise.all([
          shouldFetchDetails ? fetchLiveTrain(trainNo, journeyDate) : Promise.resolve(null),
          shouldFetchV2Live ? fetchLiveTrainV2(trainNo, journeyDate) : Promise.resolve(null),
        ]);
        liveTrain = v1Res;
        liveTrainV2 = v2Res;

        if (liveTrain) {
          trainNameHindi = liveTrain.trainNameHindi;
          if (Array.isArray(liveTrain.timeline)) {
            routeCodes = liveTrain.timeline
              .map((pt: any) => String(pt.stationCode || '').toUpperCase())
              .filter(Boolean);
            v1TargetStop = liveTrain.timeline.find(
              (pt: any) =>
                String(pt.stationCode || '').toUpperCase() === config.stationCode.toUpperCase()
            );
            const v1StopStatus = String(v1TargetStop?.status || '').toLowerCase();
            if (v1StopStatus === 'current') liveStatus = 'ARRIVED';
            else if (v1StopStatus === 'passed') liveStatus = 'DEPARTED';
            if (delayMinutes === 0 && v1TargetStop?.arrival?.delay) {
              delayMinutes = parseDelayMinutes(
                v1TargetStop.arrival.delay,
                scheduledArrival,
                expectedArrival,
                true
              );
            }
          }
        }

        if (liveTrainV2 && Array.isArray(liveTrainV2.route)) {
          if (routeCodes.length === 0) {
            routeCodes = liveTrainV2.route
              .map((pt: any) => String(pt.stnCode || pt.stationCode || '').toUpperCase())
              .filter(Boolean);
          }
          const v2Idx = liveTrainV2.route.findIndex(
            (pt: any) =>
              String(pt.stnCode || pt.stationCode || '').toUpperCase() ===
              config.stationCode.toUpperCase()
          );
          v2TargetStop = v2Idx >= 0 ? liveTrainV2.route[v2Idx] : null;
          if (v2TargetStop) {
            const v2Status = String(v2TargetStop.status || '').toLowerCase();
            const v2TripEnded = String(liveTrainV2.status || '').toLowerCase() === 'end';
            const hasLaterProgressed = liveTrainV2.route
              .slice(v2Idx + 1)
              .some((pt: any) =>
                ['at-station', 'departed', 'passed', 'arrived'].includes(
                  String(pt.status || '').toLowerCase()
                )
              );

            if (v2Status === 'at-station') {
              liveStatus = 'ARRIVED';
            } else if (
              v2Status === 'departed' ||
              v2Status === 'passed' ||
              (v2Status === 'arrived' && (v2TripEnded || hasLaterProgressed))
            ) {
              liveStatus = 'DEPARTED';
            } else if (v2Status === 'arrived') {
              const depMin = computeEtaMinutes(
                extractHHMM(v2TargetStop.departure?.actual) ?? undefined,
                effectiveNowMin
              );
              liveStatus = depMin !== null && depMin < -1 ? 'DEPARTED' : 'ARRIVED';
            } else if (v2Status === 'upcoming') {
              liveStatus = 'UPCOMING';
            }

            const v2Actual = extractHHMM(
              v2TargetStop.arrival?.actual || v2TargetStop.departure?.actual
            );
            if (v2Actual) {
              expectedArrival = v2Actual;
            }
            if (liveStatus === 'ARRIVED') {
              const computed = computeEtaMinutes(expectedArrival, effectiveNowMin);
              etaMinutes =
                computed !== null && computed <= 0 && computed >= -10 ? computed : 0;
            } else if (liveStatus === 'DEPARTED') {
              const depActual =
                extractHHMM(v2TargetStop.departure?.actual || v1TargetStop?.departure?.actual) ||
                expectedArrival;
              const depEta = computeEtaMinutes(depActual, effectiveNowMin);
              etaMinutes = depEta !== null && depEta >= -3 && depEta <= 1 ? Math.min(0, depEta) : -15;
            } else if (v2Actual) {
              etaMinutes = computeEtaMinutes(expectedArrival, effectiveNowMin);
            }

            if (
              typeof v2TargetStop.arrival?.delay === 'number' &&
              Number.isFinite(v2TargetStop.arrival.delay)
            ) {
              delayMinutes = Math.max(0, Math.round(v2TargetStop.arrival.delay));
            } else if (
              typeof v2TargetStop.departure?.delay === 'number' &&
              Number.isFinite(v2TargetStop.departure.delay)
            ) {
              delayMinutes = Math.max(0, Math.round(v2TargetStop.departure.delay));
            }
            if (!cancelled && !manualPlatformNo) {
              const v2Pf = normalizePlatformToken(v2TargetStop.platform);
              if (v2Pf) {
                platformNo = v2Pf;
              }
            }
          }
        } else if (liveStatus === 'ARRIVED') {
          etaMinutes = etaMinutes !== null && etaMinutes <= 0 && etaMinutes >= -10 ? etaMinutes : 0;
        } else if (liveStatus === 'DEPARTED') {
          const depActual = extractHHMM(v1TargetStop?.departure?.actual) || expectedArrival;
          const depEta = computeEtaMinutes(depActual, effectiveNowMin);
          etaMinutes = depEta !== null && depEta >= -3 && depEta <= 1 ? Math.min(0, depEta) : -15;
        }

        if (routeCodes.length === 0 && !config.trainDirections[trainNo]) {
          const info = await fetchTrainInfo(trainNo);
          if (Array.isArray(info?.route)) {
            routeCodes = info.route
              .map((pt: any) => String(pt.stnCode || '').toUpperCase())
              .filter(Boolean);
          }
        }
      }

      if (routeCodes.length === 0) {
        const src = String(t.source || configuredStop?.source || '').trim().toUpperCase();
        const dst = String(t.dest || configuredStop?.destination || '').trim().toUpperCase();
        const stn = config.stationCode.trim().toUpperCase();
        routeCodes = [src, stn, dst].filter(Boolean);
      }
      if (routeCodes.length >= 2) {
        routeByTrain.set(trainNo, routeCodes);
      }

      const stage = classifyStage(etaMinutes, cancelled, liveStatus);
      const pf = getPlatformConfig(platformNo, config);

      let rawCoaches = !cancelled ? extractCoachesAtStation(liveTrain, config.stationCode) : [];
      let coachSource: TrainBoardItem['coachSource'] =
        rawCoaches.length > 0 ? 'LIVE_API' : 'UNAVAILABLE';

      if (!cancelled && rawCoaches.length === 0 && config.customRakes[trainNo]?.length) {
        rawCoaches = rakeLabelsToRawCoaches(config.customRakes[trainNo]);
        if (rawCoaches.length > 0) coachSource = 'CONFIGURED_RAKE';
      }

      if (!cancelled && rawCoaches.length === 0 && shouldFetchDetails) {
        const hist = await fetchRecentTrainHistoryCoaches(trainNo);
        if (Array.isArray(hist?.coachPosition) && hist.coachPosition.length > 0) {
          rawCoaches = hist.coachPosition;
          coachSource = 'HISTORY_API';
        }
      }

      if (!cancelled && rawCoaches.length === 0 && DEFAULT_CUSTOM_RAKES[trainNo]?.length) {
        rawCoaches = rakeLabelsToRawCoaches(DEFAULT_CUSTOM_RAKES[trainNo]);
        if (rawCoaches.length > 0) coachSource = 'CONFIGURED_RAKE';
      }

      return {
        t,
        trainNo,
        expectedArrival,
        scheduledArrival,
        cancelled,
        delayMinutes,
        etaMinutes,
        platformNo,
        liveTrain,
        liveTrainV2,
        routeCodes,
        trainNameHindi,
        liveStatus,
        stage,
        pf,
        rawCoaches,
        coachSource,
      };
    })
  );

  const cachedStnDetails = getCachedStationDetails(config.stationCode);
  const allStations = loadStationsStore().stations;
  for (const other of allStations) {
    if (other.stationCode === config.stationCode) continue;
    for (const tNo of Object.keys(other.trainDirections || {})) {
      if (routeByTrain.has(tNo)) continue;
      const cached = getCachedTrainRouteCodes(tNo);
      if (cached.length >= 2) routeByTrain.set(tNo, cached);
    }
  }
  const directionContext = buildDirectionContext(
    config,
    routeByTrain,
    cachedStnDetails?.engineeringSection,
    allStations
  );

  const enriched: TrainBoardItem[] = enrichedRaw.map((row) => {
    const {
      t,
      trainNo,
      expectedArrival,
      scheduledArrival,
      cancelled,
      delayMinutes,
      etaMinutes,
      platformNo,
      liveTrain,
      liveTrainV2,
      routeCodes,
      trainNameHindi,
      liveStatus,
      stage,
      pf,
      rawCoaches,
      coachSource,
    } = row;
    const { direction, source: dirSource } = resolveDirection(
      trainNo,
      routeCodes,
      config,
      directionContext
    );
    const { zones, mappedCoaches, exceedsPlatform } = mapCoachesToZones(
      rawCoaches,
      direction,
      pf,
      t.trainType,
      zone1At
    );

    return {
      trainNo,
      trainName: String(t.trainName || liveTrain?.trainName || 'TRAIN'),
      trainNameHindi,
      source: String(t.source || ''),
      sourceName: String(t.sourceName || ''),
      dest: String(t.dest || ''),
      destName: String(t.destName || ''),
      trainType: t.trainType,
      scheduledArrival,
      expectedArrival,
      delayMinutes,
      etaMinutes,
      platform: cancelled ? '-' : platformNo || '-',
      cancelled,
      liveStatus,
      stage,
      direction,
      directionSource: dirSource,
        engineSideLabel:
          direction === 'UP'
            ? config.upTowardsLabel
            : direction === 'DOWN'
              ? config.downTowardsLabel
              : 'Unverified',
        coachSource,
        statusNote: liveTrainV2?.statusText || liveTrain?.statusNote,
        lastUpdate: liveTrainV2?.lastUpdatedAt || liveTrain?.lastUpdate,
        zones,
        mappedCoaches,
        exceedsPlatform,
        platformLengthM: pf.lengthM,
      upOffsetM: pf.upOffsetM,
      downOffsetM: pf.downOffsetM,
    };
  });

  if (config.devTestTrain && config.devTestTrain.trainNo) {
    const ov = config.devTestTrain;
    const ovLiveStatus: TrainBoardItem['liveStatus'] = ov.statusOverride || 'UPCOMING';
    const rawOvEta = computeEtaMinutes(ov.expectedArrival, effectiveNowMin);
    const ovEta =
      ovLiveStatus === 'ARRIVED' ? 0 : ovLiveStatus === 'DEPARTED' ? -1 : rawOvEta;
    const ovStage = classifyStage(ovEta, false, ovLiveStatus);
    const pf = getPlatformConfig(ov.platform, config);
    const existingIdx = enriched.findIndex((item) => item.trainNo === ov.trainNo);
    const existingItem = existingIdx >= 0 ? enriched[existingIdx] : null;
    const stoppingMatch = config.stoppingTrains.find((st) => st.trainNo === ov.trainNo);

    let resolvedSource = existingItem?.source || stoppingMatch?.source || '';
    let resolvedSourceName = existingItem?.sourceName || stoppingMatch?.sourceName || '';
    let resolvedDest = (ov.dest || existingItem?.dest || stoppingMatch?.destination || '')
      .trim()
      .toUpperCase();
    let resolvedDestName =
      ov.destName?.trim() ||
      (ov.dest ? '' : existingItem?.destName || stoppingMatch?.destinationName || '');
    let ovRouteCodes = getCachedTrainRouteCodes(ov.trainNo);

    const needTrainInfo =
      (!resolvedDest || !resolvedDestName || ovRouteCodes.length === 0) && /^\d{5}$/.test(ov.trainNo);
    const needAutoHistoryCoaches =
      !(ov.coaches && ov.coaches.length > 0) &&
      !(existingItem && existingItem.mappedCoaches.length > 0) &&
      /^\d{5}$/.test(ov.trainNo);

    const [info, prefetchedHist] = await Promise.all([
      needTrainInfo ? fetchTrainInfo(ov.trainNo).catch(() => null) : Promise.resolve(null),
      needAutoHistoryCoaches
        ? fetchRecentTrainHistoryCoaches(ov.trainNo).catch(() => null)
        : Promise.resolve(null),
    ]);

    if (info) {
      if (!resolvedSource && info.source) resolvedSource = String(info.source).toUpperCase();
      if (!resolvedSourceName && info.sourceName) resolvedSourceName = String(info.sourceName);
      if (!resolvedDest && (info.destination || info.dest)) {
        resolvedDest = String(info.destination || info.dest).toUpperCase();
      }
      if (!resolvedDestName && (info.destinationName || info.destName)) {
        resolvedDestName = String(info.destinationName || info.destName);
      }
      if (ovRouteCodes.length === 0 && Array.isArray(info.route)) {
        ovRouteCodes = info.route
          .map((pt: any) => String(pt.stnCode || pt.stationCode || '').trim().toUpperCase())
          .filter(Boolean);
      }
    }

    if (resolvedDest && !resolvedDestName) {
      const destDetails =
        getCachedStationDetails(resolvedDest) || (await fetchStationDetails(resolvedDest).catch(() => null));
      if (destDetails?.name) {
        resolvedDestName = String(destDetails.name);
      }
    }

    let resolvedDirection: TrainBoardItem['direction'];
    let resolvedDirSource: TrainBoardItem['directionSource'];
    if (ov.direction === 'UP' || ov.direction === 'DOWN') {
      resolvedDirection = ov.direction;
      resolvedDirSource = 'VERIFIED_CONFIG';
    } else {
      const destSeq = [resolvedSource, config.stationCode, resolvedDest]
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const primarySeq = ov.dest ? destSeq : ovRouteCodes.length >= 2 ? ovRouteCodes : destSeq;
      const autoRes = resolveDirection(
        ov.trainNo,
        primarySeq,
        ov.dest ? { ...config, trainDirections: {} } : config,
        directionContext
      );
      if (autoRes.direction === 'UNKNOWN' && ovRouteCodes.length >= 2) {
        const fallbackRes = resolveDirection(ov.trainNo, ovRouteCodes, config, directionContext);
        resolvedDirection = fallbackRes.direction;
        resolvedDirSource = fallbackRes.source;
      } else {
        resolvedDirection = autoRes.direction;
        resolvedDirSource = autoRes.source;
      }
    }

    let rawOverrideCoaches: RawCoachInput[] = [];
    let ovCoachSource: TrainBoardItem['coachSource'] = 'UNAVAILABLE';

    if (ov.coaches && ov.coaches.length > 0) {
      rawOverrideCoaches = rakeLabelsToRawCoaches(ov.coaches);
      ovCoachSource = rawOverrideCoaches.length > 0 ? 'CONFIGURED_RAKE' : 'UNAVAILABLE';
    } else if (existingItem && existingItem.mappedCoaches.length > 0) {
      rawOverrideCoaches = existingItem.mappedCoaches.map((c, i) => ({
        type: c.coachClass,
        number: c.label,
        position: String(i),
      }));
      ovCoachSource = existingItem.coachSource;
    } else if (config.customRakes[ov.trainNo]?.length) {
      rawOverrideCoaches = rakeLabelsToRawCoaches(config.customRakes[ov.trainNo]);
      if (rawOverrideCoaches.length > 0) ovCoachSource = 'CONFIGURED_RAKE';
    } else if (needAutoHistoryCoaches && prefetchedHist) {
      if (Array.isArray(prefetchedHist?.coachPosition) && prefetchedHist.coachPosition.length > 0) {
        rawOverrideCoaches = prefetchedHist.coachPosition;
        ovCoachSource = 'HISTORY_API';
      }
    }
    if (rawOverrideCoaches.length === 0 && DEFAULT_CUSTOM_RAKES[ov.trainNo]?.length) {
      rawOverrideCoaches = rakeLabelsToRawCoaches(DEFAULT_CUSTOM_RAKES[ov.trainNo]);
      if (rawOverrideCoaches.length > 0) ovCoachSource = 'CONFIGURED_RAKE';
    }

    const { zones, mappedCoaches, exceedsPlatform } = mapCoachesToZones(
      rawOverrideCoaches,
      resolvedDirection,
      pf,
      existingItem?.trainType,
      zone1At
    );

    const testItem: TrainBoardItem = {
      trainNo: ov.trainNo,
      trainName:
        ov.trainName ||
        existingItem?.trainName ||
        stoppingMatch?.trainName ||
        `TEST TRAIN ${ov.trainNo}`,
      trainNameHindi: existingItem?.trainNameHindi,
      source: resolvedSource,
      sourceName: resolvedSourceName,
      dest: resolvedDest,
      destName: resolvedDestName,
      trainType: existingItem?.trainType || stoppingMatch?.trainType,
      scheduledArrival: existingItem?.scheduledArrival || ov.expectedArrival,
      expectedArrival: ov.expectedArrival,
      delayMinutes: ov.delayMinutes ?? existingItem?.delayMinutes ?? 0,
      etaMinutes: ovEta,
      platform: ov.platform || pf.platformNo,
      cancelled: false,
      liveStatus: ovLiveStatus,
      stage: ovStage,
      direction: resolvedDirection,
      directionSource: resolvedDirSource,
      engineSideLabel:
        resolvedDirection === 'UP'
          ? config.upTowardsLabel
          : resolvedDirection === 'DOWN'
            ? config.downTowardsLabel
            : 'Unverified',
      coachSource: ovCoachSource,
      statusNote: 'Dev Test Override',
      lastUpdate: effectiveClockStr,
      zones,
      mappedCoaches,
      exceedsPlatform,
      platformLengthM: pf.lengthM,
      upOffsetM: pf.upOffsetM,
      downOffsetM: pf.downOffsetM,
    };

    if (existingIdx >= 0) {
      enriched[existingIdx] = testItem;
    } else {
      enriched.unshift(testItem);
    }
  }

  enriched.sort((a, b) => {
    if (a.etaMinutes === null && b.etaMinutes === null) return 0;
    if (a.etaMinutes === null) return 1;
    if (b.etaMinutes === null) return -1;
    return a.etaMinutes - b.etaMinutes;
  });

  const upcomingTrains = selectUpcomingTrainsWithFallback(enriched);

  const strictPriority = upcomingTrains.filter(
    (t) => t.stage === 'PRIORITY' && !t.cancelled && !hiddenCoachSet.has(t.trainNo.trim())
  );
  const nonDepartedUpcoming = upcomingTrains.find(
    (t) => !t.cancelled && t.liveStatus !== 'DEPARTED' && !hiddenCoachSet.has(t.trainNo.trim())
  );
  const isPreviewFallback =
    coachGuidanceEnabled &&
    strictPriority.length === 0 &&
    config.windowMode === 'PREVIEW_ALL' &&
    Boolean(nonDepartedUpcoming);

  const priorityTrains = !coachGuidanceEnabled
    ? []
    : strictPriority.length > 0
      ? orderPriorityTrainsForGuidance(strictPriority)
      : isPreviewFallback && nonDepartedUpcoming
        ? [nonDepartedUpcoming]
        : [];

  const stationKey = config.stationCode.trim().toUpperCase();
  const dataUpdatedAt =
    getLiveCacheSavedAt(config.stationCode, 8) || getApiHealth().lastSuccessAt || null;

  if (!liveStation && upcomingTrains.length === 0) {
    const prevGood = lastKnownGoodBoard.get(stationKey);
    if (prevGood && prevGood.upcomingTrains.length > 0) {
      return {
        ...prevGood,
        generatedAt: new Date().toISOString(),
        istTime: effectiveClockStr,
        coachGuidanceEnabled,
        coachGuidanceWindowMinutes,
        hiddenCoachTrains,
        reloadToken,
        windowMode: config.windowMode,
        rotationSeconds: config.rotationSeconds,
        languageIntervalSeconds: config.languageIntervalSeconds || 8,
        announcementText: config.announcementText,
        apiHealth: getApiHealth(),
      };
    }
  }

  const nextState: DisplayBoardState = {
    generatedAt: new Date().toISOString(),
    dataUpdatedAt,
    istTime: effectiveClockStr,
    station: {
      code: config.stationCode,
      name: config.stationName,
      nameHindi: config.stationNameHindi,
      zoneCode: config.zoneCode,
      division: config.division,
      upTowardsLabel: config.upTowardsLabel,
      downTowardsLabel: config.downTowardsLabel,
      leftEndLabel: stationLeftEndLabel,
      rightEndLabel: stationRightEndLabel,
      zone1At,
    },
    mode: 'LIVE',
    displayEnabled: true,
    coachGuidanceEnabled,
    coachGuidanceWindowMinutes,
    hiddenCoachTrains,
    reloadToken,
    windowMode: config.windowMode,
    rotationSeconds: config.rotationSeconds,
    languageIntervalSeconds: config.languageIntervalSeconds || 8,
    announcementText: config.announcementText,
    apiHealth: getApiHealth(),
    upcomingTrains,
    priorityTrains,
    isPreviewFallback,
  };

  if (liveStation || upcomingTrains.length > 0) {
    lastKnownGoodBoard.set(stationKey, nextState);
  }

  return nextState;
}
