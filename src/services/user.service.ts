import { findDivisionById } from '../db/division.repo.js';
import {
  createUserRecord,
  deleteUserRecord,
  findUserByEmail,
  findUserById,
  listUsers,
  updateUserRecord,
} from '../db/user.repo.js';
import type { UserRecord, UserRole } from '../types/index.js';
import { HttpError, hashPassword } from './auth.service.js';
import { canActorAccessStation, loadStationsStore } from './station.service.js';

export async function listUsersForActor(actor: UserRecord): Promise<UserRecord[]> {
  if (actor.role === 'SUPER_ADMIN') {
    // Super Admin sees Divisional Admins & Station Admins (plus themselves/super admins if needed, never editable via HTTP)
    const users = await listUsers({ excludeRoles: ['SUPER_ADMIN'] });
    return enrichUserLabels(users);
  }
  if (actor.role === 'DIVISIONAL_ADMIN') {
    if (!actor.divisionId) return [];
    const users = await listUsers({
      divisionId: actor.divisionId,
      role: 'STATION_ADMIN',
    });
    return enrichUserLabels(users);
  }
  throw new HttpError(403, 'Station Admin cannot manage users');
}

async function enrichUserLabels(users: UserRecord[]): Promise<UserRecord[]> {
  const store = loadStationsStore();
  const stnMap = new Map(store.stations.map((s) => [s.stationCode, s.stationName]));
  const divCache = new Map<string, { code: string; name: string }>();

  const out: UserRecord[] = [];
  for (const u of users) {
    let divisionCode = u.divisionCode ?? null;
    let divisionName = u.divisionName ?? null;
    if (u.divisionId && !divisionName) {
      let cached = divCache.get(u.divisionId);
      if (!cached) {
        const div = await findDivisionById(u.divisionId);
        if (div) {
          cached = { code: div.code, name: div.name };
          divCache.set(u.divisionId, cached);
        }
      }
      if (cached) {
        divisionCode = cached.code;
        divisionName = cached.name;
      }
    }
    const stationName = u.stationName || (u.stationCode ? stnMap.get(u.stationCode) || null : null);
    out.push({ ...u, divisionCode, divisionName, stationName });
  }
  return out;
}

export interface CreateUserInput {
  name: string;
  email: string;
  password: string;
  role: UserRole;
  divisionId?: string | null;
  stationCode?: string | null;
}

export async function createManagedUser(
  actor: UserRecord,
  input: CreateUserInput
): Promise<UserRecord> {
  if (actor.role === 'STATION_ADMIN') {
    throw new HttpError(403, 'Station Admin is not allowed to create users');
  }

  // Strictly block creating SUPER_ADMIN through API or UI
  if ((input.role as string) === 'SUPER_ADMIN') {
    throw new HttpError(403, 'Super Admin accounts can only be created using the CLI script');
  }

  if (input.role !== 'DIVISIONAL_ADMIN' && input.role !== 'STATION_ADMIN') {
    throw new HttpError(400, 'Role must be DIVISIONAL_ADMIN or STATION_ADMIN');
  }

  const name = (input.name || '').trim();
  const email = (input.email || '').trim().toLowerCase();
  const password = input.password || '';

  if (!name) throw new HttpError(400, 'Name is required');
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, 'Valid email is required');
  }
  if (password.length < 8) {
    throw new HttpError(400, 'Password must be at least 8 characters');
  }

  const dup = await findUserByEmail(email);
  if (dup) {
    throw new HttpError(409, 'A user with this email already exists');
  }

  let targetDivisionId: string | null = null;
  let targetStationCode: string | null = null;

  if (input.role === 'DIVISIONAL_ADMIN') {
    if (actor.role !== 'SUPER_ADMIN') {
      throw new HttpError(403, 'Only Super Admin can create Divisional Admin accounts');
    }
    const divId = (input.divisionId || '').trim();
    if (!divId) {
      throw new HttpError(400, 'divisionId is required for a Divisional Admin');
    }
    const div = await findDivisionById(divId);
    if (!div) {
      throw new HttpError(404, 'Selected division not found');
    }
    targetDivisionId = div.id;
    targetStationCode = null;
  } else {
    // STATION_ADMIN
    const stnCode = (input.stationCode || '').trim().toUpperCase();
    if (!stnCode) {
      throw new HttpError(400, 'stationCode is required for a Station Admin');
    }
    const store = loadStationsStore();
    const stn = store.stations.find((s) => s.stationCode === stnCode);
    if (!stn) {
      throw new HttpError(404, `Station ${stnCode} not found`);
    }

    if (actor.role === 'DIVISIONAL_ADMIN') {
      if (!canActorAccessStation(actor, stn)) {
        throw new HttpError(403, `Station ${stnCode} does not belong to your division`);
      }
      targetDivisionId = actor.divisionId;
    } else {
      targetDivisionId = stn.divisionId || input.divisionId || null;
    }
    targetStationCode = stn.stationCode;
  }

  const passwordHash = await hashPassword(password);
  const created = await createUserRecord({
    name,
    email,
    passwordHash,
    role: input.role,
    divisionId: targetDivisionId,
    stationCode: targetStationCode,
    createdBy: actor.id,
    isActive: true,
  });

  const [enriched] = await enrichUserLabels([created]);
  return enriched;
}

export async function updateManagedUser(
  actor: UserRecord,
  targetId: string,
  patch: {
    name?: string;
    email?: string;
    password?: string;
    isActive?: boolean;
    role?: string;
    divisionId?: string | null;
    stationCode?: string | null;
  }
): Promise<UserRecord> {
  if (actor.role === 'STATION_ADMIN') {
    throw new HttpError(403, 'Not permitted');
  }
  if (patch.role === 'SUPER_ADMIN') {
    throw new HttpError(403, 'Cannot promote any user to Super Admin');
  }

  const target = await findUserById(targetId);
  if (!target) {
    throw new HttpError(404, 'User not found');
  }
  if (target.role === 'SUPER_ADMIN') {
    throw new HttpError(403, 'Super Admin accounts cannot be modified via HTTP API');
  }
  if (actor.role === 'DIVISIONAL_ADMIN') {
    if (target.role !== 'STATION_ADMIN' || target.divisionId !== actor.divisionId) {
      throw new HttpError(403, 'You can only manage Station Admins within your division');
    }
    if (patch.role && patch.role !== 'STATION_ADMIN') {
      throw new HttpError(403, 'Divisional Admin cannot change user role');
    }
  }

  let nextName: string | undefined;
  if (patch.name !== undefined) {
    nextName = patch.name.trim();
    if (!nextName) {
      throw new HttpError(400, 'Name is required');
    }
  }

  let nextEmail: string | undefined;
  if (patch.email !== undefined) {
    nextEmail = patch.email.trim().toLowerCase();
    if (!nextEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
      throw new HttpError(400, 'Valid email is required');
    }
    const dup = await findUserByEmail(nextEmail);
    if (dup && dup.id !== targetId) {
      throw new HttpError(409, 'A user with this email already exists');
    }
  }

  let passwordHash: string | undefined;
  if (patch.password !== undefined && patch.password !== '') {
    if (patch.password.length < 8) {
      throw new HttpError(400, 'Password must be at least 8 characters');
    }
    passwordHash = await hashPassword(patch.password);
  }

  let nextRole: UserRole = target.role;
  if (patch.role !== undefined && actor.role === 'SUPER_ADMIN') {
    if (patch.role !== 'DIVISIONAL_ADMIN' && patch.role !== 'STATION_ADMIN') {
      throw new HttpError(400, 'Role must be DIVISIONAL_ADMIN or STATION_ADMIN');
    }
    nextRole = patch.role;
  }

  let nextDivisionId: string | null | undefined = undefined;
  let nextStationCode: string | null | undefined = undefined;

  const scopeTouched =
    patch.role !== undefined ||
    patch.divisionId !== undefined ||
    patch.stationCode !== undefined;

  if (scopeTouched) {
    if (nextRole === 'DIVISIONAL_ADMIN') {
      const divId = (patch.divisionId ?? target.divisionId ?? '').trim();
      if (!divId) {
        throw new HttpError(400, 'divisionId is required for a Divisional Admin');
      }
      const div = await findDivisionById(divId);
      if (!div) {
        throw new HttpError(404, 'Selected division not found');
      }
      nextDivisionId = div.id;
      nextStationCode = null;
    } else {
      const stnCode = (patch.stationCode ?? target.stationCode ?? '').trim().toUpperCase();
      if (!stnCode) {
        throw new HttpError(400, 'stationCode is required for a Station Admin');
      }
      const store = loadStationsStore();
      const stn = store.stations.find((s) => s.stationCode === stnCode);
      if (!stn) {
        throw new HttpError(404, `Station ${stnCode} not found`);
      }
      if (actor.role === 'DIVISIONAL_ADMIN') {
        if (!canActorAccessStation(actor, stn)) {
          throw new HttpError(403, `Station ${stnCode} does not belong to your division`);
        }
        nextDivisionId = actor.divisionId;
      } else {
        nextDivisionId = stn.divisionId || patch.divisionId || target.divisionId || null;
      }
      nextStationCode = stn.stationCode;
    }
  }

  const updated = await updateUserRecord(targetId, {
    name: nextName,
    email: nextEmail,
    passwordHash,
    role: scopeTouched ? nextRole : undefined,
    divisionId: nextDivisionId,
    stationCode: nextStationCode,
    isActive: patch.isActive,
  });
  if (!updated) throw new HttpError(404, 'User not found');
  const [enriched] = await enrichUserLabels([updated]);
  return enriched;
}

export async function deleteManagedUser(actor: UserRecord, targetId: string): Promise<void> {
  if (actor.role === 'STATION_ADMIN') {
    throw new HttpError(403, 'Not permitted');
  }
  const target = await findUserById(targetId);
  if (!target) {
    throw new HttpError(404, 'User not found');
  }
  if (target.role === 'SUPER_ADMIN') {
    throw new HttpError(403, 'Super Admin accounts cannot be deleted via HTTP API');
  }
  if (actor.role === 'DIVISIONAL_ADMIN') {
    if (target.role !== 'STATION_ADMIN' || target.divisionId !== actor.divisionId) {
      throw new HttpError(403, 'You can only delete Station Admins within your division');
    }
  }
  const ok = await deleteUserRecord(targetId);
  if (!ok) throw new HttpError(404, 'User not found');
}
