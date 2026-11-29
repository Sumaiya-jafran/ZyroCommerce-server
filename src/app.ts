import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';

import type { Env } from './config/env.js';
import { RouteRegistry } from './http/route.js';
import type { Logger } from './lib/logger.js';
import { createErrorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createRequestLogger, REQUEST_ID_HEADER } from './middleware/request-logger.js';
import { healthRouter, type HealthDeps } from './modules/health/routes.js';

export interface AppDeps {
  env: Pick<Env, 'CORS_ORIGINS' | 'TRUST_PROXY_HOPS' | 'JSON_BODY_LIMIT'>;
  logger: Logger;
  health: HealthDeps;
  /** Mounts extra routers before the 404 handler. Used by tests; production passes nothing. */
  extraRoutes?: (app: Express, registry: RouteRegistry) => void;
}

export interface App {
  app: Express;
  registry: RouteRegistry;
}

export function createApp(deps: AppDeps): App {
  const app = express();
  const registry = new RouteRegistry();

  app.disable('x-powered-by');
  app.set('trust proxy', deps.env.TRUST_PROXY_HOPS);

  app.use(createRequestLogger(deps.logger));
  app.use(helmet());
  app.use(
    cors({
      origin: deps.env.CORS_ORIGINS,
      credentials: true,
      exposedHeaders: [REQUEST_ID_HEADER],
      maxAge: 600,
    }),
  );
  app.use(express.json({ limit: deps.env.JSON_BODY_LIMIT, strict: true }));

  app.use(healthRouter(registry, '/', deps.health));
  deps.extraRoutes?.(app, registry);

  app.use(notFoundHandler);
  app.use(createErrorHandler(deps.logger));

  return { app, registry };
}
