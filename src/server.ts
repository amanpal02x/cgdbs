import './config/env.js';
import { createApp } from './app.js';
import { ENV } from './config/env.js';
import { listDivisions } from './db/division.repo.js';
import { initDatabase } from './db/init.js';
import { isDatabaseReady } from './db/pool.js';
import { listUsers } from './db/user.repo.js';
import { hydrateRailkitCacheFromDb } from './services/railkit.service.js';
import { startBoardBroadcastInterval, warmStationsBoards } from './services/sse.service.js';
import { hydrateStationsStoreFromDb, loadStationsStore } from './services/station.service.js';

async function startServer() {
  await initDatabase();
  await hydrateStationsStoreFromDb();

  const app = createApp();
  const store = loadStationsStore();
  startBoardBroadcastInterval();

  app.listen(ENV.PORT, () => {
    console.log(
      `CoachGuide server listening on http://localhost:${ENV.PORT} (Stations: ${store.stations.length}, Storage: ${isDatabaseReady() ? 'PostgreSQL' : 'Local JSON'})`
    );
    // Hydrate RailKit cache, users, divisions, and initial boards without delaying HTTP readiness
    void hydrateRailkitCacheFromDb()
      .catch((err) => {
        console.error('Background RailKit DB cache hydration failed:', err);
      })
      .finally(() => {
        void Promise.allSettled([
          listUsers(),
          listDivisions(),
          warmStationsBoards(4),
        ]);
      });
  });
}

void startServer();
