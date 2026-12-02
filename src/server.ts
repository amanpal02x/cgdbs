import './config/env.js';
import { createApp } from './app.js';
import { ENV } from './config/env.js';
import { listDivisions } from './db/division.repo.js';
import { initDatabase } from './db/init.js';
import { isDatabaseReady } from './db/pool.js';
import { listUsers } from './db/user.repo.js';
import { hydrateRailkitCacheFromDb } from './services/railkit.service.js';
import { buildDisplayBoardState } from './services/scheduler.service.js';
import { startBoardBroadcastInterval } from './services/sse.service.js';
import { hydrateStationsStoreFromDb, loadStationsStore } from './services/station.service.js';

async function startServer() {
  await initDatabase();
  await Promise.all([
    hydrateStationsStoreFromDb(),
    hydrateRailkitCacheFromDb(),
  ]);

  const app = createApp();
  const store = loadStationsStore();
  startBoardBroadcastInterval();

  app.listen(ENV.PORT, () => {
    console.log(
      `CoachGuide server listening on http://localhost:${ENV.PORT} (Stations: ${store.stations.length}, Storage: ${isDatabaseReady() ? 'Supabase PostgreSQL' : 'Local JSON'})`
    );
    // Warm up users, divisions, and initial board snapshots in the background
    void Promise.allSettled([
      listUsers(),
      listDivisions(),
      ...store.stations.map((station) => buildDisplayBoardState(station)),
    ]);
  });
}

void startServer();
