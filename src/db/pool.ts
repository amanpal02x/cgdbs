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

function shouldUseSsl(connStr: string): boolean {
  const override = (process.env.DATABASE_SSL || '').trim().toLowerCase();
  if (override === 'true' || override === '1') return true;
  if (override === 'false' || override === '0') return false;
  if (/sslmode=(?:require|verify-ca|verify-full)/i.test(connStr)) return true;
  if (/sslmode=disable/i.test(connStr)) return false;

  try {
    const parsed = new URL(connStr);
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === 'postgres' || host === 'db') {
      return false;
    }
  } catch {
    // Fallback to checking common cloud hostnames
  }
  return /supabase|neon|render|amazonaws|rds\.|cloudsql/i.test(connStr);
}

export function createPoolFromUrl(connStr: string): pg.Pool {
  // Strip query params node-postgres handles via ssl config
  const sanitizedUrl = connStr
    .replace(/([?&])channel_binding=[^&]*(&?)/gi, (_m, sep, trail) =>
      sep === '?' && trail ? '?' : ''
    )
    .replace(/[?&]$/, '');

  const nextPool = new Pool({
    connectionString: sanitizedUrl,
    ...(shouldUseSsl(connStr) ? { ssl: { rejectUnauthorized: false } } : {}),
    max: 15,
    idleTimeoutMillis: 10 * 60_000,
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
  nextPool.on('error', (err) => {
    console.error('PostgreSQL pool idle error:', err.message);
  });
  return nextPool;
}

export function setPoolInstance(nextPool: pg.Pool | null, ready: boolean) {
  pool = nextPool;
  dbReady = ready;
}
