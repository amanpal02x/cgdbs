import type { Request, Response } from 'express';
import {
  createPlatformConfig,
  generateDisplayToken,
  getDefaultStationConfig,
  normalizeStationConfig,
  PLATFORM_PRESETS,
} from '../config/presets.js';
import { findDivisionById, listDivisions } from '../db/division.repo.js';
import {
  discoverStationsForDivision,
  doesStationMatchDivision,
  fetchStationDetails,
  fetchStationTimetable,
  fetchTrainInfo,
  getApiHealth,
  getCachedStationDetails,
  getCachedStationTimetable,
  getCachedTrainRouteCodes,
  searchStations,
} from '../services/railkit.service.js';
import { computeInferredTrainDirections } from '../services/mapping.service.js';
import { buildDisplayBoardState, invalidateBoardStateCache } from '../services/scheduler.service.js';
import { broadcastBoardState, broadcastScreenReload } from '../services/sse.service.js';
import {
  buildDisplayUrlPath,
  canActorAccessStation,
  getStationsForActor,
  loadStationConfig,
  loadStationsStore,
  resolveDivisionAssignment,
  saveStationConfig,
  saveStationsStore,
} from '../services/station.service.js';
import type { StationConfig, StoppingTrainRecord } from '../types/index.js';

function normalizeRunningDays(raw: unknown): string | undefined {
  const s = String(raw || '').trim();
  if (!s) return undefined;
  if (/^[01]{7}$/.test(s)) {
    if (s === '1111111') return 'Daily';
    const dayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const active = dayNames.filter((_, idx) => s[idx] === '1');
    return active.length > 0 ? active.join(', ') : undefined;
  }
  if (/^daily$/i.test(s)) return 'Daily';
  return s
    .split(',')
    .map((d) => d.trim())
    .filter(Boolean)
    .join(', ');
}

export function mapTimetableTrains(rawData: any, existing: StoppingTrainRecord[] = []): StoppingTrainRecord[] {
  const rawList: any[] = Array.isArray(rawData?.trains) ? rawData.trains : [];
  const prevByNo = new Map(existing.map((t) => [t.trainNo, t]));
  const seen = new Set<string>();
  const out: StoppingTrainRecord[] = [];
  for (const t of rawList) {
    const trainNo = String(t.trainNo || '').trim();
    if (!trainNo || seen.has(trainNo)) continue;
    seen.add(trainNo);
    const prev = prevByNo.get(trainNo);
    const apiPlatformRaw = t.platformNumber ? String(t.platformNumber).replace(/[^\dA-Za-z]/g, '') : '';
    const apiPlatform = apiPlatformRaw || undefined;
    out.push({
      trainNo,
      trainName: String(t.trainName || trainNo),
      source: String(t.source || ''),
      sourceName: String(t.sourceName || ''),
      destination: String(t.destination || t.dest || ''),
      destinationName: String(t.destinationName || t.destName || ''),
      trainType: t.trainType ? String(t.trainType) : undefined,
      runningDays: normalizeRunningDays(t.runningDays) || prev?.runningDays,
      arrival: t.arrival ? String(t.arrival) : undefined,
      departure: t.departure ? String(t.departure) : undefined,
      defaultPlatform:
        prev?.defaultPlatform !== undefined
          ? prev.defaultPlatform
          : apiPlatform ?? (t.defaultPlatform !== undefined ? String(t.defaultPlatform) : undefined),
    });
  }
  return out;
}

function attachDisplayMeta(station: StationConfig, divisionLookup?: Map<string, { code: string; name: string }>) {
  const divInfo = station.divisionId && divisionLookup ? divisionLookup.get(station.divisionId) : null;
  return {
    ...station,
    division: divInfo?.name || station.division,
    displayPath: buildDisplayUrlPath(station),
  };
}

export async function handleSearchStations(req: Request, res: Response) {
  const actor = req.authUser!;
  const q = String(req.query.q || '').trim();
  const requestedDivId = typeof req.query.divisionId === 'string' ? req.query.divisionId.trim() : '';
  const targetDivId = actor.role === 'DIVISIONAL_ADMIN' ? actor.divisionId : requestedDivId || null;

  const div = targetDivId ? await findDivisionById(targetDivId) : null;
  const suggestions = await searchStations(q, div?.code, div?.name);
  res.json({
    suggestions,
    division: div ? { id: div.id, code: div.code, name: div.name } : null,
    apiHealth: getApiHealth(),
  });
}

export async function handleDiscoverDivisionStations(req: Request, res: Response) {
  const actor = req.authUser!;
  if (actor.role === 'STATION_ADMIN') {
    res.status(403).json({ error: 'Not permitted' });
    return;
  }

  const requestedDivId = typeof req.query.divisionId === 'string' ? req.query.divisionId.trim() : '';
  const targetDivId = actor.role === 'DIVISIONAL_ADMIN' ? actor.divisionId : requestedDivId;
  if (!targetDivId) {
    res.status(400).json({ error: 'Select a division first to fetch its stations from RailKit' });
    return;
  }

  const div = await findDivisionById(targetDivId);
  if (!div) {
    res.status(404).json({ error: 'Division not found' });
    return;
  }

  const discovered = await discoverStationsForDivision(div.code, div.name);
  const store = loadStationsStore();
  const configuredSet = new Set(store.stations.map((s) => s.stationCode));

  res.json({
    division: { id: div.id, code: div.code, name: div.name, zoneCode: div.zoneCode },
    stations: discovered.map((s) => ({
      ...s,
      alreadyAdded: configuredSet.has(s.code),
    })),
    apiHealth: getApiHealth(),
  });
}

export async function handleListStations(req: Request, res: Response) {
  const actor = req.authUser!;
  const store = loadStationsStore();
  let changed = false;

  const enrichedAll = store.stations.map((stn) => {
    const needsDays = stn.stoppingTrains.some((t) => !t.runningDays);
    if (!needsDays) return stn;
    const cachedTt = getCachedStationTimetable(stn.stationCode);
    if (!cachedTt?.trains) return stn;
    changed = true;
    return {
      ...stn,
      stoppingTrains: mapTimetableTrains(cachedTt, stn.stoppingTrains),
    };
  });

  if (changed) {
    saveStationsStore({ activeStationCode: store.activeStationCode, stations: enrichedAll });
  }

  const scoped = getStationsForActor(actor);
  const divs = await listDivisions();
  const divMap = new Map(divs.map((d) => [d.id, { code: d.code, name: d.name }]));

  const activeInScope = scoped.some((s) => s.stationCode === store.activeStationCode)
    ? store.activeStationCode
    : scoped[0]?.stationCode || '';

  res.json({
    activeStationCode: activeInScope,
    stations: scoped.map((s) => attachDisplayMeta(s, divMap)),
    presets: PLATFORM_PRESETS,
    apiHealth: getApiHealth(),
  });
}

function buildRouteMapForStation(
  station: StationConfig,
  knownStations: StationConfig[] = []
): Map<string, string[]> {
  const routeByTrain = new Map<string, string[]>();
  for (const st of station.stoppingTrains || []) {
    const cached = getCachedTrainRouteCodes(st.trainNo);
    if (cached.length > 0) routeByTrain.set(st.trainNo, cached);
  }
  for (const other of knownStations) {
    if (other.stationCode === station.stationCode) continue;
    for (const trainNo of Object.keys(other.trainDirections || {})) {
      if (routeByTrain.has(trainNo)) continue;
      const cached = getCachedTrainRouteCodes(trainNo);
      if (cached.length > 0) routeByTrain.set(trainNo, cached);
    }
  }
  return routeByTrain;
}

function selectDiverseTrainsForRouteFetch(
  station: StationConfig,
  routeByTrain: Map<string, string[]>,
  unresolvedTrainNos: string[],
  limit = 12
): string[] {
  const unresolvedSet = new Set(
    unresolvedTrainNos.filter((no) => /^\d{5}$/.test(no) && !routeByTrain.has(no))
  );
  if (unresolvedSet.size === 0) return [];

  const selected: string[] = [];
  const selectedSet = new Set<string>();
  const seenCorridors = new Set<string>();

  for (const st of station.stoppingTrains || []) {
    if (selected.length >= limit) break;
    if (!unresolvedSet.has(st.trainNo) || selectedSet.has(st.trainNo)) continue;
    const corridorKey = `${(st.source || '').trim().toUpperCase()}->${(st.destination || '').trim().toUpperCase()}`;
    if (corridorKey !== '->' && seenCorridors.has(corridorKey)) continue;
    if (corridorKey !== '->') seenCorridors.add(corridorKey);
    selected.push(st.trainNo);
    selectedSet.add(st.trainNo);
  }

  for (const no of unresolvedSet) {
    if (selected.length >= limit) break;
    if (selectedSet.has(no)) continue;
    selected.push(no);
    selectedSet.add(no);
  }

  return selected;
}

export async function enrichStationDirectionKnowledge(
  station: StationConfig,
  stnInfo?: any,
  fetchMissingRoutes = false,
  knownStations: StationConfig[] = []
): Promise<{ station: StationConfig; inferredDirections: Record<string, 'UP' | 'DOWN'> }> {
  const routeByTrain = buildRouteMapForStation(station, knownStations);
  let inferred = computeInferredTrainDirections(
    station,
    routeByTrain,
    stnInfo?.engineeringSection,
    knownStations
  );

  if (fetchMissingRoutes && inferred.unresolvedTrainNos.length > 0) {
    const toFetch = selectDiverseTrainsForRouteFetch(
      station,
      routeByTrain,
      inferred.unresolvedTrainNos,
      12
    );
    if (toFetch.length > 0) {
      await Promise.all(toFetch.map((no) => fetchTrainInfo(no).catch(() => null)));
      for (const no of toFetch) {
        const cached = getCachedTrainRouteCodes(no);
        if (cached.length > 0) routeByTrain.set(no, cached);
      }
      inferred = computeInferredTrainDirections(
        station,
        routeByTrain,
        stnInfo?.engineeringSection,
        knownStations
      );
    }
  }

  const upNeighborCodes = Array.from(
    new Set([...station.upNeighborCodes, ...inferred.upCodes])
  );
  const downNeighborCodes = Array.from(
    new Set([...station.downNeighborCodes, ...inferred.downCodes])
  );

  const resolveAnchorLabel = (code?: string, fallback?: string) => {
    if (!code) return fallback || '';
    const cached = getCachedStationDetails(code);
    return cached?.name ? `${String(cached.name)} (${code})` : code;
  };

  const upTowardsLabel =
    station.upTowardsLabel && station.upTowardsLabel !== 'UP Side'
      ? station.upTowardsLabel
      : upNeighborCodes[0]
        ? resolveAnchorLabel(upNeighborCodes[0], 'UP Side')
        : 'UP Side';

  const downTowardsLabel =
    station.downTowardsLabel && station.downTowardsLabel !== 'DOWN Side'
      ? station.downTowardsLabel
      : downNeighborCodes[0]
        ? resolveAnchorLabel(downNeighborCodes[0], 'DOWN Side')
        : 'DOWN Side';

  return {
    station: {
      ...station,
      upTowardsLabel,
      downTowardsLabel,
      upNeighborCodes,
      downNeighborCodes,
    },
    inferredDirections: inferred.directions,
  };
}

export async function handleGetStationDetail(req: Request, res: Response) {
  const actor = req.authUser!;
  const code = String(req.params.code).trim().toUpperCase();
  const store = loadStationsStore();
  const target = store.stations.find((s) => s.stationCode === code);

  if (!target) {
    res.status(404).json({ error: `Station ${code} not found` });
    return;
  }
  if (!canActorAccessStation(actor, target)) {
    res.status(403).json({ error: `Access denied for station ${code}` });
    return;
  }

  const divs = await listDivisions();
  const divMap = new Map(divs.map((d) => [d.id, { code: d.code, name: d.name }]));
  const stnInfo = getCachedStationDetails(target.stationCode) ?? (await fetchStationDetails(target.stationCode));
  let { station: enrichedStation, inferredDirections } = await enrichStationDirectionKnowledge(
    target,
    stnInfo,
    false,
    store.stations
  );

  if (
    target.stoppingTrains.length > 0 &&
    ((enrichedStation.upNeighborCodes.length === 0 && enrichedStation.downNeighborCodes.length === 0) ||
      Object.keys(inferredDirections).length === 0)
  ) {
    const refetched = await enrichStationDirectionKnowledge(target, stnInfo, true, store.stations);
    enrichedStation = refetched.station;
    inferredDirections = refetched.inferredDirections;
  }

  let effectiveTarget = target;
  const anchorsChanged =
    enrichedStation.upNeighborCodes.length !== target.upNeighborCodes.length ||
    enrichedStation.downNeighborCodes.length !== target.downNeighborCodes.length ||
    enrichedStation.upTowardsLabel !== target.upTowardsLabel ||
    enrichedStation.downTowardsLabel !== target.downTowardsLabel;
  if (anchorsChanged) {
    effectiveTarget = saveStationConfig(enrichedStation, { preserveActive: true });
  }

  const board = await buildDisplayBoardState(effectiveTarget);

  res.json({
    station: attachDisplayMeta(effectiveTarget, divMap),
    board,
    inferredDirections,
    apiHealth: getApiHealth(),
  });
}

export async function handleCreateStation(req: Request, res: Response) {
  const actor = req.authUser!;
  if (actor.role === 'STATION_ADMIN') {
    res.status(403).json({ error: 'Station Admin cannot add new stations' });
    return;
  }

  const body = req.body as Partial<StationConfig> & {
    query?: string;
    setActive?: boolean;
    autoFetch?: boolean;
  };
  let code = (body.stationCode || '').trim().toUpperCase();
  let resolvedName = body.stationName;

  if (!code && body.query) {
    const q = body.query.trim();
    const matches = await searchStations(q);
    if (matches.length > 0) {
      code = matches[0].code;
      resolvedName = resolvedName || matches[0].name;
    } else if (/^[A-Za-z0-9]{1,5}$/.test(q)) {
      code = q.toUpperCase();
    }
  }

  if (!code || !/^[A-Z0-9]{1,6}$/.test(code)) {
    res.status(400).json({ error: 'Select a valid station or enter a 1-6 character station code' });
    return;
  }

  let targetDivisionId: string | null = null;
  let targetDivisionName = body.division || '';
  let targetZoneCode = body.zoneCode || '';

  if (actor.role === 'DIVISIONAL_ADMIN') {
    if (!actor.divisionId) {
      res.status(403).json({ error: 'Your Divisional Admin account has no division assigned' });
      return;
    }
    if (body.divisionId && body.divisionId !== actor.divisionId) {
      res.status(403).json({ error: 'Cannot create a station outside your assigned division' });
      return;
    }
    const ownDiv = await findDivisionById(actor.divisionId);
    targetDivisionId = actor.divisionId;
    if (ownDiv) {
      targetDivisionName = ownDiv.name;
      targetZoneCode = ownDiv.zoneCode;
    }
  } else {
    const resolvedDiv = await resolveDivisionAssignment(body.divisionId, body.division);
    if (resolvedDiv) {
      targetDivisionId = resolvedDiv.id;
      targetDivisionName = resolvedDiv.name;
      targetZoneCode = body.zoneCode || resolvedDiv.zoneCode;
    }
  }

  let fetchedName: string | undefined = resolvedName;
  let fetchedTrains: StoppingTrainRecord[] = [];
  let stnInfo: any = null;
  if (body.autoFetch !== false) {
    const [stnDetailsRes, ttInfo] = await Promise.all([
      fetchStationDetails(code),
      fetchStationTimetable(code),
    ]);
    stnInfo = stnDetailsRes;
    if (stnInfo?.name) fetchedName = String(stnInfo.name);
    if (!targetDivisionName && (stnInfo?.divisionName || stnInfo?.division)) {
      targetDivisionName = String(stnInfo.divisionName || stnInfo.division);
    }
    if (!targetZoneCode && stnInfo?.railway) {
      targetZoneCode = String(stnInfo.railway).toUpperCase();
    }
    if (ttInfo?.trains) fetchedTrains = mapTimetableTrains(ttInfo);

    // Enforce RailKit division match when adding into a specific division
    if (stnInfo && (actor.role === 'DIVISIONAL_ADMIN' || targetDivisionId)) {
      const targetDivCode =
        (actor.role === 'DIVISIONAL_ADMIN' ? actor.divisionCode : undefined) ||
        (targetDivisionId ? (await findDivisionById(targetDivisionId))?.code : undefined);
      const matches = doesStationMatchDivision(
        {
          code,
          division: stnInfo.division,
          divisionName: stnInfo.divisionName,
        },
        targetDivCode || undefined,
        targetDivisionName
      );
      if (matches === false) {
        res.status(403).json({
          error: `RailKit reports ${code} (${stnInfo.name || code}) belongs to ${stnInfo.divisionName || stnInfo.division} division, not ${targetDivisionName}`,
        });
        return;
      }
    }
  }

  const store = loadStationsStore();
  const activeCfg = loadStationConfig();
  const existing = store.stations.find((s) => s.stationCode === code);

  if (existing && !canActorAccessStation(actor, existing)) {
    res.status(403).json({ error: `Station ${code} belongs to another division` });
    return;
  }

  const baseCreated = existing
    ? normalizeStationConfig({
        ...existing,
        ...body,
        stationCode: code,
        divisionId: targetDivisionId ?? existing.divisionId ?? null,
        division: targetDivisionName || existing.division,
        zoneCode: targetZoneCode || existing.zoneCode,
        displayToken: existing.displayToken || generateDisplayToken(),
        stationName: body.stationName || fetchedName || existing.stationName,
        stoppingTrains:
          fetchedTrains.length > 0
            ? mapTimetableTrains({ trains: fetchedTrains }, existing.stoppingTrains)
            : existing.stoppingTrains,
      })
    : getDefaultStationConfig(code, {
        ...body,
        divisionId: targetDivisionId,
        division: targetDivisionName,
        zoneCode: targetZoneCode,
        displayToken: generateDisplayToken(),
        stationName: body.stationName || fetchedName || code,
        stationNameHindi: body.stationNameHindi || body.stationName || fetchedName || code,
        stoppingTrains: fetchedTrains,
        demoMode: activeCfg?.demoMode || 'LIVE',
        windowMode: activeCfg?.windowMode || 'STRICT_60_15_10',
        rotationSeconds: activeCfg?.rotationSeconds ?? 12,
        languageIntervalSeconds: activeCfg?.languageIntervalSeconds ?? 8,
      });

  const { station: created } = await enrichStationDirectionKnowledge(
    baseCreated,
    stnInfo,
    body.autoFetch !== false,
    store.stations
  );

  const idx = store.stations.findIndex((s) => s.stationCode === code);
  if (idx >= 0) store.stations[idx] = created;
  else store.stations.push(created);

  if (body.setActive !== false) {
    store.activeStationCode = created.stationCode;
  }

  const saved = saveStationsStore(store);
  await broadcastBoardState();

  const scoped = getStationsForActor(actor);
  res.status(existing ? 200 : 201).json({
    activeStationCode: saved.activeStationCode,
    stations: scoped.map((s) => attachDisplayMeta(s)),
    station: attachDisplayMeta(created),
    displayPath: buildDisplayUrlPath(created),
    fetchedTrainsCount: fetchedTrains.length,
    apiHealth: getApiHealth(),
  });
}

export async function handleSyncStationTrains(req: Request, res: Response) {
  const actor = req.authUser!;
  const code = String(req.params.code).trim().toUpperCase();
  const store = loadStationsStore();
  const idx = store.stations.findIndex((s) => s.stationCode === code);
  if (idx === -1) {
    res.status(404).json({ error: `Station ${code} not found` });
    return;
  }
  const existing = store.stations[idx];
  if (!canActorAccessStation(actor, existing)) {
    res.status(403).json({ error: `Access denied for station ${code}` });
    return;
  }

  const [stnInfo, ttInfo] = await Promise.all([
    fetchStationDetails(code),
    fetchStationTimetable(code),
  ]);

  const mapped = ttInfo?.trains
    ? mapTimetableTrains(ttInfo, existing.stoppingTrains)
    : existing.stoppingTrains;

  const baseUpdated = normalizeStationConfig({
    ...existing,
    stationName: stnInfo?.name ? String(stnInfo.name) : existing.stationName,
    stoppingTrains: mapped,
  });

  const { station: updated } = await enrichStationDirectionKnowledge(
    baseUpdated,
    stnInfo,
    true,
    store.stations
  );

  store.stations[idx] = updated;
  saveStationsStore(store);
  await broadcastBoardState(code);

  res.json({
    ok: Boolean(ttInfo?.trains),
    station: attachDisplayMeta(updated),
    fetchedTrainsCount: ttInfo?.trains ? mapped.length : 0,
    apiHealth: getApiHealth(),
  });
}

export async function handleActivateStation(req: Request, res: Response) {
  const actor = req.authUser!;
  const code = String(req.params.code).trim().toUpperCase();
  const store = loadStationsStore();
  const found = store.stations.find((s) => s.stationCode === code);
  if (!found) {
    res.status(404).json({ error: `Station ${code} not found` });
    return;
  }
  if (!canActorAccessStation(actor, found)) {
    res.status(403).json({ error: `Access denied for station ${code}` });
    return;
  }

  store.activeStationCode = found.stationCode;
  saveStationsStore(store);
  await broadcastBoardState();
  res.json({ activeStationCode: store.activeStationCode, config: attachDisplayMeta(found) });
}

async function toggleStationBooleanFlag(
  req: Request,
  res: Response,
  field: 'displayEnabled' | 'coachGuidanceEnabled'
) {
  const actor = req.authUser!;
  const code = String(req.params.code).trim().toUpperCase();
  const { enabled } = req.body as { enabled?: boolean };

  const store = loadStationsStore();
  const target = store.stations.find((s) => s.stationCode === code);
  if (!target) {
    res.status(404).json({ error: `Station ${code} not found` });
    return;
  }
  if (!canActorAccessStation(actor, target)) {
    res.status(403).json({ error: `Access denied for station ${code}` });
    return;
  }

  const nextEnabled =
    typeof enabled === 'boolean' ? enabled : !(target[field] !== false);
  const saved = saveStationConfig(
    {
      ...target,
      [field]: nextEnabled,
    },
    { preserveActive: true }
  );
  await broadcastBoardState(saved.stationCode);
  res.json({
    station: attachDisplayMeta(saved),
    [field]: saved[field] !== false,
  });
}

export async function handleToggleDisplayPower(req: Request, res: Response) {
  await toggleStationBooleanFlag(req, res, 'displayEnabled');
}

export async function handleToggleCoachGuidance(req: Request, res: Response) {
  await toggleStationBooleanFlag(req, res, 'coachGuidanceEnabled');
}

export async function handleReloadStationScreens(req: Request, res: Response) {
  const actor = req.authUser!;
  if (actor.role !== 'SUPER_ADMIN') {
    res.status(403).json({ error: 'Only Super Admin can remotely reload display screens' });
    return;
  }

  const code = String(req.params.code).trim().toUpperCase();
  const store = loadStationsStore();
  const target = store.stations.find((s) => s.stationCode === code);
  if (!target) {
    res.status(404).json({ error: `Station ${code} not found` });
    return;
  }

  invalidateBoardStateCache(code);
  const { reloadToken, notifiedClients } = broadcastScreenReload(code);
  res.json({
    ok: true,
    stationCode: code,
    reloadToken,
    notifiedClients,
  });
}

export async function handleDeleteStation(req: Request, res: Response) {
  const actor = req.authUser!;
  if (actor.role === 'STATION_ADMIN') {
    res.status(403).json({ error: 'Station Admin cannot delete stations' });
    return;
  }

  const code = String(req.params.code).trim().toUpperCase();
  const store = loadStationsStore();
  const target = store.stations.find((s) => s.stationCode === code);
  if (!target) {
    res.status(404).json({ error: `Station ${code} not found` });
    return;
  }
  if (!canActorAccessStation(actor, target)) {
    res.status(403).json({ error: `Access denied for station ${code}` });
    return;
  }
  if (store.stations.length <= 1) {
    res.status(400).json({ error: 'At least one station must remain configured' });
    return;
  }

  const filtered = store.stations.filter((s) => s.stationCode !== code);
  const nextActive =
    store.activeStationCode === code ? filtered[0].stationCode : store.activeStationCode;
  const saved = saveStationsStore({ activeStationCode: nextActive, stations: filtered });
  await broadcastBoardState();

  const scoped = getStationsForActor(actor);
  res.json({
    activeStationCode: saved.activeStationCode,
    stations: scoped.map((s) => attachDisplayMeta(s)),
  });
}

export function handleGetConfig(req: Request, res: Response) {
  const actor = req.authUser!;
  const scoped = getStationsForActor(actor);
  const active = loadStationConfig();
  const chosen =
    (active ? scoped.find((s) => s.stationCode === active.stationCode) : undefined) ||
    scoped[0] ||
    active;

  if (!chosen) {
    res.status(404).json({ error: 'No stations configured yet' });
    return;
  }

  res.json({
    config: attachDisplayMeta(chosen),
    presets: PLATFORM_PRESETS,
    apiHealth: getApiHealth(),
  });
}

export async function handleUpdateConfig(req: Request, res: Response) {
  const actor = req.authUser!;
  const body = req.body as Partial<StationConfig>;
  const store = loadStationsStore();

  const targetCode = (body.stationCode || actor.stationCode || store.activeStationCode).trim().toUpperCase();
  const targetBase = store.stations.find((s) => s.stationCode === targetCode);
  if (!targetBase) {
    res.status(404).json({ error: `Station ${targetCode} not found` });
    return;
  }
  if (!canActorAccessStation(actor, targetBase)) {
    res.status(403).json({ error: `Access denied for station ${targetCode}` });
    return;
  }

  if (body.hiddenCoachTrains !== undefined && actor.role !== 'SUPER_ADMIN') {
    res.status(403).json({ error: 'Only Super Admin can change per-train coach display visibility' });
    return;
  }

  let nextDivisionId = targetBase.divisionId ?? null;
  let nextDivisionName = body.division ?? targetBase.division;
  let nextZoneCode = body.zoneCode ?? targetBase.zoneCode;

  if (actor.role === 'SUPER_ADMIN' && body.divisionId !== undefined) {
    const div = await resolveDivisionAssignment(body.divisionId, body.division);
    if (div) {
      nextDivisionId = div.id;
      nextDivisionName = div.name;
      nextZoneCode = div.zoneCode;
    } else if (body.divisionId === null) {
      nextDivisionId = null;
    }
  }

  const merged: StationConfig = normalizeStationConfig({
    ...targetBase,
    ...body,
    stationCode: targetBase.stationCode,
    divisionId: nextDivisionId,
    division: nextDivisionName,
    zoneCode: nextZoneCode,
    platforms:
      Array.isArray(body.platforms) && body.platforms.length > 0
        ? body.platforms
        : targetBase.platforms,
  });
  const saved = saveStationConfig(merged);
  await broadcastBoardState(saved.stationCode);
  res.json({ config: attachDisplayMeta(saved), apiHealth: getApiHealth() });
}

export async function handleAddPlatform(req: Request, res: Response) {
  const actor = req.authUser!;
  const { stationCode, platformNo, preset, lengthM, zoneCount } = req.body as {
    stationCode?: string;
    platformNo?: string;
    preset?: any;
    lengthM?: number;
    zoneCount?: number;
  };
  const pfNo = String(platformNo || '').trim();
  if (!pfNo) {
    res.status(400).json({ error: 'platformNo is required' });
    return;
  }

  const store = loadStationsStore();
  const code = (stationCode || actor.stationCode || store.activeStationCode).trim().toUpperCase();
  const target = store.stations.find((s) => s.stationCode === code);
  if (!target) {
    res.status(404).json({ error: `Station ${code} not found` });
    return;
  }
  if (!canActorAccessStation(actor, target)) {
    res.status(403).json({ error: `Access denied for station ${code}` });
    return;
  }

  if (target.platforms.some((p) => p.platformNo === pfNo)) {
    res.status(409).json({ error: `Platform ${pfNo} already exists` });
    return;
  }

  const useCustom = lengthM !== undefined || zoneCount !== undefined;
  const createdPf = useCustom
    ? createPlatformConfig(pfNo, 'CUSTOM', Number(lengthM) || 550, Number(zoneCount) || 6)
    : createPlatformConfig(pfNo, preset || 'STANDARD_550');

  const saved = saveStationConfig({
    ...target,
    platforms: [...target.platforms, createdPf],
  });
  await broadcastBoardState(saved.stationCode);
  res.json({ config: attachDisplayMeta(saved) });
}

export async function handleDeletePlatform(req: Request, res: Response) {
  const actor = req.authUser!;
  const pfNo = String(req.params.platformNo).trim();
  const stationCodeParam = typeof req.query.station === 'string' ? req.query.station : undefined;

  const store = loadStationsStore();
  const code = (stationCodeParam || actor.stationCode || store.activeStationCode).trim().toUpperCase();
  const target = store.stations.find((s) => s.stationCode === code);
  if (!target) {
    res.status(404).json({ error: `Station ${code} not found` });
    return;
  }
  if (!canActorAccessStation(actor, target)) {
    res.status(403).json({ error: `Access denied for station ${code}` });
    return;
  }
  if (target.platforms.length <= 1) {
    res.status(400).json({ error: 'At least one platform is required' });
    return;
  }

  const saved = saveStationConfig({
    ...target,
    platforms: target.platforms.filter((p) => p.platformNo !== pfNo),
  });
  await broadcastBoardState(saved.stationCode);
  res.json({ config: attachDisplayMeta(saved) });
}
