import pg from 'pg';
import { ENV } from '../config/env.js';

const { Pool } = pg;

let pool: pg.Pool | null = null;
let dbReady = false;

export function isDatabaseEnabled(): boolean {
  return Boolean(ENV.DATABASE_URL);
}

export function isDatabaseReady(): boolean {
  return dbReady;
}

export function getPool(): pg.Pool | null {
  return pool;
}

export function createPoolFromUrl(connStr: string): pg.Pool {
  // Strip query params node-postgres handles via ssl config
  const sanitizedUrl = connStr
    .replace(/([?&])channel_binding=[^&]*(&?)/gi, (_m, sep, trail) =>
      sep === '?' && trail ? '?' : ''
    )
    .replace(/[?&]$/, '');

  return new Pool({
    connectionString: sanitizedUrl,
    ssl: { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 10 * 60_000,
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
}

export function setPoolInstance(nextPool: pg.Pool | null, ready: boolean) {
  pool = nextPool;
  dbReady = ready;
}
