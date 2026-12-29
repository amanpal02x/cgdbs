import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = path.resolve(__dirname, '../..');
export const SERVER_ENV_PATH = path.join(SERVER_ROOT, '.env');
export const DATA_DIR = path.join(SERVER_ROOT, 'data');

if (fs.existsSync(SERVER_ENV_PATH)) {
  dotenv.config({ path: SERVER_ENV_PATH });
}

const DEFAULT_DEV_JWT_SECRET = 'cgdb-local-dev-secret-change-in-production';

if (!process.env.JWT_SECRET?.trim()) {
  console.warn('[auth] JWT_SECRET not set in server/.env; using local development fallback secret.');
}

export const ENV = {
  PORT: Number(process.env.PORT || 4000),
  DATABASE_URL: (process.env.DATABASE_URL || '').trim(),
  JWT_SECRET: (process.env.JWT_SECRET || DEFAULT_DEV_JWT_SECRET).trim(),
  JWT_TTL_SECONDS: Number(process.env.JWT_TTL_SECONDS || 7 * 24 * 60 * 60),
  CORS_ORIGIN: process.env.CORS_ORIGIN || '',
  RAILKIT_API_KEY: (process.env.RAILKIT_API_KEY || '').trim(),
  LOCAL_STATION_QUICK_LAUNCH: /^(true|1|yes)$/i.test(
    (process.env.LOCAL_STATION_QUICK_LAUNCH || '').trim()
  ),
};
