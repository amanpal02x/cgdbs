import crypto from 'node:crypto';
import { ENV } from '../config/env.js';
import { findDivisionById } from '../db/division.repo.js';
import {
  findUserByEmail,
  findUserById,
  toPublicUser,
  updateUserRecord,
} from '../db/user.repo.js';
import type { AuthTokenPayload, UserRecord } from '../types/index.js';

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function hashPassword(plain: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(plain, salt, 64, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `scrypt:${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(plain: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexKey] = parts;
  const expected = Buffer.from(hexKey, 'hex');
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(plain, salt, expected.length, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): string {
  const padLen = (4 - (input.length % 4)) % 4;
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  return Buffer.from(b64, 'base64').toString('utf-8');
}

export function signAuthToken(user: UserRecord): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload: AuthTokenPayload = {
    sub: user.id,
    role: user.role,
    divisionId: user.divisionId,
    stationCode: user.stationCode,
    iat: nowSec,
    exp: nowSec + ENV.JWT_TTL_SECONDS,
  };
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto
    .createHmac('sha256', ENV.JWT_SECRET)
    .update(signingInput)
    .digest();
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

export function verifyAuthToken(token: string): AuthTokenPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    const signingInput = `${headerB64}.${payloadB64}`;
    const expectedSig = base64UrlEncode(
      crypto.createHmac('sha256', ENV.JWT_SECRET).update(signingInput).digest()
    );
    const a = Buffer.from(sigB64);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }
    const decoded = JSON.parse(base64UrlDecode(payloadB64)) as AuthTokenPayload;
    if (!decoded?.sub || !decoded?.exp) return null;
    if (Math.floor(Date.now() / 1000) >= decoded.exp) return null;
    return decoded;
  } catch {
    return null;
  }
}

export async function loginUser(
  email: string,
  password: string
): Promise<{ token: string; user: UserRecord }> {
  const cleanEmail = (email || '').trim().toLowerCase();
  if (!cleanEmail || !password) {
    throw new HttpError(400, 'Email and password are required');
  }

  const stored = await findUserByEmail(cleanEmail);
  if (!stored) {
    throw new HttpError(401, 'Invalid email or password');
  }
  if (!stored.isActive) {
    throw new HttpError(403, 'Account is disabled. Contact your administrator.');
  }

  const valid = await verifyPassword(password, stored.passwordHash);
  if (!valid) {
    throw new HttpError(401, 'Invalid email or password');
  }

  const publicUser = toPublicUser(stored);
  if (publicUser.divisionId && !publicUser.divisionName) {
    const div = await findDivisionById(publicUser.divisionId);
    if (div) {
      publicUser.divisionCode = div.code;
      publicUser.divisionName = div.name;
    }
  }
  return {
    token: signAuthToken(publicUser),
    user: publicUser,
  };
}

export async function changeOwnPassword(
  userId: string,
  currentPassword: string,
  newPassword: string
): Promise<void> {
  if (!currentPassword || !newPassword || newPassword.length < 8) {
    throw new HttpError(400, 'New password must be at least 8 characters');
  }
  const stored = await findUserById(userId);
  if (!stored) {
    throw new HttpError(404, 'User not found');
  }
  const ok = await verifyPassword(currentPassword, stored.passwordHash);
  if (!ok) {
    throw new HttpError(401, 'Current password is incorrect');
  }
  const nextHash = await hashPassword(newPassword);
  await updateUserRecord(userId, { passwordHash: nextHash });
}
