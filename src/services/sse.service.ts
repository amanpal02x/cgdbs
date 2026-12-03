import type { Response } from 'express';
import { registerCacheUpdateListener } from './railkit.service.js';
import { buildDisplayBoardState, invalidateBoardStateCache } from './scheduler.service.js';
import { loadStationConfig, loadStationsStore } from './station.service.js';

const sseClients = new Map<Response, string | null>();
let swrBroadcastTimer: NodeJS.Timeout | null = null;
const pendingBroadcastCodes = new Set<string>();
let broadcastAllPending = false;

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
        void broadcastBoardState();
      } else {
        for (const c of codes) {
          void broadcastBoardState(c);
        }
      }
    }, 500);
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

export async function broadcastBoardState(onlyCode?: string) {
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
    void broadcastBoardState();
  }, 120_000);

  // Keep station caches warm across all stations with bounded concurrency
  setInterval(() => {
    void warmStationsBoards(4);
  }, 180_000);
}
