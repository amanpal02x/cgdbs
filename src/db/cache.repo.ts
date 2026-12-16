import { getPool, isDatabaseReady } from './pool.js';

export interface DbCacheRow {
  key: string;
  value: unknown;
  savedAt: number;
  expiresAt: number;
}

export async function loadRailkitCacheFromDb(): Promise<DbCacheRow[]> {
  const pool = getPool();
  if (!pool || !isDatabaseReady()) return [];
  try {
    // Only hydrate still-reusable entries (skip expired ephemeral live/track blobs from past days)
    const minValidExpiresAt = Date.now() - 30 * 60 * 1000;
    const res = await pool.query<{
      cache_key: string;
      payload_json: unknown;
      saved_at: string;
      expires_at: string;
    }>(
      `SELECT cache_key, payload_json, saved_at, expires_at
       FROM railkit_cache
       WHERE expires_at > $1
          OR cache_key LIKE 'station:%'
          OR cache_key LIKE 'timetable:%'
          OR cache_key LIKE 'info:%'
          OR cache_key LIKE 'history-coaches:%'`,
      [minValidExpiresAt]
    );

    return res.rows.map((r) => ({
      key: r.cache_key,
      value: r.payload_json,
      savedAt: Number(r.saved_at),
      expiresAt: Number(r.expires_at),
    }));
  } catch (err) {
    console.error('Failed to load RailKit cache from PostgreSQL:', err);
    return [];
  }
}

export async function upsertRailkitCacheEntry(
  key: string,
  value: unknown,
  savedAt: number,
  expiresAt: number
): Promise<void> {
  const pool = getPool();
  if (!pool || !isDatabaseReady()) return;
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
  const pool = getPool();
  if (!pool || !isDatabaseReady()) return;
  try {
    if (liveOnly) {
      await pool.query("DELETE FROM railkit_cache WHERE cache_key LIKE 'live:%'");
    } else {
      await pool.query('DELETE FROM railkit_cache');
    }
  } catch (err) {
    console.error('Failed to clear RailKit cache in PostgreSQL:', err);
  }
}
