import type { StationConfig } from '../types/index.js';
import { getPool, isDatabaseReady } from './pool.js';

export interface StationsStore {
  activeStationCode: string;
  stations: StationConfig[];
}

export async function loadStationsFromDb(): Promise<StationsStore | null> {
  const pool = getPool();
  if (!pool || !isDatabaseReady()) return null;

  const res = await pool.query<{
    station_code: string;
    division_id: string | null;
    display_token: string | null;
    is_active: boolean;
    config_json: StationConfig;
  }>(
    'SELECT station_code, division_id, display_token, is_active, config_json FROM stations_config ORDER BY station_code ASC'
  );

  if (res.rows.length === 0) return null;
  const stations = res.rows.map((r) => ({
    ...r.config_json,
    divisionId: r.division_id ?? r.config_json.divisionId ?? null,
    displayToken: r.display_token ?? r.config_json.displayToken,
  }));
  const active = res.rows.find((r) => r.is_active)?.station_code || stations[0].stationCode;
  return { activeStationCode: active, stations };
}

export async function saveStationsToDb(store: StationsStore): Promise<void> {
  const pool = getPool();
  if (!pool || !isDatabaseReady()) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const codes = store.stations.map((s) => s.stationCode);
    if (codes.length > 0) {
      await client.query(
        'DELETE FROM stations_config WHERE NOT (station_code = ANY($1::text[]))',
        [codes]
      );
    }
    for (const stn of store.stations) {
      await client.query(
        `INSERT INTO stations_config (station_code, division_id, display_token, is_active, config_json, updated_at)
         VALUES ($1, $2::uuid, $3, $4, $5::jsonb, NOW())
         ON CONFLICT (station_code) DO UPDATE
         SET division_id = EXCLUDED.division_id,
             display_token = COALESCE(EXCLUDED.display_token, stations_config.display_token),
             is_active = EXCLUDED.is_active,
             config_json = EXCLUDED.config_json,
             updated_at = NOW()`,
        [
          stn.stationCode,
          stn.divisionId || null,
          stn.displayToken || null,
          stn.stationCode === store.activeStationCode,
          JSON.stringify(stn),
        ]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Failed to save stations to PostgreSQL:', err);
  } finally {
    client.release();
  }
}
