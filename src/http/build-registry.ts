import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApp } from '../app.js';
import { createLogger } from '../lib/logger.js';
import { createPrisma } from '../lib/prisma.js';
import { MemoryRateLimitStore, RateLimiter } from '../lib/rate-limit.js';
import { createAuthServices } from '../modules/auth/services.js';
import { MockCourier } from '../modules/courier/mock.js';
import { MemoryMailer } from '../modules/mail/mailer.js';
import { LocalDiskStorage } from '../modules/media/storage.js';
import type { RouteRegistry } from './route.js';

/**
 * Builds the app with inert dependencies, only to read its route registry (OpenAPI generation).
 * The Prisma client is never queried, so it does not connect.
 */
export function buildRegistry(): RouteRegistry {
  const logger = createLogger({ level: 'silent' });
  const prisma = createPrisma('postgresql://openapi:openapi@localhost:5432/unused');
  const auth = createAuthServices({
    prisma,
    mailer: new MemoryMailer(),
    limiter: new RateLimiter(new MemoryRateLimitStore(), logger),
    logger,
    google: null,
    config: {
      secret: 'openapi-generation-only-secret-0000000000',
      webOrigin: 'http://localhost:3000',
      apiPublicUrl: 'http://localhost:4000',
      secureCookies: false,
      adminTwoFactorRequired: true,
    },
  });
  const { registry } = createApp({
    env: { CORS_ORIGINS: [], TRUST_PROXY_HOPS: 0, JSON_BODY_LIMIT: '100kb' },
    logger,
    health: { version: '0.0.0', checkDatabase: () => Promise.resolve(true) },
    auth,
    prisma,
    // The test courier, so its development-only route is documented too.
    couriers: new Map([['MOCK', new MockCourier('openapi-generation-only-secret-0000000000')]]),
    // Never written to: the registry is only read for the OpenAPI document.
    media: new LocalDiskStorage(
      join(tmpdir(), 'zyrocommerce-openapi'),
      'http://localhost:4000/media',
    ),
  });
  return registry;
}
