import type { NextFunction, Request, Response } from 'express';
import { findDivisionById } from '../db/division.repo.js';
import { findUserById, toPublicUser } from '../db/user.repo.js';
import { verifyAuthToken } from '../services/auth.service.js';
import type { UserRecord, UserRole } from '../types/index.js';

declare global {
  namespace Express {
    interface Request {
      authUser?: UserRecord;
    }
  }
}

function extractToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    const match = cookieHeader
      .split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith('cgdb_token='));
    if (match) {
      return decodeURIComponent(match.slice('cgdb_token='.length));
    }
  }
  return null;
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = extractToken(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const payload = verifyAuthToken(token);
  if (!payload) {
    res.status(401).json({ error: 'Session expired or invalid token' });
    return;
  }

  const stored = await findUserById(payload.sub);
  if (!stored || !stored.isActive) {
    res.status(401).json({ error: 'User account not found or disabled' });
    return;
  }

  const user = toPublicUser(stored);
  if (user.divisionId && !user.divisionName) {
    const div = await findDivisionById(user.divisionId);
    if (div) {
      user.divisionCode = div.code;
      user.divisionName = div.name;
    }
  }

  req.authUser = user;
  next();
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = req.authUser;
    if (!user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!allowedRoles.includes(user.role)) {
      res.status(403).json({ error: 'Insufficient permissions for this action' });
      return;
    }
    next();
  };
}
