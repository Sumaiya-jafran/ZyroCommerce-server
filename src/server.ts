import { createApp } from './app.js';
import { createAuth, createCouriers, createMailer, createRateLimiter } from './bootstrap.js';
import { loadEnv } from './config/env.js';
import { createLogger } from './lib/logger.js';
import { createPrisma, isDatabaseUp } from './lib/prisma.js';
import { JobWorker } from './modules/jobs/worker.js';
import { LocalDiskStorage } from './modules/media/storage.js';
import { OrderLinkCodec } from './modules/orders/identifiers.js';
import { VERSION } from './version.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

function main(): void {
  const env = loadEnv();
  const logger = createLogger({ level: env.LOG_LEVEL });
  const prisma = createPrisma(env.DATABASE_URL);
  const rateLimits = createRateLimiter(env, logger);
  const auth = createAuth(env, {
    prisma,
    logger,
    mailer: createMailer(env),
    limiter: rateLimits.limiter,
  });

  const couriers = createCouriers(env);
  const { app } = createApp({
    couriers,
    env,
    logger,
    health: { version: VERSION, checkDatabase: () => isDatabaseUp(prisma) },
    auth,
    prisma,
    media: new LocalDiskStorage(
      env.UPLOAD_DIR,
      env.MEDIA_PUBLIC_URL ?? `${env.API_PUBLIC_URL}/media`,
    ),
  });

  const worker = env.RUN_WORKER_IN_API
    ? new JobWorker({
        prisma,
        mailer: auth.mailer,
        logger,
        links: new OrderLinkCodec(env.AUTH_SECRET),
        webOrigin: env.WEB_ORIGIN,
        couriers,
      })
    : null;
  worker?.start();

  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, env: env.NODE_ENV, version: VERSION }, 'API listening');
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down');
    const force = setTimeout(() => {
      logger.error('Shutdown timed out, exiting');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    force.unref();
    server.close(() => {
      Promise.resolve(worker?.stop())
        .then(() => Promise.all([prisma.$disconnect(), rateLimits.close()]))
        .catch((error: unknown) => {
          logger.error({ err: error }, 'Error while disconnecting from the database');
        })
        .finally(() => process.exit(0));
    });
  };

  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
}

try {
  main();
} catch (error: unknown) {
  // The logger may not exist yet (for example, invalid environment), so write a minimal line.
  const message = error instanceof Error ? error.message : 'Unknown start-up error';
  process.stderr.write(`Fatal: ${message}\n`);
  process.exit(1);
}
