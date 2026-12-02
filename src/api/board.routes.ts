import { Router } from 'express';
import {
  handleBoardStream,
  handleDashboardSummary,
  handleGetBoard,
  handleRefreshRailkit,
  handleSetRailkitKey,
} from '../controllers/board.controller.js';
import { requireAuth, requireRole } from '../middleware/auth.middleware.js';

export const boardRouter = Router();

// Public kiosk display endpoints (station LED displays require NO login)
boardRouter.get('/board', handleGetBoard);
boardRouter.get('/board/stream', handleBoardStream);

// Authenticated admin dashboard & RailKit management endpoints
boardRouter.get('/dashboard/summary', requireAuth, handleDashboardSummary);
boardRouter.post('/railkit/key', requireAuth, requireRole('SUPER_ADMIN'), handleSetRailkitKey);
boardRouter.post('/railkit/refresh', requireAuth, handleRefreshRailkit);
