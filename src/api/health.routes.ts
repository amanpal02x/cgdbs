import { Router } from 'express';
import { isDatabaseReady } from '../db/pool.js';
import { getApiHealth } from '../services/railkit.service.js';
import { loadStationConfig } from '../services/station.service.js';

export const healthRouter = Router();

healthRouter.get('/health', (_req, res) => {
  res.json({
    ok: true,
    database: isDatabaseReady() ? 'SUPABASE_POSTGRES' : 'LOCAL_FILE',
    apiHealth: getApiHealth(),
    stationCode: loadStationConfig()?.stationCode || null,
  });
});
