import type { Request, Response } from 'express';
import { changeOwnPassword, HttpError, loginUser } from '../services/auth.service.js';

export async function handleLogin(req: Request, res: Response) {
  try {
    const { email, password } = req.body as { email?: string; password?: string };
    const result = await loginUser(email || '', password || '');
    res.json(result);
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Login failed' });
  }
}

export function handleMe(req: Request, res: Response) {
  res.json({ user: req.authUser });
}

export function handleLogout(_req: Request, res: Response) {
  res.clearCookie('cgdb_token');
  res.json({ ok: true });
}

export async function handleChangePassword(req: Request, res: Response) {
  try {
    const user = req.authUser!;
    const { currentPassword, newPassword } = req.body as {
      currentPassword?: string;
      newPassword?: string;
    };
    await changeOwnPassword(user.id, currentPassword || '', newPassword || '');
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to update password' });
  }
}
