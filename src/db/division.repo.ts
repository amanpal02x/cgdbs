import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config/env.js';
import type { DivisionRecord } from '../types/index.js';
import { getPool, isDatabaseReady } from './pool.js';
import { invalidateUserCache } from './user.repo.js';

const DIVISIONS_FILE = path.join(DATA_DIR, 'divisions.runtime.json');
const DIVISION_CACHE_TTL_MS = 5 * 60_000;
const DIVISION_STALE_MAX_MS = 24 * 60 * 60_000;
let divisionsCache: { value: DivisionRecord[]; expiresAt: number; savedAt: number } | null = null;
let divisionsInflight: Promise<DivisionRecord[]> | null = null;

export function invalidateDivisionCache() {
  divisionsCache = null;
  invalidateUserCache();
}

function readLocalDivisions(): DivisionRecord[] {
  try {
    if (!fs.existsSync(DIVISIONS_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(DIVISIONS_FILE, 'utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalDivisions(list: DivisionRecord[]) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DIVISIONS_FILE, JSON.stringify(list, null, 2), 'utf-8');
  } catch {
    // Non-fatal
  }
}

function mapRow(r: any): DivisionRecord {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    zoneCode: r.zone_code,
    stationCount: r.station_count !== undefined ? Number(r.station_count) : undefined,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

function refreshDivisions(): Promise<DivisionRecord[]> {
  if (divisionsInflight) {
    return divisionsInflight;
  }

  divisionsInflight = (async () => {
    const pool = getPool();
    let list: DivisionRecord[];
    if (pool && isDatabaseReady()) {
      const res = await pool.query(
        `SELECT d.*, COUNT(s.station_code)::int AS station_count
         FROM divisions d
         LEFT JOIN stations_config s ON s.division_id = d.id
         GROUP BY d.id
         ORDER BY d.code ASC`
      );
      list = res.rows.map(mapRow);
    } else {
      list = readLocalDivisions().sort((a, b) => a.code.localeCompare(b.code));
    }
    const now = Date.now();
    divisionsCache = { value: list, expiresAt: now + DIVISION_CACHE_TTL_MS, savedAt: now };
    return list;
  })().finally(() => {
    divisionsInflight = null;
  });

  return divisionsInflight;
}

export async function listDivisions(): Promise<DivisionRecord[]> {
  const now = Date.now();
  if (divisionsCache) {
    if (divisionsCache.expiresAt > now) {
      return divisionsCache.value.map((d) => ({ ...d }));
    }
    if (divisionsCache.savedAt + DIVISION_STALE_MAX_MS > now) {
      void refreshDivisions().catch(() => null);
      return divisionsCache.value.map((d) => ({ ...d }));
    }
  }

  const result = await refreshDivisions();
  return result.map((d) => ({ ...d }));
}

export async function findDivisionById(id: string): Promise<DivisionRecord | null> {
  const all = await listDivisions();
  return all.find((d) => d.id === id) || null;
}

export async function findDivisionByCode(code: string): Promise<DivisionRecord | null> {
  const clean = code.trim().toUpperCase();
  const all = await listDivisions();
  return all.find((d) => d.code.toUpperCase() === clean) || null;
}

export async function createDivisionRecord(input: {
  code: string;
  name: string;
  zoneCode?: string;
}): Promise<DivisionRecord> {
  const code = input.code.trim().toUpperCase();
  const name = input.name.trim();
  const zoneCode = (input.zoneCode || '').trim().toUpperCase();

  const pool = getPool();
  if (pool && isDatabaseReady()) {
    const res = await pool.query(
      `INSERT INTO divisions (code, name, zone_code)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [code, name, zoneCode]
    );
    invalidateDivisionCache();
    return mapRow(res.rows[0]);
  }

  const list = readLocalDivisions();
  if (list.some((d) => d.code.toUpperCase() === code)) {
    throw new Error(`Division ${code} already exists`);
  }
  const now = new Date().toISOString();
  const record: DivisionRecord = {
    id: crypto.randomUUID(),
    code,
    name,
    zoneCode,
    stationCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  list.push(record);
  writeLocalDivisions(list);
  invalidateDivisionCache();
  return record;
}

export async function updateDivisionRecord(
  id: string,
  patch: { code?: string; name?: string; zoneCode?: string }
): Promise<DivisionRecord | null> {
  const pool = getPool();
  if (pool && isDatabaseReady()) {
    const existing = await findDivisionById(id);
    if (!existing) return null;
    const res = await pool.query(
      `UPDATE divisions
       SET code = $2, name = $3, zone_code = $4, updated_at = NOW()
       WHERE id = $1::uuid
       RETURNING *`,
      [
        id,
        (patch.code || existing.code).trim().toUpperCase(),
        (patch.name || existing.name).trim(),
        (patch.zoneCode || existing.zoneCode).trim().toUpperCase(),
      ]
    );
    invalidateDivisionCache();
    return res.rows[0] ? mapRow(res.rows[0]) : null;
  }

  const list = readLocalDivisions();
  const idx = list.findIndex((d) => d.id === id);
  if (idx === -1) return null;
  const updated: DivisionRecord = {
    ...list[idx],
    code: (patch.code || list[idx].code).trim().toUpperCase(),
    name: (patch.name || list[idx].name).trim(),
    zoneCode: (patch.zoneCode || list[idx].zoneCode).trim().toUpperCase(),
    updatedAt: new Date().toISOString(),
  };
  list[idx] = updated;
  writeLocalDivisions(list);
  invalidateDivisionCache();
  return updated;
}

export async function deleteDivisionRecord(id: string): Promise<boolean> {
  const pool = getPool();
  if (pool && isDatabaseReady()) {
    const res = await pool.query('DELETE FROM divisions WHERE id = $1::uuid', [id]);
    invalidateDivisionCache();
    return (res.rowCount ?? 0) > 0;
  }

  const list = readLocalDivisions();
  const next = list.filter((d) => d.id !== id);
  if (next.length === list.length) return false;
  writeLocalDivisions(next);
  invalidateDivisionCache();
  return true;
}
