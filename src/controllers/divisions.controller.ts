import type { Request, Response } from 'express';
import { HttpError } from '../services/auth.service.js';
import {
  createDivision,
  listDivisionsForActor,
  removeDivision,
  updateDivision,
} from '../services/division.service.js';

export async function handleListDivisions(req: Request, res: Response) {
  try {
    const divisions = await listDivisionsForActor(req.authUser!);
    res.json({ divisions });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to fetch divisions' });
  }
}

export async function handleCreateDivision(req: Request, res: Response) {
  try {
    const { code, name, zoneCode } = req.body as {
      code?: string;
      name?: string;
      zoneCode?: string;
    };
    const division = await createDivision({
      code: code || '',
      name: name || '',
      zoneCode,
    });
    res.status(201).json({ division });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create division' });
  }
}

export async function handleUpdateDivision(req: Request, res: Response) {
  try {
    const division = await updateDivision(String(req.params.id), req.body || {});
    res.json({ division });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to update division' });
  }
}

export async function handleDeleteDivision(req: Request, res: Response) {
  try {
    await removeDivision(String(req.params.id));
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to delete division' });
  }
}
