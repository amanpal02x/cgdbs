import './env.js';
import cors from 'cors';
import express from 'express';
import {
  PLATFORM_PRESETS,
  createPlatformConfig,
  getDefaultStationConfig,
  hydrateStationsStoreFromDb,
  loadStationConfig,
  loadStationsStore,
  normalizeStationConfig,
  saveStationConfig,
  saveStationsStore,
} from './config.js';
import { initDatabase, isDatabaseReady } from './db.js';
import {
  clearCache,
  fetchStationDetails,
  fetchStationTimetable,
  getApiHealth,
  getCachedStationTimetable,
  hydrateRailkitCacheFromDb,
  searchStations,
  setApiKey,
  testApiKey,
} from './railkit.js';
import { buildDisplayBoardState } from './scheduler.js';
import type { StationConfig, StoppingTrainRecord } from './types.js';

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

function mapTimetableTrains(rawData: any, existing: StoppingTrainRecord[] = []): StoppingTrainRecord[] {
  const rawList: any[] = Array.isArray(rawData?.trains) ? rawData.trains : [];
  const prevByNo = new Map(existing.map((t) => [t.trainNo, t]));
  const seen = new Set<string>();
  const out: StoppingTrainRecord[] = [];
  for (const t of rawList) {
    const trainNo = String(t.trainNo || '').trim();
    if (!trainNo || seen.has(trainNo)) continue;
    seen.add(trainNo);
    const prev = prevByNo.get(trainNo);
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
      defaultPlatform: prev?.defaultPlatform,
    });
  }
  return out;
}

const app = express();
const PORT = Number(process.env.PORT || 4000);

const corsOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
  : true;

app.use(cors({ origin: corsOrigins }));
app.use(express.json());

let currentConfig = loadStationConfig();
// Map each SSE response to an optional pinned stationCode (null = follow active station)
const sseClients = new Map<express.Response, string | null>();

function resolveStationForRequest(rawCode?: string): StationConfig | null {
  const code = (rawCode || '').trim().toUpperCase();
  if (!code) return currentConfig;
  const store = loadStationsStore();
  return store.stations.find((s) => s.stationCode === code) || null;
}

async function broadcastBoardState(onlyCode?: string) {
  if (sseClients.size === 0) return;
  try {
    const byCode = new Map<string, express.Response[]>();
    for (const [res, pinnedCode] of sseClients.entries()) {
      const target = pinnedCode || currentConfig.stationCode;
      if (onlyCode && target !== onlyCode.toUpperCase()) continue;
      const list = byCode.get(target) || [];
      list.push(res);
      byCode.set(target, list);
    }

    for (const [code, clients] of byCode.entries()) {
      const cfg = resolveStationForRequest(code);
      if (!cfg) continue;
      const state = await buildDisplayBoardState(cfg);
      const payload = `data: ${JSON.stringify(state)}\n\n`;
      for (const res of clients) {
        res.write(payload);
      }
    }
  } catch (err) {
    console.error('Failed to broadcast board state:', err);
  }
}

setInterval(() => {
  void broadcastBoardState();
}, 120_000);

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    database: isDatabaseReady() ? 'POSTGRES' : 'LOCAL_FILE',
    apiHealth: getApiHealth(),
    stationCode: currentConfig.stationCode,
  });
});

app.get('/api/board', async (req, res) => {
  const requested = typeof req.query.station === 'string' ? req.query.station : undefined;
  const cfg = resolveStationForRequest(requested);
  if (!cfg) {
    res.status(404).json({ error: `Station ${(requested || '').toUpperCase()} is not configured` });
    return;
  }
  const state = await buildDisplayBoardState(cfg);
  res.json(state);
});

app.get('/api/board/stream', async (req, res) => {
  const requested = typeof req.query.station === 'string' ? req.query.station.trim().toUpperCase() : '';
  const cfg = resolveStationForRequest(requested || undefined);
  if (!cfg) {
    res.status(404).json({ error: `Station ${requested} is not configured` });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  sseClients.set(res, requested || null);
  const initial = await buildDisplayBoardState(cfg);
  res.write(`data: ${JSON.stringify(initial)}\n\n`);

  req.on('close', () => {
    sseClients.delete(res);
  });
});

app.get('/api/stations/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const suggestions = await searchStations(q);
  res.json({ suggestions, apiHealth: getApiHealth() });
});

app.get('/api/stations', (_req, res) => {
  const store = loadStationsStore();
  let changed = false;
  const enrichedStations = store.stations.map((stn) => {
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
    saveStationsStore({ activeStationCode: store.activeStationCode, stations: enrichedStations });
  }
  res.json({
    activeStationCode: store.activeStationCode,
    stations: enrichedStations,
    presets: PLATFORM_PRESETS,
    apiHealth: getApiHealth(),
  });
});

app.post('/api/stations', async (req, res) => {
  const body = req.body as Partial<StationConfig> & {
    query?: string;
    setActive?: boolean;
    autoFetch?: boolean;
  };
  let code = (body.stationCode || '').trim().toUpperCase();
  let resolvedName = body.stationName;

  // Allow adding by full station name when user did not select a dropdown suggestion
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

  // Automatically look up station name & all stopping trains from RailKit
  let fetchedName: string | undefined = resolvedName;
  let fetchedTrains: StoppingTrainRecord[] = [];
  if (body.autoFetch !== false) {
    const [stnInfo, ttInfo] = await Promise.all([
      fetchStationDetails(code),
      fetchStationTimetable(code),
    ]);
    if (stnInfo?.name) fetchedName = String(stnInfo.name);
    if (ttInfo?.trains) fetchedTrains = mapTimetableTrains(ttInfo);
  }

  const store = loadStationsStore();
  const existing = store.stations.find((s) => s.stationCode === code);
  const created = existing
    ? normalizeStationConfig({
        ...existing,
        ...body,
        stationCode: code,
        stationName: body.stationName || fetchedName || existing.stationName,
        stoppingTrains:
          fetchedTrains.length > 0
            ? mapTimetableTrains({ trains: fetchedTrains }, existing.stoppingTrains)
            : existing.stoppingTrains,
      })
    : getDefaultStationConfig(code, {
        ...body,
        stationName: body.stationName || fetchedName || code,
        stationNameHindi: body.stationNameHindi || body.stationName || fetchedName || code,
        stoppingTrains: fetchedTrains,
        demoMode: currentConfig.demoMode,
        windowMode: currentConfig.windowMode,
        rotationSeconds: currentConfig.rotationSeconds,
        languageIntervalSeconds: currentConfig.languageIntervalSeconds,
      });

  const idx = store.stations.findIndex((s) => s.stationCode === code);
  if (idx >= 0) store.stations[idx] = created;
  else store.stations.push(created);

  if (body.setActive !== false) {
    store.activeStationCode = created.stationCode;
    currentConfig = created;
  }

  const saved = saveStationsStore(store);
  await broadcastBoardState();
  res.json({
    activeStationCode: saved.activeStationCode,
    stations: saved.stations,
    station: created,
    fetchedTrainsCount: fetchedTrains.length,
    apiHealth: getApiHealth(),
  });
});

app.post('/api/stations/:code/sync-trains', async (req, res) => {
  const code = req.params.code.trim().toUpperCase();
  const store = loadStationsStore();
  const idx = store.stations.findIndex((s) => s.stationCode === code);
  if (idx === -1) {
    res.status(404).json({ error: `Station ${code} not found` });
    return;
  }

  const [stnInfo, ttInfo] = await Promise.all([
    fetchStationDetails(code),
    fetchStationTimetable(code),
  ]);

  const existing = store.stations[idx];
  const mapped = ttInfo?.trains
    ? mapTimetableTrains(ttInfo, existing.stoppingTrains)
    : existing.stoppingTrains;

  const updated = normalizeStationConfig({
    ...existing,
    stationName: stnInfo?.name ? String(stnInfo.name) : existing.stationName,
    stoppingTrains: mapped,
  });

  store.stations[idx] = updated;
  saveStationsStore(store);
  if (store.activeStationCode === code) {
    currentConfig = updated;
    await broadcastBoardState();
  }
  res.json({
    ok: Boolean(ttInfo?.trains),
    station: updated,
    fetchedTrainsCount: ttInfo?.trains ? mapped.length : 0,
    apiHealth: getApiHealth(),
  });
});

app.post('/api/stations/:code/activate', async (req, res) => {
  const code = req.params.code.trim().toUpperCase();
  const store = loadStationsStore();
  const found = store.stations.find((s) => s.stationCode === code);
  if (!found) {
    res.status(404).json({ error: `Station ${code} not found` });
    return;
  }
  store.activeStationCode = found.stationCode;
  saveStationsStore(store);
  currentConfig = found;
  await broadcastBoardState();
  res.json({ activeStationCode: store.activeStationCode, config: currentConfig });
});

app.delete('/api/stations/:code', async (req, res) => {
  const code = req.params.code.trim().toUpperCase();
  const store = loadStationsStore();
  if (store.stations.length <= 1) {
    res.status(400).json({ error: 'At least one station must remain configured' });
    return;
  }
  const filtered = store.stations.filter((s) => s.stationCode !== code);
  if (filtered.length === store.stations.length) {
    res.status(404).json({ error: `Station ${code} not found` });
    return;
  }
  const nextActive =
    store.activeStationCode === code ? filtered[0].stationCode : store.activeStationCode;
  const saved = saveStationsStore({ activeStationCode: nextActive, stations: filtered });
  currentConfig =
    saved.stations.find((s) => s.stationCode === saved.activeStationCode) || saved.stations[0];
  await broadcastBoardState();
  res.json({ activeStationCode: saved.activeStationCode, stations: saved.stations });
});

app.get('/api/config', (_req, res) => {
  res.json({
    config: currentConfig,
    presets: PLATFORM_PRESETS,
    apiHealth: getApiHealth(),
  });
});

app.put('/api/config', async (req, res) => {
  const body = req.body as Partial<StationConfig>;
  const targetBase =
    (body.stationCode ? resolveStationForRequest(body.stationCode) : null) || currentConfig;
  const merged: StationConfig = {
    ...targetBase,
    ...body,
    platforms:
      Array.isArray(body.platforms) && body.platforms.length > 0
        ? body.platforms
        : targetBase.platforms,
  };
  const saved = saveStationConfig(merged);
  if (saved.stationCode === currentConfig.stationCode) {
    currentConfig = saved;
  }
  await broadcastBoardState(saved.stationCode);
  res.json({ config: saved, apiHealth: getApiHealth() });
});

app.post('/api/config/platform', async (req, res) => {
  const { platformNo, preset, lengthM, zoneCount } = req.body as {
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
  const exists = currentConfig.platforms.some((p) => p.platformNo === pfNo);
  if (exists) {
    res.status(409).json({ error: `Platform ${pfNo} already exists` });
    return;
  }
  const useCustom = lengthM !== undefined || zoneCount !== undefined;
  const createdPf = useCustom
    ? createPlatformConfig(pfNo, 'CUSTOM', Number(lengthM) || 550, Number(zoneCount) || 6)
    : createPlatformConfig(pfNo, preset || 'STANDARD_550');
  const updated = {
    ...currentConfig,
    platforms: [...currentConfig.platforms, createdPf],
  };
  currentConfig = saveStationConfig(updated);
  await broadcastBoardState();
  res.json({ config: currentConfig });
});

app.delete('/api/config/platform/:platformNo', async (req, res) => {
  const pfNo = req.params.platformNo.trim();
  if (currentConfig.platforms.length <= 1) {
    res.status(400).json({ error: 'At least one platform is required' });
    return;
  }
  const updated = {
    ...currentConfig,
    platforms: currentConfig.platforms.filter((p) => p.platformNo !== pfNo),
  };
  currentConfig = saveStationConfig(updated);
  await broadcastBoardState();
  res.json({ config: currentConfig });
});

app.post('/api/railkit/key', async (req, res) => {
  const { apiKey } = req.body as { apiKey?: string };
  if (!apiKey || !apiKey.trim()) {
    res.status(400).json({ ok: false, error: 'apiKey is required' });
    return;
  }
  const test = await testApiKey(apiKey, currentConfig.stationCode);
  if (test.ok) {
    setApiKey(apiKey, true);
    await broadcastBoardState();
    res.json({ ok: true, station: test.station, apiHealth: getApiHealth() });
  } else {
    res.status(401).json({ ok: false, error: test.error, apiHealth: getApiHealth() });
  }
});

app.post('/api/railkit/refresh', async (_req, res) => {
  clearCache(true);
  const state = await buildDisplayBoardState(currentConfig);
  await broadcastBoardState();
  res.json(state);
});

app.get('/api/station/lookup/:code', async (req, res) => {
  const data = await fetchStationDetails(req.params.code);
  res.json({ ok: Boolean(data), data, apiHealth: getApiHealth() });
});

app.get('/api/station/timetable', async (_req, res) => {
  const data = await fetchStationTimetable(currentConfig.stationCode);
  res.json({ ok: Boolean(data), data, apiHealth: getApiHealth() });
});

async function startServer() {
  await initDatabase();
  await hydrateStationsStoreFromDb();
  await hydrateRailkitCacheFromDb();
  currentConfig = loadStationConfig();

  app.listen(PORT, () => {
    console.log(
      `CoachGuide server listening on http://localhost:${PORT} (Station: ${currentConfig.stationCode}, Storage: ${isDatabaseReady() ? 'Neon PostgreSQL' : 'Local JSON'})`
    );
  });
}

void startServer();
