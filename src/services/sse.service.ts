import type { Response } from 'express';
import { registerCacheUpdateListener } from './railkit.service.js';
import { buildDisplayBoardState, invalidateBoardStateCache } from './scheduler.service.js';
import { loadStationConfig, loadStationsStore } from './station.service.js';

const sseClients = new Map<Response, string | null>();
const reloadTokenByStation = new Map<string, string>();
let swrBroadcastTimer: NodeJS.Timeout | null = null;

export function getStationReloadToken(stationCode: string): string {
  const code = stationCode.trim().toUpperCase();
  let token = reloadTokenByStation.get(code);
  if (!token) {
    token = 'boot';
    reloadTokenByStation.set(code, token);
  }
  return token;
}

export function broadcastScreenReload(stationCode: string): {
  reloadToken: string;
  notifiedClients: number;
} {
  const code = stationCode.trim().toUpperCase();
  const reloadToken = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  reloadTokenByStation.set(code, reloadToken);
  const activeCode = loadStationConfig()?.stationCode?.trim().toUpperCase() || '';
  const payload = `event: reload\ndata: ${JSON.stringify({ stationCode: code, reloadToken })}\n\n`;
  let notifiedClients = 0;
  for (const [res, pinnedCode] of sseClients.entries()) {
    const target = pinnedCode || activeCode;
    if (target === code) {
      safeWriteSse(res, payload);
      notifiedClients += 1;
    }
  }
  return { reloadToken, notifiedClients };
}
const pendingBroadcastCodes = new Set<string>();
let broadcastAllPending = false;
const lastBroadcastSignatureByStation = new Map<string, string>();

function buildBoardSignature(state: Awaited<ReturnType<typeof buildDisplayBoardState>>): string {
  return JSON.stringify({
    dataUpdatedAt: state.dataUpdatedAt ?? null,
    mode: state.mode,
    displayEnabled: state.displayEnabled,
    coachGuidanceEnabled: state.coachGuidanceEnabled,
    coachGuidanceWindowMinutes: state.coachGuidanceWindowMinutes,
    hiddenCoachTrains: state.hiddenCoachTrains,
    reloadToken: state.reloadToken,
    windowMode: state.windowMode,
    languageIntervalSeconds: state.languageIntervalSeconds,
    announcementText: state.announcementText,
    isPreviewFallback: state.isPreviewFallback,
    station: state.station,
    upcoming: state.upcomingTrains.map((t) => [
      t.trainNo,
      t.trainName,
      t.expectedArrival,
      t.scheduledArrival,
      t.delayMinutes,
      t.platform,
      t.cancelled,
      t.liveStatus,
      t.direction,
      t.coachSource,
      t.mappedCoaches.map((c) => c.label),
    ]),
    priority: state.priorityTrains.map((t) => t.trainNo),
  });
}

registerCacheUpdateListener((key) => {
  if (!key.startsWith('live:') && !key.startsWith('track:') && !key.startsWith('trackv2:')) {
    return;
  }
  if (key.startsWith('live:')) {
    const code = key.split(':')[1]?.trim().toUpperCase();
    if (code) {
      invalidateBoardStateCache(code);
      pendingBroadcastCodes.add(code);
    }
  } else {
    invalidateBoardStateCache();
    broadcastAllPending = true;
  }
  if (!swrBroadcastTimer && sseClients.size > 0) {
    swrBroadcastTimer = setTimeout(() => {
      swrBroadcastTimer = null;
      const runAll = broadcastAllPending;
      const codes = Array.from(pendingBroadcastCodes);
      pendingBroadcastCodes.clear();
      broadcastAllPending = false;
      if (runAll) {
        void broadcastBoardState(undefined, true);
      } else {
        for (const c of codes) {
          void broadcastBoardState(c, true);
        }
      }
    }, 2000);
  }
});

export function registerSseClient(res: Response, pinnedCode: string | null) {
  sseClients.set(res, pinnedCode);
}

export function unregisterSseClient(res: Response) {
  sseClients.delete(res);
}

function safeWriteSse(res: Response, chunk: string) {
  try {
    if (res.writableEnded || res.destroyed) {
      sseClients.delete(res);
      return;
    }
    res.write(chunk);
  } catch {
    sseClients.delete(res);
  }
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<unknown>
) {
  if (items.length === 0) return;
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index];
      index += 1;
      await worker(current).catch(() => null);
    }
  });
  await Promise.all(workers);
}

export async function broadcastBoardState(onlyCode?: string, onlyIfChanged = false) {
  if (sseClients.size === 0) return;
  try {
    const store = loadStationsStore();
    const activeCfg = loadStationConfig();
    const byCode = new Map<string, Response[]>();
    for (const [res, pinnedCode] of sseClients.entries()) {
      const target = pinnedCode || activeCfg?.stationCode || '';
      if (!target) continue;
      if (onlyCode && target !== onlyCode.toUpperCase()) continue;
      const list = byCode.get(target) || [];
      list.push(res);
      byCode.set(target, list);
    }

    await runWithConcurrency(Array.from(byCode.entries()), 6, async ([code, clients]) => {
      const cfg = store.stations.find((s) => s.stationCode === code.toUpperCase());
      if (!cfg) return;
      const state = await buildDisplayBoardState(cfg);
      const nextSig = buildBoardSignature(state);
      const normalizedCode = code.toUpperCase();
      if (onlyIfChanged && lastBroadcastSignatureByStation.get(normalizedCode) === nextSig) {
        return;
      }
      lastBroadcastSignatureByStation.set(normalizedCode, nextSig);
      const payload = `data: ${JSON.stringify(state)}\n\n`;
      for (const res of clients) {
        safeWriteSse(res, payload);
      }
    });
  } catch (err) {
    console.error('Failed to broadcast board state:', err);
  }
}

export function warmStationsBoards(limitConcurrency = 4) {
  const store = loadStationsStore();
  return runWithConcurrency(store.stations, limitConcurrency, (s) => buildDisplayBoardState(s));
}

export function startBoardBroadcastInterval() {
  // Keep 200+ SSE streams alive through NAT routers and proxies
  setInterval(() => {
    if (sseClients.size === 0) return;
    for (const res of sseClients.keys()) {
      safeWriteSse(res, ': ping\n\n');
    }
  }, 25_000);

  setInterval(() => {
    void broadcastBoardState(undefined, true);
  }, 120_000);

  // Keep station caches warm across all stations with bounded concurrency
  setInterval(() => {
    void warmStationsBoards(4);
  }, 180_000);
}
