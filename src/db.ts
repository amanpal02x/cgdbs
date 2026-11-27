import pg from 'pg';
import type { StationsStore } from './config.js';
import type { StationConfig } from './types.js';

const { Pool } = pg;

let pool: pg.Pool | null = null;
let dbReady = false;

export function isDatabaseEnabled(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

export function isDatabaseReady(): boolean {
  return dbReady;
}

export async function initDatabase(): Promise<boolean> {
  const connStr = process.env.DATABASE_URL?.trim();
  if (!connStr) {
    return false;
  }

  try {
    // Strip channel_binding query param if present as node-postgres handles SSL directly
    const sanitizedUrl = connStr
      .replace(/([?&])channel_binding=[^&]*(&?)/gi, (_m, sep, trail) =>
        sep === '?' && trail ? '?' : ''
      )
      .replace(/[?&]$/, '');

    pool = new Pool({
      connectionString: sanitizedUrl,
      ssl: { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });

    await pool.query(`
      CREATE TABLE IF NOT EXISTS stations_config (
        station_code TEXT PRIMARY KEY,
        is_active BOOLEAN NOT NULL DEFAULT FALSE,
        config_json JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS railkit_cache (
        cache_key TEXT PRIMARY KEY,
        payload_json JSONB NOT NULL,
        saved_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL
      );
    `);

    dbReady = true;
    console.log('Connected to Neon PostgreSQL database.');
    return true;
  } catch (err) {
    console.error('Failed to connect to PostgreSQL, falling back to local files:', err);
    pool = null;
    dbReady = false;
    return false;
  }
}

export async function loadStationsFromDb(): Promise<StationsStore | null> {
  if (!pool || !dbReady) return null;
  const res = await pool.query<{
    station_code: string;
    is_active: boolean;
    config_json: StationConfig;
  }>('SELECT station_code, is_active, config_json FROM stations_config ORDER BY station_code ASC');

  if (res.rows.length === 0) return null;
  const stations = res.rows.map((r) => r.config_json);
  const active = res.rows.find((r) => r.is_active)?.station_code || stations[0].stationCode;
  return { activeStationCode: active, stations };
}

export async function saveStationsToDb(store: StationsStore): Promise<void> {
  if (!pool || !dbReady) return;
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
        `INSERT INTO stations_config (station_code, is_active, config_json, updated_at)
         VALUES ($1, $2, $3::jsonb, NOW())
         ON CONFLICT (station_code) DO UPDATE
         SET is_active = EXCLUDED.is_active,
             config_json = EXCLUDED.config_json,
             updated_at = NOW()`,
        [stn.stationCode, stn.stationCode === store.activeStationCode, JSON.stringify(stn)]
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

export interface DbCacheRow {
  key: string;
  value: unknown;
  savedAt: number;
  expiresAt: number;
}

export async function loadRailkitCacheFromDb(): Promise<DbCacheRow[]> {
  if (!pool || !dbReady) return [];
  const res = await pool.query<{
    cache_key: string;
    payload_json: unknown;
    saved_at: string;
    expires_at: string;
  }>('SELECT cache_key, payload_json, saved_at, expires_at FROM railkit_cache');

  return res.rows.map((r) => ({
    key: r.cache_key,
    value: r.payload_json,
    savedAt: Number(r.saved_at),
    expiresAt: Number(r.expires_at),
  }));
}

export async function upsertRailkitCacheEntry(
  key: string,
  value: unknown,
  savedAt: number,
  expiresAt: number
): Promise<void> {
  if (!pool || !dbReady) return;
  try {
    await pool.query(
      `INSERT INTO railkit_cache (cache_key, payload_json, saved_at, expires_at)
       VALUES ($1, $2::jsonb, $3, $4)
       ON CONFLICT (cache_key) DO UPDATE
       SET payload_json = EXCLUDED.payload_json,
           saved_at = EXCLUDED.saved_at,
           expires_at = EXCLUDED.expires_at`,
      [key, JSON.stringify(value), savedAt, expiresAt]
    );
  } catch (err) {
    console.error('Failed to persist RailKit cache entry to PostgreSQL:', err);
  }
}

export async function deleteRailkitCacheEntries(liveOnly: boolean): Promise<void> {
  if (!pool || !dbReady) return;
  try {
    if (liveOnly) {
      await pool.query("DELETE FROM railkit_cache WHERE cache_key LIKE 'live:%'");
    } else {
      await pool.query('TRUNCATE TABLE railkit_cache');
    }
  } catch (err) {
    console.error('Failed to clear RailKit cache in PostgreSQL:', err);
  }
}
