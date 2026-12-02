import type { Request, Response } from 'express';
import { HttpError } from '../services/auth.service.js';
import {
  createManagedUser,
  deleteManagedUser,
  listUsersForActor,
  updateManagedUser,
} from '../services/user.service.js';
import type { UserRole } from '../types/index.js';

export async function handleListUsers(req: Request, res: Response) {
  try {
    const users = await listUsersForActor(req.authUser!);
    res.json({ users });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to list users' });
  }
}

export async function handleCreateUser(req: Request, res: Response) {
  try {
    const body = req.body as {
      name?: string;
      email?: string;
      password?: string;
      role?: UserRole;
      divisionId?: string | null;
      stationCode?: string | null;
    };
    const user = await createManagedUser(req.authUser!, {
      name: body.name || '',
      email: body.email || '',
      password: body.password || '',
      role: body.role as UserRole,
      divisionId: body.divisionId ?? null,
      stationCode: body.stationCode ?? null,
    });
    res.status(201).json({ user });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create user' });
  }
}

export async function handleUpdateUser(req: Request, res: Response) {
  try {
    const user = await updateManagedUser(req.authUser!, String(req.params.id), req.body || {});
    res.json({ user });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to update user' });
  }
}

export async function handleDeleteUser(req: Request, res: Response) {
  try {
    await deleteManagedUser(req.authUser!, String(req.params.id));
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to delete user' });
  }
}
