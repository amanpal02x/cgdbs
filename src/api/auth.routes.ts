import { Router } from 'express';
import {
  handleChangePassword,
  handleLogin,
  handleLogout,
  handleMe,
} from '../controllers/auth.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';

export const authRouter = Router();

authRouter.post('/login', handleLogin);
authRouter.post('/logout', handleLogout);
authRouter.get('/me', requireAuth, handleMe);
authRouter.post('/change-password', requireAuth, handleChangePassword);
