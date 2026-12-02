import cors from 'cors';
import express from 'express';
import { apiRouter } from './api/index.js';
import { ENV } from './config/env.js';

export function createApp() {
  const app = express();

  const corsOrigins = ENV.CORS_ORIGIN
    ? ENV.CORS_ORIGIN.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : true;

  app.use(cors({ origin: corsOrigins, credentials: true }));
  app.use(express.json());

  app.use('/api', apiRouter);

  return app;
}
