import type { Request, Response } from 'express';
import { listDivisions } from '../db/division.repo.js';
import { listUsers } from '../db/user.repo.js';
import {
  clearCache,
  fetchStationDetails,
  fetchStationPlatformMeta,
  fetchStationTimetable,
  getApiHealth,
  setApiKey,
  testApiKey,
} from '../services/railkit.service.js';
import { buildDisplayBoardState, invalidateBoardStateCache } from '../services/scheduler.service.js';
import {
  broadcastBoardState,
  registerSseClient,
  unregisterSseClient,
} from '../services/sse.service.js';
import {
  buildDisplayUrlPath,
  getStationsForActor,
  loadStationConfig,
  loadStationsStore,
} from '../services/station.service.js';

function resolvePublicStation(rawCode?: string) {
  const code = (rawCode || '').trim().toUpperCase();
  if (!code) return loadStationConfig();
  const store = loadStationsStore();
  return store.stations.find((s) => s.stationCode === code) || null;
}

export async function handleGetBoard(req: Request, res: Response) {
  const requested = typeof req.query.station === 'string' ? req.query.station : undefined;
  const cfg = resolvePublicStation(requested);
  if (!cfg) {
    res.status(404).json({ error: `Station ${(requested || '').toUpperCase()} is not configured` });
    return;
  }
  const tokenParam = typeof req.query.k === 'string' ? req.query.k.trim() : '';
  if (tokenParam && cfg.displayToken && tokenParam !== cfg.displayToken) {
    res.status(403).json({ error: 'Invalid station display key' });
    return;
  }

  const state = await buildDisplayBoardState(cfg);
  res.json(state);
}

export async function handleBoardStream(req: Request, res: Response) {
  const requested =
    typeof req.query.station === 'string' ? req.query.station.trim().toUpperCase() : '';
  const cfg = resolvePublicStation(requested || undefined);
  if (!cfg) {
    res.status(404).json({ error: `Station ${requested} is not configured` });
    return;
  }
  const tokenParam = typeof req.query.k === 'string' ? req.query.k.trim() : '';
  if (tokenParam && cfg.displayToken && tokenParam !== cfg.displayToken) {
    res.status(403).json({ error: 'Invalid station display key' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  registerSseClient(res, requested || null);
  const skipInitial = req.query.skipInitial === '1';
  if (!skipInitial) {
    const initial = await buildDisplayBoardState(cfg);
    res.write(`data: ${JSON.stringify(initial)}\n\n`);
  }

  req.on('close', () => {
    unregisterSseClient(res);
  });
}

export async function handleSetRailkitKey(req: Request, res: Response) {
  const { apiKey } = req.body as { apiKey?: string };
  if (!apiKey || !apiKey.trim()) {
    res.status(400).json({ ok: false, error: 'apiKey is required' });
    return;
  }
  const active = loadStationConfig();
  const test = await testApiKey(apiKey, active?.stationCode || 'NDLS');
  if (test.ok) {
    setApiKey(apiKey, true);
    await broadcastBoardState();
    res.json({ ok: true, station: test.station, apiHealth: getApiHealth() });
  } else {
    res.status(401).json({ ok: false, error: test.error, apiHealth: getApiHealth() });
  }
}

export async function handleRefreshRailkit(req: Request, res: Response) {
  const actor = req.authUser!;
  const scoped = getStationsForActor(actor);
  const target = scoped[0] || loadStationConfig();
  clearCache(true);
  invalidateBoardStateCache();
  if (!target) {
    res.status(404).json({ error: 'No station configured yet' });
    return;
  }
  const state = await buildDisplayBoardState(target);
  await broadcastBoardState();
  res.json(state);
}

export async function handleStationLookup(req: Request, res: Response) {
  const code = String(req.params.code).trim().toUpperCase();
  const [data, platformMeta] = await Promise.all([
    fetchStationDetails(code),
    fetchStationPlatformMeta(code),
  ]);
  res.json({
    ok: Boolean(data),
    data,
    platformCount: platformMeta.platformCount,
    platformNumbers: platformMeta.platformNumbers,
    rawPlatforms: platformMeta.rawPlatforms,
    apiHealth: getApiHealth(),
  });
}

export async function handleStationTimetable(req: Request, res: Response) {
  const actor = req.authUser!;
  const scoped = getStationsForActor(actor);
  const code =
    (typeof req.query.station === 'string' ? req.query.station.trim().toUpperCase() : '') ||
    scoped[0]?.stationCode ||
    loadStationConfig()?.stationCode ||
    '';
  if (!code) {
    res.status(400).json({ ok: false, error: 'No station selected' });
    return;
  }
  const data = await fetchStationTimetable(code);
  res.json({ ok: Boolean(data), data, apiHealth: getApiHealth() });
}

export async function handleDashboardSummary(req: Request, res: Response) {
  const actor = req.authUser!;
  const [divisions, scopedStations] = await Promise.all([
    listDivisions(),
    Promise.resolve(getStationsForActor(actor)),
  ]);

  const scopedDivisions =
    actor.role === 'SUPER_ADMIN'
      ? divisions
      : divisions.filter((d) => d.id === actor.divisionId);

  const usersCount =
    actor.role === 'SUPER_ADMIN'
      ? (await listUsers({ excludeRoles: ['SUPER_ADMIN'] })).length
      : actor.role === 'DIVISIONAL_ADMIN' && actor.divisionId
        ? (await listUsers({ divisionId: actor.divisionId, role: 'STATION_ADMIN' })).length
        : 0;

  const sampleStations = scopedStations.slice(0, 3);
  const boards = await Promise.all(sampleStations.map((s) => buildDisplayBoardState(s)));

  const upcomingArrivals = boards.flatMap((b) =>
    b.upcomingTrains
      .filter((t) => t.etaMinutes !== null && t.etaMinutes >= -15 && t.etaMinutes <= 120)
      .slice(0, 4)
      .map((t) => ({
        stationCode: b.station.code,
        stationName: b.station.name,
        trainNo: t.trainNo,
        trainName: t.trainName,
        expectedArrival: t.expectedArrival,
        delayMinutes: t.delayMinutes,
        platform: t.platform,
        stage: t.stage,
        liveStatus: t.liveStatus || 'UPCOMING',
      }))
  );

  res.json({
    counts: {
      divisions: scopedDivisions.length,
      stations: scopedStations.length,
      platforms: scopedStations.reduce((acc, s) => acc + s.platforms.length, 0),
      users: usersCount,
      upcomingArrivals: upcomingArrivals.length,
    },
    stations: scopedStations.map((s) => ({
      stationCode: s.stationCode,
      stationName: s.stationName,
      zoneCode: s.zoneCode,
      division: s.division,
      platformCount: s.platforms.length,
      stoppingTrainCount: s.stoppingTrains.length,
      displayEnabled: s.displayEnabled !== false,
      coachGuidanceWindowMinutes: s.coachGuidanceWindowMinutes ?? 30,
      displayPath: buildDisplayUrlPath(s),
    })),
    upcomingArrivals,
    apiHealth: getApiHealth(),
  });
}
