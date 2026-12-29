import { Router } from 'express';
import { authRouter } from './auth.routes.js';
import { boardRouter } from './board.routes.js';
import { divisionsRouter } from './divisions.routes.js';
import { healthRouter } from './health.routes.js';
import { quickLaunchRouter } from './quick-launch.routes.js';
import { stationsRouter } from './stations.routes.js';
import { usersRouter } from './users.routes.js';

export const apiRouter = Router();

apiRouter.use(healthRouter);
apiRouter.use('/auth', authRouter);
apiRouter.use('/users', usersRouter);
apiRouter.use('/divisions', divisionsRouter);
apiRouter.use(quickLaunchRouter);
apiRouter.use(stationsRouter);
apiRouter.use(boardRouter);
