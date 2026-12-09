import { Router } from 'express';
import {
  handleActivateStation,
  handleAddPlatform,
  handleCreateStation,
  handleDeletePlatform,
  handleDeleteStation,
  handleDiscoverDivisionStations,
  handleGetConfig,
  handleGetStationDetail,
  handleListStations,
  handleReloadStationScreens,
  handleSearchStations,
  handleSyncStationTrains,
  handleToggleCoachGuidance,
  handleToggleDisplayPower,
  handleUpdateConfig,
} from '../controllers/stations.controller.js';
import { handleStationLookup, handleStationTimetable } from '../controllers/board.controller.js';
import { requireAuth, requireRole } from '../middleware/auth.middleware.js';

export const stationsRouter = Router();

stationsRouter.get('/stations/search', requireAuth, handleSearchStations);
stationsRouter.get(
  '/stations/division-discover',
  requireAuth,
  requireRole('SUPER_ADMIN', 'DIVISIONAL_ADMIN'),
  handleDiscoverDivisionStations
);
stationsRouter.get('/stations', requireAuth, handleListStations);
stationsRouter.get('/stations/:code', requireAuth, handleGetStationDetail);
stationsRouter.post(
  '/stations',
  requireAuth,
  requireRole('SUPER_ADMIN', 'DIVISIONAL_ADMIN'),
  handleCreateStation
);
stationsRouter.post('/stations/:code/sync-trains', requireAuth, handleSyncStationTrains);
stationsRouter.post('/stations/:code/activate', requireAuth, handleActivateStation);
stationsRouter.post('/stations/:code/display-power', requireAuth, handleToggleDisplayPower);
stationsRouter.post('/stations/:code/coach-guidance', requireAuth, handleToggleCoachGuidance);
stationsRouter.post(
  '/stations/:code/reload-screens',
  requireAuth,
  requireRole('SUPER_ADMIN'),
  handleReloadStationScreens
);
stationsRouter.delete(
  '/stations/:code',
  requireAuth,
  requireRole('SUPER_ADMIN', 'DIVISIONAL_ADMIN'),
  handleDeleteStation
);

stationsRouter.get('/config', requireAuth, handleGetConfig);
stationsRouter.put('/config', requireAuth, handleUpdateConfig);
stationsRouter.post('/config/platform', requireAuth, handleAddPlatform);
stationsRouter.delete('/config/platform/:platformNo', requireAuth, handleDeletePlatform);

stationsRouter.get('/station/lookup/:code', requireAuth, handleStationLookup);
stationsRouter.get('/station/timetable', requireAuth, handleStationTimetable);
