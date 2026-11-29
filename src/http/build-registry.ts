import { createApp } from '../app.js';
import { createLogger } from '../lib/logger.js';
import type { RouteRegistry } from './route.js';

/** Builds the app with inert dependencies, only to read its route registry (OpenAPI generation). */
export function buildRegistry(): RouteRegistry {
  const { registry } = createApp({
    env: { CORS_ORIGINS: [], TRUST_PROXY_HOPS: 0, JSON_BODY_LIMIT: '100kb' },
    logger: createLogger({ level: 'silent' }),
    health: { version: '0.0.0', checkDatabase: () => Promise.resolve(true) },
  });
  return registry;
}
