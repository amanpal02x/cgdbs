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

    await Promise.all(
      Array.from(byCode.entries()).map(async ([code, clients]) => {
        const cfg = store.stations.find((s) => s.stationCode === code.toUpperCase());
        if (!cfg) return;
        const state = await buildDisplayBoardState(cfg);
        const payload = `data: ${JSON.stringify(state)}\n\n`;
        for (const res of clients) {
          res.write(payload);
        }
      })
    );
  } catch (err) {
    console.error('Failed to broadcast board state:', err);
  }
}

export function startBoardBroadcastInterval() {
  setInterval(() => {
    void broadcastBoardState();
  }, 120_000);

  // Keep station caches warm in background even without active SSE connections
  setInterval(() => {
    const store = loadStationsStore();
    void Promise.allSettled(
      store.stations.slice(0, 6).map((s) => buildDisplayBoardState(s))
    );
  }, 180_000);
}
