import { Router } from 'express';
import { z } from 'zod';

import { defineRoute, type RouteRegistry } from '../../http/route.js';
import { access } from '../auth/gate.js';

export interface HealthDeps {
  version: string;
  /** Resolves true when the database answers. Must not throw. */
  checkDatabase: () => Promise<boolean>;
}

export const HealthResponse = z.object({
  status: z.literal('ok'),
  service: z.literal('zyrocommerce-api'),
  version: z.string(),
});

export const ReadinessResponse = z.object({
  status: z.enum(['ready', 'not_ready']),
  checks: z.object({
    database: z.enum(['up', 'down']),
  }),
});

export function healthRouter(registry: RouteRegistry, mountPath: string, deps: HealthDeps): Router {
  const router = Router();

  defineRoute(
    router,
    registry,
    mountPath,
    {
      method: 'get',
      access: access.public,
      path: '/health',
      summary: 'Liveness check. Does not touch the database.',
      tags: ['system'],
      response: HealthResponse,
    },
    (): z.input<typeof HealthResponse> => ({
      status: 'ok',
      service: 'zyrocommerce-api',
      version: deps.version,
    }),
  );

  defineRoute(
    router,
    registry,
    mountPath,
    {
      method: 'get',
      access: access.public,
      path: '/ready',
      summary: 'Readiness check. Returns 503 when a dependency is down.',
      tags: ['system'],
      response: ReadinessResponse,
    },
    async (_input, { res }): Promise<z.input<typeof ReadinessResponse>> => {
      const databaseUp = await deps.checkDatabase();
      if (!databaseUp) res.status(503);
      return {
        status: databaseUp ? 'ready' : 'not_ready',
        checks: { database: databaseUp ? 'up' : 'down' },
      };
    },
  );

  return router;
}
