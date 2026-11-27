import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  configure,
  getTrainHistory,
  getTrainInfo,
  liveAtStation,
  stationByCode,
  stationsByName,
  trackTrain,
  trackTrainV2,
  trainTimetableAtStation,
} from 'railkit';
import {
  deleteRailkitCacheEntries,
  loadRailkitCacheFromDb,
  upsertRailkitCacheEntry,
} from './db.js';
import type { ApiHealthState } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENV_PATH = path.resolve(__dirname, '../.env');
const ROOT_ENV_PATH = path.resolve(__dirname, '../../.env');
const ENV_PATH = fs.existsSync(SERVER_ENV_PATH) ? SERVER_ENV_PATH : ROOT_ENV_PATH;
const DATA_DIR = path.resolve(__dirname, '../data');
const DISK_CACHE_FILE = path.join(DATA_DIR, 'railkit-cache.runtime.json');

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  savedAt: number;
}

const cache = new Map<string, CacheEntry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();
let quotaBlockedUntil = 0;

function loadDiskCache() {
  try {
    if (!fs.existsSync(DISK_CACHE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(DISK_CACHE_FILE, 'utf-8')) as Record<
      string,
      CacheEntry<unknown>
    >;
    for (const [k, v] of Object.entries(raw)) {
      if (v && v.value !== undefined) {
        cache.set(k, v);
      }
    }
  } catch {
    // Ignore corrupt cache file
  }
}

function saveDiskCache() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const obj: Record<string, CacheEntry<unknown>> = {};
    for (const [k, v] of cache.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(DISK_CACHE_FILE, JSON.stringify(obj), 'utf-8');
  } catch {
    // Non-fatal
  }
}

loadDiskCache();

export async function hydrateRailkitCacheFromDb(): Promise<void> {
  const rows = await loadRailkitCacheFromDb();
  if (rows.length > 0) {
    for (const r of rows) {
      const existing = cache.get(r.key);
      if (!existing || r.savedAt > existing.savedAt) {
        cache.set(r.key, {
          value: r.value,
          savedAt: r.savedAt,
          expiresAt: r.expiresAt,
        });
      }
    }
  } else if (cache.size > 0) {
    for (const [key, entry] of cache.entries()) {
      await upsertRailkitCacheEntry(key, entry.value, entry.savedAt, entry.expiresAt);
    }
  }
}

let currentApiKey = (process.env.RAILKIT_API_KEY || '').trim();
if (currentApiKey) {
  configure(currentApiKey);
}

const health: ApiHealthState = {
  hasApiKey: Boolean(currentApiKey),
  maskedKey: maskKey(currentApiKey),
  status: currentApiKey ? 'CONNECTED' : 'UNCONFIGURED',
  lastError: null,
  lastCheckedAt: null,
  lastSuccessAt: null,
  cachedEntries: cache.size,
  totalCalls: 0,
  liveSummary: null,
};

function maskKey(key: string): string {
  if (!key) return '';
  if (key.length <= 12) return '****';
  return `${key.slice(0, 8)}...${key.slice(-4)}`;
}

export function getApiHealth(): ApiHealthState {
  return {
    ...health,
    cachedEntries: cache.size,
  };
}

export function clearCache(liveOnly = false) {
  quotaBlockedUntil = 0;
  if (liveOnly) {
    for (const key of cache.keys()) {
      if (key.startsWith('live:')) {
        cache.delete(key);
      }
    }
  } else {
    cache.clear();
  }
  saveDiskCache();
  void deleteRailkitCacheEntries(liveOnly);
}

export function setApiKey(newKey: string, persistEnv = true) {
  const cleaned = newKey.trim();
  currentApiKey = cleaned;
  quotaBlockedUntil = 0;
  health.hasApiKey = Boolean(cleaned);
  health.maskedKey = maskKey(cleaned);
  health.status = cleaned ? 'CONNECTED' : 'UNCONFIGURED';
  health.lastError = null;
  cache.clear();
  saveDiskCache();

  if (cleaned) {
    configure(cleaned);
  }

  if (persistEnv) {
    try {
      let envContent = '';
      if (fs.existsSync(ENV_PATH)) {
        envContent = fs.readFileSync(ENV_PATH, 'utf-8');
      }
      if (/^RAILKIT_API_KEY=.*/m.test(envContent)) {
        envContent = envContent.replace(/^RAILKIT_API_KEY=.*/m, `RAILKIT_API_KEY=${cleaned}`);
      } else {
        envContent = `${envContent.trim()}\nRAILKIT_API_KEY=${cleaned}\n`;
      }
      fs.writeFileSync(ENV_PATH, envContent, 'utf-8');
    } catch {
      // Non-fatal if .env is read-only
    }
  }
}

async function cachedCall<T>(key: string, ttlMs: number, fn: () => Promise<any>): Promise<T | null> {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.savedAt + ttlMs > now) {
    return hit.value as T;
  }

  if (!currentApiKey) {
    health.status = 'UNCONFIGURED';
    health.lastError = 'RAILKIT_API_KEY is not configured';
    return (hit?.value as T) ?? null;
  }

  // If quota was recently exhausted, serve stale disk/memory snapshot instead of hammering RailKit
  if (quotaBlockedUntil > now) {
    return (hit?.value as T) ?? null;
  }

  // Deduplicate concurrent identical requests
  const pending = inflight.get(key);
  if (pending) {
    return (await pending) as T | null;
  }

  const promise = (async (): Promise<T | null> => {
    health.totalCalls += 1;
    health.lastCheckedAt = new Date().toISOString();

    try {
      const res = await fn();
      if (res && res.success) {
        health.status = 'CONNECTED';
        health.lastError = null;
        health.lastSuccessAt = new Date().toISOString();
        quotaBlockedUntil = 0;
        const savedAt = Date.now();
        const expiresAt = savedAt + ttlMs;
        cache.set(key, { value: res.data, expiresAt, savedAt });
        saveDiskCache();
        void upsertRailkitCacheEntry(key, res.data, savedAt, expiresAt);
        return res.data as T;
      } else {
        const errMsg = res?.error || 'RailKit request failed';
        health.status = 'ERROR';
        health.lastError = errMsg;
        if (/limit|quota|429/i.test(errMsg)) {
          // Pause automated polling for 15 minutes when quota is exhausted
          quotaBlockedUntil = Date.now() + 15 * 60 * 1000;
        }
        return (hit?.value as T) ?? null;
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      health.status = 'ERROR';
      health.lastError = errMsg;
      if (/limit|quota|429/i.test(errMsg)) {
        quotaBlockedUntil = Date.now() + 15 * 60 * 1000;
      }
      return (hit?.value as T) ?? null;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, promise);
  return promise;
}

export interface StationSuggestion {
  code: string;
  name: string;
}

const KNOWN_STATIONS: StationSuggestion[] = [
  { code: 'GTW', name: 'Gatora' },
  { code: 'BSP', name: 'Bilaspur Jn' },
  { code: 'AKT', name: 'Akaltara' },
  { code: 'JRMG', name: 'Jairamnagar' },
  { code: 'CPH', name: 'Champa Jn' },
  { code: 'NIA', name: 'Janjgir Naila' },
  { code: 'KRBA', name: 'Korba' },
  { code: 'GAD', name: 'Gevra Road' },
  { code: 'RIG', name: 'Raigarh' },
  { code: 'R', name: 'Raipur Jn' },
  { code: 'DURG', name: 'Durg Jn' },
  { code: 'USL', name: 'Uslapur' },
  { code: 'BYL', name: 'Belha' },
  { code: 'BYT', name: 'Bhatapara' },
  { code: 'KGB', name: 'Kargi Road' },
  { code: 'PND', name: 'Pendra Road' },
  { code: 'APR', name: 'Anuppur Jn' },
  { code: 'SDL', name: 'Shahdol' },
  { code: 'NGP', name: 'Nagpur Jn' },
  { code: 'G', name: 'Gondia Jn' },
  { code: 'JSG', name: 'Jharsuguda Jn' },
  { code: 'ROU', name: 'Rourkela' },
  { code: 'TATA', name: 'Tatanagar Jn' },
  { code: 'HWH', name: 'Howrah Jn' },
  { code: 'TIG', name: 'Titlagarh' },
  { code: 'NDLS', name: 'New Delhi' },
  { code: 'CSMT', name: 'Mumbai CSMT' },
  { code: 'BCT', name: 'Mumbai Central' },
  { code: 'PUNE', name: 'Pune Jn' },
  { code: 'SBC', name: 'KSR Bengaluru' },
  { code: 'MAS', name: 'MGR Chennai Central' },
  { code: 'SC', name: 'Secunderabad Jn' },
  { code: 'PNBE', name: 'Patna Jn' },
  { code: 'CNB', name: 'Kanpur Central' },
  { code: 'LKO', name: 'Lucknow Charbagh' },
  { code: 'ADI', name: 'Ahmedabad Jn' },
  { code: 'JP', name: 'Jaipur Jn' },
  { code: 'BPL', name: 'Bhopal Jn' },
  { code: 'JBP', name: 'Jabalpur' },
];

const learnedStations = new Map<string, StationSuggestion>(
  KNOWN_STATIONS.map((s) => [s.code, s])
);

export function rememberStation(code?: string, name?: string) {
  const c = (code || '').trim().toUpperCase();
  const n = (name || '').trim();
  if (c && n) {
    learnedStations.set(c, { code: c, name: n });
  }
}

export async function searchStations(query: string): Promise<StationSuggestion[]> {
  const q = query.trim();
  if (q.length < 1) return [];
  const qLower = q.toLowerCase();
  const qUpper = q.toUpperCase();

  // Learn from cached timetable/station records too without extra API calls
  for (const [k, entry] of cache.entries()) {
    if (k.startsWith('station:') && entry.value && typeof entry.value === 'object') {
      const val = entry.value as { code?: string; name?: string };
      rememberStation(val.code, val.name);
    }
  }

  const localMatches = Array.from(learnedStations.values()).filter(
    (s) => s.code.includes(qUpper) || s.name.toLowerCase().includes(qLower)
  );

  const merged = new Map<string, StationSuggestion>(
    localMatches.map((s) => [s.code, s])
  );

  // If query is >= 2 chars and local matches are sparse, query RailKit (cached 30 days)
  if (q.length >= 2 && merged.size < 6) {
    if (/^[A-Za-z0-9]{2,5}$/.test(q) && !merged.has(qUpper)) {
      const byCode = await fetchStationDetails(qUpper);
      if (byCode?.code && byCode?.name) {
        const item = { code: String(byCode.code).toUpperCase(), name: String(byCode.name) };
        rememberStation(item.code, item.name);
        merged.set(item.code, item);
      }
    }

    if (q.length >= 3 && merged.size < 6) {
      const remote = await cachedCall<any>(
        `stn-search:${qLower}`,
        30 * 24 * 60 * 60 * 1000,
        () => stationsByName(q)
      );
      const list: any[] = Array.isArray(remote?.stations)
        ? remote.stations
        : Array.isArray(remote)
          ? remote
          : [];
      for (const item of list) {
        const c = String(item.code || item.stnCode || '').trim().toUpperCase();
        const n = String(item.name || item.stnName || '').trim();
        if (c && n) {
          rememberStation(c, n);
          merged.set(c, { code: c, name: n });
        }
      }
    }
  }

  const score = (s: StationSuggestion) => {
    if (s.code === qUpper) return 0;
    if (s.code.startsWith(qUpper)) return 1;
    if (s.name.toLowerCase().startsWith(qLower)) return 2;
    return 3;
  };

  return Array.from(merged.values())
    .sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name))
    .slice(0, 10);
}

export async function fetchStationDetails(stationCode: string) {
  const code = stationCode.trim().toUpperCase();
  return cachedCall<any>(`station:${code}`, 7 * 24 * 60 * 60 * 1000, () => stationByCode(code));
}

export async function fetchLiveAtStation(
  stationCode: string,
  hours: 2 | 4 | 8 = 8,
  ttlMs = 3 * 60 * 1000
) {
  const code = stationCode.trim().toUpperCase();
  const data = await cachedCall<any>(`live:${code}:${hours}`, ttlMs, () =>
    liveAtStation(code, hours)
  );
  if (data?.summary) {
    health.liveSummary = data.summary;
  }
  return data;
}

export async function fetchStationTimetable(stationCode: string) {
  const code = stationCode.trim().toUpperCase();
  return cachedCall<any>(`timetable:${code}`, 7 * 24 * 60 * 60 * 1000, () =>
    trainTimetableAtStation(code)
  );
}

export function getCachedStationTimetable(stationCode: string): any | null {
  const code = stationCode.trim().toUpperCase();
  return (cache.get(`timetable:${code}`)?.value as any) ?? null;
}

export async function fetchTrainInfo(trainNumber: string) {
  const no = trainNumber.trim();
  if (!/^\d{5}$/.test(no)) return null;
  return cachedCall<any>(`info:${no}`, 7 * 24 * 60 * 60 * 1000, () => getTrainInfo(no));
}

export async function fetchLiveTrain(trainNumber: string, dateDDMMYYYY: string) {
  const no = trainNumber.trim();
  if (!/^\d{5}$/.test(no)) return null;
  // V1 used primarily for coachPosition & Hindi metadata; cache 3 hours
  return cachedCall<any>(`track:${no}:${dateDDMMYYYY}`, 3 * 60 * 60 * 1000, () =>
    trackTrain(no, dateDDMMYYYY)
  );
}

export async function fetchLiveTrainV2(trainNumber: string, dateDDMMYYYY: string) {
  const no = trainNumber.trim();
  if (!/^\d{5}$/.test(no)) return null;
  // V2 (WIMT-backed) gives live GPS-accurate ETA & delay; cache 3 minutes for imminent trains
  return cachedCall<any>(`trackv2:${no}:${dateDDMMYYYY}`, 3 * 60 * 1000, () =>
    trackTrainV2(no, dateDDMMYYYY)
  );
}

export async function fetchRecentTrainHistoryCoaches(trainNumber: string) {
  const no = trainNumber.trim();
  if (!/^\d{5}$/.test(no)) return null;

  const cacheKey = `history-coaches:${no}`;
  return cachedCall<any>(cacheKey, 7 * 24 * 60 * 60 * 1000, async () => {
    // Check yesterday first, then 2 days ago (IST)
    for (const daysAgo of [1, 2]) {
      const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000 - daysAgo * 86400 * 1000);
      const dd = String(ist.getUTCDate()).padStart(2, '0');
      const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
      const yyyy = ist.getUTCFullYear();
      const dateStr = `${dd}-${mm}-${yyyy}`;
      const res = await getTrainHistory(no, dateStr);
      if (res?.success && Array.isArray(res.data?.coachPosition) && res.data.coachPosition.length > 0) {
        return { success: true, data: res.data };
      }
    }
    return { success: false, error: 'No recent history coach composition' };
  });
}

export async function testApiKey(candidateKey: string, stationCode = 'GTW') {
  const prev = currentApiKey;
  configure(candidateKey.trim());
  try {
    const res = await stationByCode(stationCode.trim().toUpperCase());
    if (res?.success) {
      return { ok: true, station: res.data };
    }
    return { ok: false, error: res?.error || 'Validation failed' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (prev) configure(prev);
  }
}

const MONTH_MAP: Record<string, string> = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12',
};

export function toRailKitDateDDMMYYYY(runDate?: string): string {
  if (runDate) {
    const m1 = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(runDate.trim());
    if (m1) {
      const mm = MONTH_MAP[m1[2].toLowerCase()];
      if (mm) return `${m1[1]}-${mm}-${m1[3]}`;
    }
    if (/^\d{2}-\d{2}-\d{4}$/.test(runDate.trim())) {
      return runDate.trim();
    }
  }
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = ist.getUTCFullYear();
  return `${dd}-${mm}-${yyyy}`;
}
