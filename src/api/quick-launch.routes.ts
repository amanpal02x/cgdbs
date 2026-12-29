import { Router } from 'express';
import {
  handleQuickLaunchStation,
  handleQuickLaunchStatus,
  handleQuickStationSearch,
} from '../controllers/quick-launch.controller.js';

export const quickLaunchRouter = Router();

// Public status & station quick-launch routes (active only when LOCAL_STATION_QUICK_LAUNCH=true)
quickLaunchRouter.get('/station/quick-status', handleQuickLaunchStatus);
quickLaunchRouter.get('/station/quick-search', handleQuickStationSearch);
quickLaunchRouter.post('/station/quick-launch', handleQuickLaunchStation);
