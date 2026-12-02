import { Router } from 'express';
import {
  handleCreateDivision,
  handleDeleteDivision,
  handleListDivisions,
  handleUpdateDivision,
} from '../controllers/divisions.controller.js';
import { requireAuth, requireRole } from '../middleware/auth.middleware.js';

export const divisionsRouter = Router();

divisionsRouter.use(requireAuth);

divisionsRouter.get('/', handleListDivisions);
divisionsRouter.post('/', requireRole('SUPER_ADMIN'), handleCreateDivision);
divisionsRouter.patch('/:id', requireRole('SUPER_ADMIN'), handleUpdateDivision);
divisionsRouter.delete('/:id', requireRole('SUPER_ADMIN'), handleDeleteDivision);
