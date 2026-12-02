import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config/env.js';
import type { UserRecord, UserRole } from '../types/index.js';
import { getPool, isDatabaseReady } from './pool.js';

export interface StoredUserRecord extends UserRecord {
  passwordHash: string;
}

const USERS_FILE = path.join(DATA_DIR, 'users.runtime.json');
const USER_CACHE_TTL_MS = 5 * 60_000;
const USER_STALE_MAX_MS = 24 * 60 * 60_000;
const userByIdCache = new Map<string, { value: StoredUserRecord | null; expiresAt: number }>();
let usersListCache: { value: StoredUserRecord[]; expiresAt: number; savedAt: number } | null = null;
let usersListInflight: Promise<StoredUserRecord[]> | null = null;

export function invalidateUserCache(userId?: string) {
  usersListCache = null;
  if (userId) {
    userByIdCache.delete(userId);
  } else {
    userByIdCache.clear();
  }
}

function readLocalUsers(): StoredUserRecord[] {
  try {
    if (!fs.existsSync(USERS_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(USERS_FILE, 'utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalUsers(users: StoredUserRecord[]) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf-8');
  } catch {
    // Non-fatal
  }
}

function mapUserRow(r: any): StoredUserRecord {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    passwordHash: r.password_hash,
    role: r.role as UserRole,
    divisionId: r.division_id || null,
    divisionCode: r.division_code || null,
    divisionName: r.division_name || null,
    stationCode: r.station_code || null,
    stationName: r.station_name || null,
    isActive: Boolean(r.is_active),
    createdBy: r.created_by || null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export function toPublicUser(user: StoredUserRecord): UserRecord {
  const { passwordHash: _ignored, ...safe } = user;
  return safe;
}

const USER_JOIN_SELECT = `
  SELECT u.*,
         d.code AS division_code,
         d.name AS division_name,
         s.config_json->>'stationName' AS station_name
  FROM users u
  LEFT JOIN divisions d ON d.id = u.division_id
  LEFT JOIN stations_config s ON s.station_code = u.station_code
`;

function refreshAllUsers(): Promise<StoredUserRecord[]> {
  if (usersListInflight) {
    return usersListInflight;
  }

  usersListInflight = (async () => {
    const pool = getPool();
    let list: StoredUserRecord[];
    if (pool && isDatabaseReady()) {
      const res = await pool.query(`${USER_JOIN_SELECT} ORDER BY u.created_at DESC`);
      list = res.rows.map(mapUserRow);
    } else {
      list = readLocalUsers();
    }
    const now = Date.now();
    const expiresAt = now + USER_CACHE_TTL_MS;
    usersListCache = { value: list, expiresAt, savedAt: now };
    for (const u of list) {
      userByIdCache.set(u.id, { value: u, expiresAt });
    }
    return list;
  })().finally(() => {
    usersListInflight = null;
  });

  return usersListInflight;
}

async function loadAllUsersCached(): Promise<StoredUserRecord[]> {
  const now = Date.now();
  if (usersListCache) {
    if (usersListCache.expiresAt > now) {
      return usersListCache.value;
    }
    if (usersListCache.savedAt + USER_STALE_MAX_MS > now) {
      void refreshAllUsers().catch(() => null);
      return usersListCache.value;
    }
  }
  return refreshAllUsers();
}

export async function findUserByEmail(email: string): Promise<StoredUserRecord | null> {
  const normalized = email.trim().toLowerCase();
  const list = await loadAllUsersCached();
  const found = list.find((u) => u.email.toLowerCase() === normalized) || null;
  return found ? { ...found } : null;
}

export async function findUserById(id: string): Promise<StoredUserRecord | null> {
  const now = Date.now();
  const cached = userByIdCache.get(id);
  if (cached && cached.expiresAt > now) {
    return cached.value ? { ...cached.value } : null;
  }

  const list = await loadAllUsersCached();
  const found = list.find((u) => u.id === id) || null;
  if (!found) {
    userByIdCache.set(id, { value: null, expiresAt: Date.now() + USER_CACHE_TTL_MS });
  }
  return found ? { ...found } : null;
}

export async function listUsers(filter?: {
  divisionId?: string;
  role?: UserRole;
  excludeRoles?: UserRole[];
}): Promise<UserRecord[]> {
  let list = await loadAllUsersCached();
  if (filter?.divisionId) {
    list = list.filter((u) => u.divisionId === filter.divisionId);
  }
  if (filter?.role) {
    list = list.filter((u) => u.role === filter.role);
  }
  if (filter?.excludeRoles?.length) {
    list = list.filter((u) => !filter.excludeRoles!.includes(u.role));
  }
  return list.map(toPublicUser);
}

export async function createUserRecord(input: {
  name: string;
  email: string;
  passwordHash: string;
  role: UserRole;
  divisionId: string | null;
  stationCode: string | null;
  createdBy: string | null;
  isActive?: boolean;
}): Promise<UserRecord> {
  const email = input.email.trim().toLowerCase();
  const name = input.name.trim();
  const isActive = input.isActive ?? true;

  const pool = getPool();
  if (pool && isDatabaseReady()) {
    const res = await pool.query(
      `INSERT INTO users (name, email, password_hash, role, division_id, station_code, is_active, created_by)
       VALUES ($1, $2, $3, $4, $5::uuid, $6, $7, $8::uuid)
       RETURNING id`,
      [
        name,
        email,
        input.passwordHash,
        input.role,
        input.divisionId,
        input.stationCode,
        isActive,
        input.createdBy,
      ]
    );
    const created = await pool.query(
      `${USER_JOIN_SELECT} WHERE u.id = $1::uuid`,
      [res.rows[0].id]
    );
    invalidateUserCache();
    if (!created.rows[0]) throw new Error('User created but could not be reloaded');
    return toPublicUser(mapUserRow(created.rows[0]));
  }

  const list = readLocalUsers();
  if (list.some((u) => u.email.toLowerCase() === email)) {
    throw new Error('A user with this email already exists');
  }
  const now = new Date().toISOString();
  const stored: StoredUserRecord = {
    id: crypto.randomUUID(),
    name,
    email,
    passwordHash: input.passwordHash,
    role: input.role,
    divisionId: input.divisionId,
    stationCode: input.stationCode,
    isActive,
    createdBy: input.createdBy,
    createdAt: now,
    updatedAt: now,
  };
  list.push(stored);
  writeLocalUsers(list);
  invalidateUserCache();
  return toPublicUser(stored);
}

export async function updateUserRecord(
  id: string,
  patch: {
    name?: string;
    email?: string;
    passwordHash?: string;
    role?: UserRole;
    divisionId?: string | null;
    stationCode?: string | null;
    isActive?: boolean;
  }
): Promise<UserRecord | null> {
  const pool = getPool();
  if (pool && isDatabaseReady()) {
    const existing = await findUserById(id);
    if (!existing) return null;
    await pool.query(
      `UPDATE users
       SET name = $2,
           email = $3,
           password_hash = $4,
           role = $5,
           division_id = $6::uuid,
           station_code = $7,
           is_active = $8,
           updated_at = NOW()
       WHERE id = $1::uuid`,
      [
        id,
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.email !== undefined ? patch.email.trim().toLowerCase() : existing.email,
        patch.passwordHash ?? existing.passwordHash,
        patch.role ?? existing.role,
        patch.divisionId !== undefined ? patch.divisionId : existing.divisionId,
        patch.stationCode !== undefined ? patch.stationCode : existing.stationCode,
        patch.isActive !== undefined ? patch.isActive : existing.isActive,
      ]
    );
    invalidateUserCache(id);
    const updated = await findUserById(id);
    return updated ? toPublicUser(updated) : null;
  }

  const list = readLocalUsers();
  const idx = list.findIndex((u) => u.id === id);
  if (idx === -1) return null;
  list[idx] = {
    ...list[idx],
    name: patch.name !== undefined ? patch.name.trim() : list[idx].name,
    email: patch.email !== undefined ? patch.email.trim().toLowerCase() : list[idx].email,
    passwordHash: patch.passwordHash ?? list[idx].passwordHash,
    role: patch.role ?? list[idx].role,
    divisionId: patch.divisionId !== undefined ? patch.divisionId : list[idx].divisionId,
    stationCode: patch.stationCode !== undefined ? patch.stationCode : list[idx].stationCode,
    isActive: patch.isActive !== undefined ? patch.isActive : list[idx].isActive,
    updatedAt: new Date().toISOString(),
  };
  writeLocalUsers(list);
  invalidateUserCache(id);
  return toPublicUser(list[idx]);
}

export async function deleteUserRecord(id: string): Promise<boolean> {
  const pool = getPool();
  if (pool && isDatabaseReady()) {
    const res = await pool.query('DELETE FROM users WHERE id = $1::uuid', [id]);
    invalidateUserCache(id);
    return (res.rowCount ?? 0) > 0;
  }

  const list = readLocalUsers();
  const next = list.filter((u) => u.id !== id);
  if (next.length === list.length) return false;
  writeLocalUsers(next);
  invalidateUserCache(id);
  return true;
}

export async function upsertSuperAdminRecord(input: {
  name: string;
  email: string;
  passwordHash: string;
}): Promise<UserRecord> {
  const email = input.email.trim().toLowerCase();
  const existing = await findUserByEmail(email);
  if (existing) {
    if (existing.role !== 'SUPER_ADMIN') {
      throw new Error(`Email ${email} already belongs to role ${existing.role}`);
    }
    const updated = await updateUserRecord(existing.id, {
      name: input.name,
      passwordHash: input.passwordHash,
      isActive: true,
    });
    if (!updated) throw new Error('Failed to update Super Admin');
    return updated;
  }

  return createUserRecord({
    name: input.name,
    email,
    passwordHash: input.passwordHash,
    role: 'SUPER_ADMIN',
    divisionId: null,
    stationCode: null,
    createdBy: null,
    isActive: true,
  });
}
