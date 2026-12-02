import { Router } from 'express';
import {
  handleCreateUser,
  handleDeleteUser,
  handleListUsers,
  handleUpdateUser,
} from '../controllers/users.controller.js';
import { requireAuth, requireRole } from '../middleware/auth.middleware.js';

export const usersRouter = Router();

usersRouter.use(requireAuth, requireRole('SUPER_ADMIN', 'DIVISIONAL_ADMIN'));

usersRouter.get('/', handleListUsers);
usersRouter.post('/', handleCreateUser);
usersRouter.patch('/:id', handleUpdateUser);
usersRouter.delete('/:id', handleDeleteUser);
