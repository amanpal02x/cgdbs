import {
  createDivisionRecord,
  deleteDivisionRecord,
  findDivisionByCode,
  findDivisionById,
  listDivisions,
  updateDivisionRecord,
} from '../db/division.repo.js';
import type { DivisionRecord, UserRecord } from '../types/index.js';
import { HttpError } from './auth.service.js';
import { loadStationsStore } from './station.service.js';

export async function listDivisionsForActor(actor: UserRecord): Promise<DivisionRecord[]> {
  const all = await listDivisions();
  const store = loadStationsStore();

  // Compute accurate station counts from current stations store too (supports offline JSON fallback)
  const countByDivId = new Map<string, number>();
  for (const stn of store.stations) {
    if (stn.divisionId) {
      countByDivId.set(stn.divisionId, (countByDivId.get(stn.divisionId) || 0) + 1);
    }
  }

  const enriched = all.map((d) => ({
    ...d,
    stationCount: countByDivId.get(d.id) ?? d.stationCount ?? 0,
  }));

  if (actor.role === 'SUPER_ADMIN') {
    return enriched;
  }
  if (actor.role === 'DIVISIONAL_ADMIN') {
    return enriched.filter((d) => d.id === actor.divisionId);
  }
  return enriched.filter((d) => d.id === actor.divisionId);
}

export async function createDivision(input: {
  code: string;
  name: string;
  zoneCode?: string;
}): Promise<DivisionRecord> {
  const code = (input.code || '').trim().toUpperCase();
  const name = (input.name || '').trim();
  if (!code || !/^[A-Z0-9]{1,10}$/.test(code)) {
    throw new HttpError(400, 'Division code must be 1-10 alphanumeric characters (e.g., R, BSP)');
  }
  if (!name) {
    throw new HttpError(400, 'Division name is required');
  }
  const dup = await findDivisionByCode(code);
  if (dup) {
    throw new HttpError(409, `Division ${code} already exists`);
  }
  const zoneCode = (input.zoneCode || '').trim().toUpperCase();
  if (!zoneCode) {
    throw new HttpError(400, 'Zone code is required');
  }
  return createDivisionRecord({ code, name, zoneCode });
}

export async function updateDivision(
  id: string,
  patch: { code?: string; name?: string; zoneCode?: string }
): Promise<DivisionRecord> {
  const existing = await findDivisionById(id);
  if (!existing) {
    throw new HttpError(404, 'Division not found');
  }
  if (patch.code) {
    const cleanCode = patch.code.trim().toUpperCase();
    if (!/^[A-Z0-9]{1,10}$/.test(cleanCode)) {
      throw new HttpError(400, 'Division code must be 1-10 alphanumeric characters');
    }
    const dup = await findDivisionByCode(cleanCode);
    if (dup && dup.id !== id) {
      throw new HttpError(409, `Division ${cleanCode} already exists`);
    }
  }
  const updated = await updateDivisionRecord(id, patch);
  if (!updated) throw new HttpError(404, 'Division not found');
  return updated;
}

export async function removeDivision(id: string): Promise<void> {
  const ok = await deleteDivisionRecord(id);
  if (!ok) {
    throw new HttpError(404, 'Division not found');
  }
}
