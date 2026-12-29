import fs from 'node:fs';
import path from 'node:path';
import {
  configure,
  getTrainHistory,
  getTrainInfo,
  liveAtStation,
  stationAmenities,
  stationByCode,
  stationsByName,
  trackTrain,
  trackTrainV2,
  trainTimetableAtStation,
} from 'railkit';
import { DATA_DIR, ENV, SERVER_ENV_PATH } from '../config/env.js';
import { BUILTIN_STATIONS } from '../config/station-directory.js';
import {
  deleteRailkitCacheEntries,
  loadRailkitCacheFromDb,
  upsertRailkitCacheEntry,
} from '../db/cache.repo.js';
import { isDatabaseReady } from '../db/pool.js';
import type { ApiHealthState } from '../types/index.js';

const DISK_CACHE_FILE = path.join(DATA_DIR, 'railkit-cache.runtime.json');

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  savedAt: number;
}

const cache = new Map<string, CacheEntry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();
const cacheUpdateListeners = new Set<(key: string) => void>();
let quotaBlockedUntil = 0;
let diskSaveTimer: NodeJS.Timeout | null = null;

export function registerCacheUpdateListener(listener: (key: string) => void) {
  cacheUpdateListeners.add(listener);
  return () => {
    cacheUpdateListeners.delete(listener);
  };
}

function notifyCacheUpdated(key: string) {
  for (const listener of cacheUpdateListeners) {
    try {
      listener(key);
    } catch {
      // Ignore listener errors
    }
  }
}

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

async function flushDiskCacheAsync() {
  try {
    await fs.promises.mkdir(DATA_DIR, { recursive: true });
    const obj: Record<string, CacheEntry<unknown>> = {};
    for (const [k, v] of cache.entries()) {
      obj[k] = v;
    }
    await fs.promises.writeFile(DISK_CACHE_FILE, JSON.stringify(obj), 'utf-8');
  } catch {
    // Non-fatal
  }
}

function saveDiskCache() {
  // PostgreSQL already persists railkit_cache; skip full-map JSON rewrites at scale
  if (isDatabaseReady()) return;
  if (diskSaveTimer) return;
  diskSaveTimer = setTimeout(() => {
    diskSaveTimer = null;
    void flushDiskCacheAsync();
  }, 400);
}

const PRUNE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
function pruneExpiredCacheEntries() {
  const now = Date.now();
  for (const [key, entry] of cache.entries()) {
    if (
      (key.startsWith('live:') || key.startsWith('track:') || key.startsWith('trackv2:')) &&
      entry.savedAt + PRUNE_MAX_AGE_MS < now
    ) {
      cache.delete(key);
    }
  }
}

setInterval(pruneExpiredCacheEntries, 30 * 60 * 1000).unref();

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

let currentApiKey = ENV.RAILKIT_API_KEY;
if (currentApiKey) {
  configure(currentApiKey);
}

function maskKey(key: string): string {
  if (!key) return '';
  if (key.length <= 12) return '****';
  return `${key.slice(0, 8)}...${key.slice(-4)}`;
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
      if (fs.existsSync(SERVER_ENV_PATH)) {
        envContent = fs.readFileSync(SERVER_ENV_PATH, 'utf-8');
      }
      if (/^RAILKIT_API_KEY=.*/m.test(envContent)) {
        envContent = envContent.replace(/^RAILKIT_API_KEY=.*/m, `RAILKIT_API_KEY=${cleaned}`);
      } else {
        envContent = `${envContent.trim()}\nRAILKIT_API_KEY=${cleaned}\n`;
      }
      fs.writeFileSync(SERVER_ENV_PATH, envContent, 'utf-8');
    } catch {
      // Non-fatal if .env is read-only
    }
  }
}

interface CachedCallOptions {
  staleWhileRevalidate?: boolean;
  maxStaleMs?: number;
  timeoutMs?: number;
  trackHealth?: boolean;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`RailKit timeout after ${timeoutMs}ms`)), timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function cachedCall<T>(
  key: string,
  ttlMs: number,
  fn: () => Promise<any>,
  options: CachedCallOptions = {}
): Promise<T | null> {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.savedAt + ttlMs > now) {
    return hit.value as T;
  }

  const maxStaleMs = options.maxStaleMs ?? 12 * 60 * 60 * 1000;
  const canServeStale = Boolean(options.staleWhileRevalidate && hit && hit.savedAt + maxStaleMs > now);

  if (!currentApiKey) {
    health.status = 'UNCONFIGURED';
    health.lastError = 'RAILKIT_API_KEY is not configured';
    return (hit?.value as T) ?? null;
  }

  if (quotaBlockedUntil > now) {
    return (hit?.value as T) ?? null;
  }

  const runFetch = (): Promise<T | null> => {
    const pending = inflight.get(key);
    if (pending) {
      return pending as Promise<T | null>;
    }

    const promise = (async (): Promise<T | null> => {
      health.totalCalls += 1;
      health.lastCheckedAt = new Date().toISOString();

      try {
        const res = await withTimeout(fn(), options.timeoutMs ?? 4500);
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
          if (canServeStale) {
            notifyCacheUpdated(key);
          }
          return res.data as T;
        } else {
          const errMsg = res?.error || 'RailKit request failed';
          const isQuotaOrAuthError = /limit|quota|429|unauthorized|invalid.*key|forbidden|401|403/i.test(
            errMsg
          );
          if (options.trackHealth !== false || isQuotaOrAuthError) {
            health.status = 'ERROR';
            health.lastError = errMsg;
          }
          if (/limit|quota|429/i.test(errMsg)) {
            quotaBlockedUntil = Date.now() + 15 * 60 * 1000;
          }
          return (hit?.value as T) ?? null;
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const isQuotaOrAuthError = /limit|quota|429|unauthorized|invalid.*key|forbidden|401|403/i.test(
          errMsg
        );
        if (options.trackHealth !== false || isQuotaOrAuthError) {
          health.status = 'ERROR';
          health.lastError = errMsg;
        }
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
  };

  if (canServeStale && hit) {
    // Return cached payload immediately and revalidate in the background
    void runFetch();
    return hit.value as T;
  }

  return runFetch();
}

export interface StationSuggestion {
  code: string;
  name: string;
  division?: string;
  divisionName?: string;
  railway?: string;
  matchesDivision?: boolean;
}

const learnedStations = new Map<string, StationSuggestion>();

export function rememberStation(
  code?: string,
  name?: string,
  meta?: { division?: string; divisionName?: string; railway?: string }
) {
  const c = (code || '').trim().toUpperCase();
  const n = (name || '').trim();
  if (c && n) {
    const prev = learnedStations.get(c);
    learnedStations.set(c, {
      code: c,
      name: n,
      division: meta?.division?.trim().toUpperCase() || prev?.division,
      divisionName: meta?.divisionName?.trim() || prev?.divisionName,
      railway: meta?.railway?.trim().toUpperCase() || prev?.railway,
    });
  }
}

export function doesStationMatchDivision(
  station: { code?: string; division?: string; divisionName?: string },
  divisionCode?: string,
  divisionName?: string
): boolean | undefined {
  const targetCode = (divisionCode || '').trim().toUpperCase();
  const targetName = (divisionName || '').trim().toLowerCase();
  if (!targetCode && !targetName) return undefined;

  const stCode = (station.code || '').trim().toUpperCase();
  const stDiv = (station.division || '').trim().toUpperCase();
  const stDivName = (station.divisionName || '').trim().toLowerCase();

  if (targetCode && stCode === targetCode) return true;
  if (stDiv) {
    if (targetCode && stDiv === targetCode) return true;
    if (targetName && stDivName.includes(targetName)) return true;
    return false;
  }
  if (stDivName && targetName) {
    return stDivName.includes(targetName);
  }
  return undefined;
}

let builtinDirectorySeeded = false;

function hydrateLearnedFromCache() {
  if (!builtinDirectorySeeded) {
    builtinDirectorySeeded = true;
    for (const entry of BUILTIN_STATIONS) {
      const [code, name, division, railway] = entry;
      if (!learnedStations.has(code)) {
        learnedStations.set(code, {
          code,
          name,
          division: division || undefined,
          railway: railway || undefined,
        });
      }
    }
  }

  for (const [k, entry] of cache.entries()) {
    if (k.startsWith('station:') && entry.value && typeof entry.value === 'object') {
      const val = entry.value as {
        code?: string;
        name?: string;
        division?: string;
        divisionName?: string;
        railway?: string;
      };
      rememberStation(val.code, val.name, {
        division: val.division,
        divisionName: val.divisionName,
        railway: val.railway,
      });
    } else if (k.startsWith('stn-search:') && entry.value && typeof entry.value === 'object') {
      const val = entry.value as { stations?: any[] };
      const list = Array.isArray(val.stations) ? val.stations : [];
      for (const item of list) {
        rememberStation(item.code || item.stnCode, item.name || item.stnName, {
          division: item.division,
          divisionName: item.divisionName,
          railway: item.railway,
        });
      }
    }
  }
}

export function getCachedStationSuggestions(limit = 16): StationSuggestion[] {
  hydrateLearnedFromCache();
  return Array.from(learnedStations.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, limit);
}

export async function searchStations(
  query: string,
  divisionCode?: string,
  divisionName?: string
): Promise<StationSuggestion[]> {
  const q = query.trim();
  if (q.length < 1) return [];
  const qLower = q.toLowerCase();
  const qUpper = q.toUpperCase();

  hydrateLearnedFromCache();

  const localMatches = Array.from(learnedStations.values()).filter(
    (s) => s.code.includes(qUpper) || s.name.toLowerCase().includes(qLower)
  );

  const merged = new Map<string, StationSuggestion>(
    localMatches.map((s) => [s.code, { ...s }])
  );

  const needsDivisionMeta = Boolean(divisionCode || divisionName);
  const needByCodeLookup =
    /^[A-Za-z0-9]{2,5}$/.test(q) &&
    (!merged.has(qUpper) || (needsDivisionMeta && !merged.get(qUpper)?.division));

  if (needByCodeLookup) {
    const byCode = await fetchStationDetails(qUpper);
    if (byCode?.code && byCode?.name) {
      rememberStation(byCode.code, byCode.name, {
        division: byCode.division,
        divisionName: byCode.divisionName,
        railway: byCode.railway,
      });
      merged.set(String(byCode.code).toUpperCase(), {
        code: String(byCode.code).toUpperCase(),
        name: String(byCode.name),
        division: byCode.division ? String(byCode.division).toUpperCase() : undefined,
        divisionName: byCode.divisionName ? String(byCode.divisionName) : undefined,
        railway: byCode.railway ? String(byCode.railway).toUpperCase() : undefined,
      });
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
        const meta = {
          division: item.division ? String(item.division).toUpperCase() : undefined,
          divisionName: item.divisionName ? String(item.divisionName) : undefined,
          railway: item.railway ? String(item.railway).toUpperCase() : undefined,
        };
        rememberStation(c, n, meta);
        merged.set(c, { code: c, name: n, ...meta });
      }
    }
  }

  const annotated = Array.from(merged.values()).map((s) => ({
    ...s,
    matchesDivision: doesStationMatchDivision(s, divisionCode, divisionName),
  }));

  // If filtering by division, exclude items explicitly belonging to another division
  const filtered =
    divisionCode || divisionName
      ? annotated.filter((s) => s.matchesDivision !== false)
      : annotated;

  const score = (s: StationSuggestion) => {
    const divBoost = s.matchesDivision === true ? 0 : 10;
    if (s.code === qUpper) return divBoost + 0;
    if (s.code.startsWith(qUpper)) return divBoost + 1;
    if (s.name.toLowerCase().startsWith(qLower)) return divBoost + 2;
    return divBoost + 3;
  };

  return filtered
    .sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name))
    .slice(0, 12);
}

export async function discoverStationsForDivision(
  divisionCode: string,
  divisionName: string
): Promise<StationSuggestion[]> {
  const divCode = divisionCode.trim().toUpperCase();
  const divName = divisionName.trim();
  hydrateLearnedFromCache();

  // Seed candidates from division HQ + known division stations + cached/RailKit timetable
  const candidateCodes = new Set<string>([divCode]);
  for (const s of learnedStations.values()) {
    if (doesStationMatchDivision(s, divCode, divName) === true) {
      candidateCodes.add(s.code);
    }
  }

  // Fetch division HQ details + stations matching division name via RailKit
  const [hqDetails, nameSearch] = await Promise.all([
    fetchStationDetails(divCode),
    divName.length >= 2
      ? cachedCall<any>(`stn-search:${divName.toLowerCase()}`, 30 * 24 * 60 * 60 * 1000, () =>
          stationsByName(divName)
        )
      : Promise.resolve(null),
  ]);

  if (hqDetails?.code && hqDetails?.name) {
    rememberStation(hqDetails.code, hqDetails.name, {
      division: hqDetails.division,
      divisionName: hqDetails.divisionName,
      railway: hqDetails.railway,
    });
  }

  const nameList: any[] = Array.isArray(nameSearch?.stations)
    ? nameSearch.stations
    : Array.isArray(nameSearch)
      ? nameSearch
      : [];
  for (const item of nameList) {
    const c = String(item.code || item.stnCode || '').trim().toUpperCase();
    const n = String(item.name || item.stnName || '').trim();
    if (c && n) {
      rememberStation(c, n, {
        division: item.division,
        divisionName: item.divisionName,
        railway: item.railway,
      });
      if (doesStationMatchDivision({ code: c, division: item.division, divisionName: item.divisionName }, divCode, divName) === true) {
        candidateCodes.add(c);
      }
    }
  }

  // Discover neighboring source/destination stations from division HQ timetable via RailKit
  const tt = await fetchStationTimetable(divCode);
  const ttTrains: any[] = Array.isArray(tt?.trains) ? tt.trains : [];
  for (const t of ttTrains.slice(0, 25)) {
    const src = String(t.source || '').trim().toUpperCase();
    const dst = String(t.destination || t.dest || '').trim().toUpperCase();
    if (src) candidateCodes.add(src);
    if (dst) candidateCodes.add(dst);
  }

  // Verify candidate details from RailKit (cached 7 days) up to 24 stations cleanly
  const codesToCheck = Array.from(candidateCodes).slice(0, 24);
  const verified = await Promise.all(
    codesToCheck.map(async (code) => {
      const details = await fetchStationDetails(code);
      if (details?.code && details?.name) {
        const meta = {
          division: details.division ? String(details.division).toUpperCase() : undefined,
          divisionName: details.divisionName ? String(details.divisionName) : undefined,
          railway: details.railway ? String(details.railway).toUpperCase() : undefined,
        };
        rememberStation(details.code, details.name, meta);
        return {
          code: String(details.code).toUpperCase(),
          name: String(details.name),
          ...meta,
        } satisfies StationSuggestion;
      }
      return learnedStations.get(code) || null;
    })
  );

  const resultMap = new Map<string, StationSuggestion>();
  for (const st of verified) {
    if (!st) continue;
    if (doesStationMatchDivision(st, divCode, divName) === true) {
      resultMap.set(st.code, { ...st, matchesDivision: true });
    }
  }

  return Array.from(resultMap.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function getCachedStationDetails(stationCode: string): any | null {
  const code = stationCode.trim().toUpperCase();
  return (cache.get(`station:${code}`)?.value as any) ?? null;
}

export function getCachedTrainRouteCodes(trainNumber: string): string[] {
  const no = trainNumber.trim();
  if (!no) return [];

  const infoVal = cache.get(`info:${no}`)?.value as any;
  if (Array.isArray(infoVal?.route) && infoVal.route.length > 0) {
    return infoVal.route
      .map((pt: any) => String(pt.stnCode || pt.stationCode || '').trim().toUpperCase())
      .filter(Boolean);
  }

  for (const [key, entry] of cache.entries()) {
    if (key.startsWith(`track:${no}:`)) {
      const val = entry.value as any;
      if (Array.isArray(val?.timeline) && val.timeline.length > 0) {
        return val.timeline
          .map((pt: any) => String(pt.stationCode || '').trim().toUpperCase())
          .filter(Boolean);
      }
    }
    if (key.startsWith(`trackv2:${no}:`)) {
      const val = entry.value as any;
      if (Array.isArray(val?.route) && val.route.length > 0) {
        return val.route
          .map((pt: any) => String(pt.stnCode || pt.stationCode || '').trim().toUpperCase())
          .filter(Boolean);
      }
    }
  }

  return [];
}

export async function fetchStationDetails(stationCode: string) {
  const code = stationCode.trim().toUpperCase();
  return cachedCall<any>(
    `station:${code}`,
    7 * 24 * 60 * 60 * 1000,
    () => stationByCode(code),
    { staleWhileRevalidate: true, maxStaleMs: 30 * 24 * 60 * 60 * 1000, trackHealth: false }
  );
}

export async function fetchStationAmenities(stationCode: string) {
  const code = stationCode.trim().toUpperCase();
  if (!/^[A-Z0-9]{2,6}$/.test(code)) return null;
  return cachedCall<any>(
    `amenities:${code}`,
    30 * 24 * 60 * 60 * 1000,
    () => stationAmenities(code),
    { staleWhileRevalidate: true, maxStaleMs: 60 * 24 * 60 * 60 * 1000 }
  );
}

export function parsePlatformNumbersFromText(raw?: string | null): string[] {
  if (!raw || typeof raw !== 'string') return [];
  const nums = new Set<number>();
  // Expand ranges like 1-4 or 2-5 if present
  const rangeRegex = /(\d{1,2})\s*(?:-|to)\s*(\d{1,2})/gi;
  let match: RegExpExecArray | null;
  while ((match = rangeRegex.exec(raw)) !== null) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (start >= 1 && end >= start && end <= 30) {
      for (let i = start; i <= end; i += 1) nums.add(i);
    }
  }
  const singleMatches = raw.match(/\d{1,2}/g) || [];
  for (const token of singleMatches) {
    const n = Number(token);
    if (n >= 1 && n <= 30) nums.add(n);
  }
  if (nums.size === 0) return [];
  const maxPf = Math.max(...nums);
  if (maxPf <= 30 && nums.size >= 1) {
    return Array.from({ length: maxPf }, (_, i) => String(i + 1));
  }
  return Array.from(nums)
    .sort((a, b) => a - b)
    .map(String);
}

export async function fetchStationPlatformMeta(stationCode: string): Promise<{
  platformCount: number | null;
  platformNumbers: string[];
  rawPlatforms: string | null;
}> {
  const code = stationCode.trim().toUpperCase();
  const amenities = await fetchStationAmenities(code);
  const rawPlatforms =
    typeof amenities?.platforms === 'string' && amenities.platforms.trim()
      ? amenities.platforms.trim()
      : null;

  let parsed = parsePlatformNumbersFromText(rawPlatforms);

  // Fallback for 1-char codes (e.g. 'R') or stations missing amenities platforms: check liveAtStation
  if (parsed.length === 0) {
    const live = await fetchLiveAtStation(code, 8, 5 * 60 * 1000);
    const liveTrains: any[] = Array.isArray(live?.trains) ? live.trains : [];
    const seenNums = new Set<number>();
    for (const tr of liveTrains) {
      const pfMatch = /(\d{1,2})/.exec(String(tr.platform || ''));
      if (pfMatch) {
        const n = Number(pfMatch[1]);
        if (n >= 1 && n <= 30) seenNums.add(n);
      }
    }
    if (seenNums.size > 0) {
      const maxSeen = Math.max(...seenNums);
      parsed = Array.from({ length: maxSeen }, (_, i) => String(i + 1));
    }
  }

  return {
    platformCount: parsed.length > 0 ? parsed.length : null,
    platformNumbers: parsed,
    rawPlatforms,
  };
}

export async function fetchLiveAtStation(
  stationCode: string,
  hours: 2 | 4 | 8 = 8,
  ttlMs = 3 * 60 * 1000
) {
  const code = stationCode.trim().toUpperCase();
  const data = await cachedCall<any>(
    `live:${code}:${hours}`,
    ttlMs,
    () => liveAtStation(code, hours),
    { staleWhileRevalidate: true, maxStaleMs: 30 * 60 * 1000 }
  );
  if (data?.summary) {
    health.liveSummary = data.summary;
  }
  return data;
}

export function getLiveCacheSavedAt(
  stationCode: string,
  hours: 2 | 4 | 8 = 8
): string | null {
  const code = stationCode.trim().toUpperCase();
  const entry = cache.get(`live:${code}:${hours}`);
  return entry?.savedAt ? new Date(entry.savedAt).toISOString() : null;
}

export async function fetchStationTimetable(stationCode: string) {
  const code = stationCode.trim().toUpperCase();
  return cachedCall<any>(
    `timetable:${code}`,
    7 * 24 * 60 * 60 * 1000,
    () => trainTimetableAtStation(code),
    { staleWhileRevalidate: true, maxStaleMs: 30 * 24 * 60 * 60 * 1000, trackHealth: false }
  );
}

export function getCachedStationTimetable(stationCode: string): any | null {
  const code = stationCode.trim().toUpperCase();
  return (cache.get(`timetable:${code}`)?.value as any) ?? null;
}

export async function fetchTrainInfo(trainNumber: string) {
  const no = trainNumber.trim();
  if (!/^\d{5}$/.test(no)) return null;
  return cachedCall<any>(
    `info:${no}`,
    7 * 24 * 60 * 60 * 1000,
    () => getTrainInfo(no),
    { staleWhileRevalidate: true, maxStaleMs: 30 * 24 * 60 * 60 * 1000, trackHealth: false }
  );
}

export async function fetchLiveTrain(trainNumber: string, dateDDMMYYYY: string) {
  const no = trainNumber.trim();
  if (!/^\d{5}$/.test(no)) return null;
  return cachedCall<any>(
    `track:${no}:${dateDDMMYYYY}`,
    3 * 60 * 60 * 1000,
    () => trackTrain(no, dateDDMMYYYY),
    { staleWhileRevalidate: true }
  );
}

export async function fetchLiveTrainV2(trainNumber: string, dateDDMMYYYY: string) {
  const no = trainNumber.trim();
  if (!/^\d{5}$/.test(no)) return null;
  return cachedCall<any>(
    `trackv2:${no}:${dateDDMMYYYY}`,
    3 * 60 * 1000,
    () => trackTrainV2(no, dateDDMMYYYY),
    { staleWhileRevalidate: true, maxStaleMs: 20 * 60 * 1000 }
  );
}

export async function fetchRecentTrainHistoryCoaches(trainNumber: string) {
  const no = trainNumber.trim();
  if (!/^\d{5}$/.test(no)) return null;

  const cacheKey = `history-coaches:${no}`;
  return cachedCall<any>(
    cacheKey,
    7 * 24 * 60 * 60 * 1000,
    async () => {
      const dateStrs = [1, 2].map((daysAgo) => {
        const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000 - daysAgo * 86400 * 1000);
        const dd = String(ist.getUTCDate()).padStart(2, '0');
        const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
        const yyyy = ist.getUTCFullYear();
        return `${dd}-${mm}-${yyyy}`;
      });
      const results = await Promise.all(
        dateStrs.map((d) => getTrainHistory(no, d).catch(() => null))
      );
      for (const res of results) {
        if (res?.success && Array.isArray(res.data?.coachPosition) && res.data.coachPosition.length > 0) {
          return { success: true, data: res.data };
        }
      }
      return { success: false, error: 'No recent history coach composition' };
    },
    { staleWhileRevalidate: true, maxStaleMs: 30 * 24 * 60 * 60 * 1000, trackHealth: false }
  );
}

export async function testApiKey(candidateKey: string, stationCode = 'NDLS') {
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
