import type { Request, Response } from 'express';
import { ENV } from '../config/env.js';
import {
  createPlatformConfig,
  generateDisplayToken,
  getDefaultStationConfig,
  normalizeStationConfig,
} from '../config/presets.js';
import {
  fetchStationDetails,
  fetchStationPlatformMeta,
  fetchStationTimetable,
  getApiHealth,
  getCachedStationSuggestions,
  searchStations,
} from '../services/railkit.service.js';
import { broadcastBoardState } from '../services/sse.service.js';
import {
  buildDisplayUrlPath,
  loadStationsStore,
  saveStationsStore,
} from '../services/station.service.js';
import {
  enrichStationDirectionKnowledge,
  mapTimetableTrains,
} from './stations.controller.js';

function ensureQuickLaunchEnabled(res: Response): boolean {
  if (!ENV.LOCAL_STATION_QUICK_LAUNCH) {
    res.status(403).json({
      error: 'Local station quick launch is disabled on this server',
    });
    return false;
  }
  return true;
}

export async function handleQuickLaunchStatus(_req: Request, res: Response) {
  if (!ENV.LOCAL_STATION_QUICK_LAUNCH) {
    res.json({ quickLaunchEnabled: false, stations: [] });
    return;
  }

  const store = loadStationsStore();
  res.json({
    quickLaunchEnabled: true,
    activeStationCode: store.activeStationCode,
    stations: store.stations.map((s) => ({
      stationCode: s.stationCode,
      stationName: s.stationName,
      division: s.division,
      zoneCode: s.zoneCode,
      displayPath: buildDisplayUrlPath(s),
    })),
    apiHealth: getApiHealth(),
  });
}

export async function handleQuickStationSearch(req: Request, res: Response) {
  if (!ensureQuickLaunchEnabled(res)) return;

  const q = String(req.query.q || '').trim();
  const store = loadStationsStore();
  const qLower = q.toLowerCase();
  const qUpper = q.toUpperCase();

  const localSaved = store.stations
    .filter(
      (s) =>
        !q ||
        s.stationCode.includes(qUpper) ||
        s.stationName.toLowerCase().includes(qLower)
    )
    .map((s) => ({
      code: s.stationCode,
      name: s.stationName,
      division: s.division,
      railway: s.zoneCode,
      configured: true,
      cached: true,
      displayPath: buildDisplayUrlPath(s),
    }));

  const cachedRemote =
    q.length >= 1 ? [] : getCachedStationSuggestions(16);
  const liveRemote = q.length >= 1 ? await searchStations(q) : [];

  const merged = new Map<
    string,
    {
      code: string;
      name: string;
      division?: string;
      divisionName?: string;
      railway?: string;
      configured?: boolean;
      cached?: boolean;
      displayPath?: string;
    }
  >();

  for (const item of localSaved) {
    merged.set(item.code, item);
  }
  for (const item of cachedRemote) {
    if (!merged.has(item.code)) {
      merged.set(item.code, { ...item, cached: true });
    }
  }
  for (const item of liveRemote) {
    if (!merged.has(item.code)) {
      merged.set(item.code, item);
    }
  }

  res.json({
    suggestions: Array.from(merged.values()).slice(0, 12),
    apiHealth: getApiHealth(),
  });
}

export async function handleQuickLaunchStation(req: Request, res: Response) {
  if (!ensureQuickLaunchEnabled(res)) return;

  const body = (req.body || {}) as {
    stationCode?: string;
    stationName?: string;
    query?: string;
  };

  let code = String(body.stationCode || '').trim().toUpperCase();
  let resolvedName = String(body.stationName || '').trim();
  const rawQuery = String(body.query || '').trim();

  if (!code && rawQuery) {
    const parenCode = /\(([A-Za-z0-9]{1,6})\)\s*$/.exec(rawQuery);
    if (parenCode) {
      code = parenCode[1].toUpperCase();
    } else {
      const matches = await searchStations(rawQuery);
      if (matches.length > 0) {
        code = matches[0].code;
        resolvedName = resolvedName || matches[0].name;
      } else if (/^[A-Za-z0-9]{1,6}$/.test(rawQuery)) {
        code = rawQuery.toUpperCase();
      }
    }
  }

  if (!code || !/^[A-Z0-9]{1,6}$/.test(code)) {
    res.status(400).json({
      error: 'Please select a suggested station or enter a valid station code/name',
    });
    return;
  }

  const store = loadStationsStore();
  const existingIdx = store.stations.findIndex((s) => s.stationCode === code);
  const existing = existingIdx >= 0 ? store.stations[existingIdx] : null;

  if (existing && existing.stoppingTrains.length > 0) {
    const ensured = normalizeStationConfig({
      ...existing,
      displayToken: existing.displayToken || generateDisplayToken(),
    });
    store.stations[existingIdx] = ensured;
    store.activeStationCode = ensured.stationCode;
    saveStationsStore(store, { invalidateStationCode: ensured.stationCode });
    void broadcastBoardState(ensured.stationCode);

    res.json({
      station: {
        stationCode: ensured.stationCode,
        stationName: ensured.stationName,
        division: ensured.division,
        zoneCode: ensured.zoneCode,
      },
      displayPath: buildDisplayUrlPath(ensured),
      reused: true,
      apiHealth: getApiHealth(),
    });
    return;
  }

  const [stnInfo, ttInfo, platformMeta] = await Promise.all([
    fetchStationDetails(code).catch(() => null),
    fetchStationTimetable(code).catch(() => null),
    fetchStationPlatformMeta(code).catch(() => ({
      platformCount: null,
      platformNumbers: [] as string[],
      rawPlatforms: null,
    })),
  ]);

  const fetchedName = stnInfo?.name ? String(stnInfo.name).trim() : resolvedName;
  const fetchedTrains = ttInfo?.trains ? mapTimetableTrains(ttInfo, existing?.stoppingTrains) : existing?.stoppingTrains || [];

  if (!existing && !stnInfo && fetchedTrains.length === 0 && !resolvedName) {
    res.status(404).json({
      error: `Could not verify station "${code}" from RailKit. Select a station from suggestions or verify your RAILKIT_API_KEY / internet connection.`,
      apiHealth: getApiHealth(),
    });
    return;
  }

  const platforms =
    existing?.platforms && existing.platforms.length > 0
      ? existing.platforms
      : platformMeta.platformNumbers.length > 0
        ? platformMeta.platformNumbers.map((pf) => createPlatformConfig(pf, 'STANDARD_550'))
        : undefined;

  const baseStation = existing
    ? normalizeStationConfig({
        ...existing,
        stationCode: code,
        stationName: fetchedName || existing.stationName,
        stationNameHindi: existing.stationNameHindi || fetchedName || existing.stationName,
        division: existing.division || String(stnInfo?.divisionName || stnInfo?.division || ''),
        zoneCode: existing.zoneCode || (stnInfo?.railway ? String(stnInfo.railway).toUpperCase() : ''),
        displayToken: existing.displayToken || generateDisplayToken(),
        stoppingTrains: fetchedTrains,
        platforms: platforms ?? existing.platforms,
      })
    : getDefaultStationConfig(code, {
        stationName: fetchedName || code,
        stationNameHindi: fetchedName || code,
        division: String(stnInfo?.divisionName || stnInfo?.division || ''),
        zoneCode: stnInfo?.railway ? String(stnInfo.railway).toUpperCase() : '',
        displayToken: generateDisplayToken(),
        stoppingTrains: fetchedTrains,
        platforms,
      });

  const { station: created } = await enrichStationDirectionKnowledge(
    baseStation,
    stnInfo,
    true,
    store.stations
  );

  if (existingIdx >= 0) {
    store.stations[existingIdx] = created;
  } else {
    store.stations.push(created);
  }
  store.activeStationCode = created.stationCode;
  saveStationsStore(store, { invalidateStationCode: created.stationCode });
  void broadcastBoardState(created.stationCode);

  res.status(existing ? 200 : 201).json({
    station: {
      stationCode: created.stationCode,
      stationName: created.stationName,
      division: created.division,
      zoneCode: created.zoneCode,
    },
    displayPath: buildDisplayUrlPath(created),
    fetchedTrainsCount: fetchedTrains.length,
    apiHealth: getApiHealth(),
  });
}
