import { ENV } from '../config/env.js';
import { createPoolFromUrl, setPoolInstance } from './pool.js';
import { SCHEMA_SQL } from './schema.js';

export async function initDatabase(): Promise<boolean> {
  if (!ENV.DATABASE_URL) {
    return false;
  }

  try {
    const nextPool = createPoolFromUrl(ENV.DATABASE_URL);
    await nextPool.query(SCHEMA_SQL);
    setPoolInstance(nextPool, true);
    console.log('Connected to Supabase PostgreSQL database.');
    return true;
  } catch (err) {
    console.error('Failed to connect to Supabase PostgreSQL, falling back to local files:', err);
    setPoolInstance(null, false);
    return false;
  }
}
