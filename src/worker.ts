/**
 * The job worker process: order emails with retries, the 48-hour auto-cancel of unconfirmed COD
 * orders (A-19) and housekeeping. Run one or more next to the API (`npm run worker`), or set
 * RUN_WORKER_IN_API=true to run it inside the API process instead.
 */
import { createCouriers, createMailer } from './bootstrap.js';
import { loadEnv } from './config/env.js';
import { flushErrorTracking, initErrorTracking } from './lib/error-tracking.js';
import { createLogger } from './lib/logger.js';
import { createPrisma } from './lib/prisma.js';
import { JobWorker } from './modules/jobs/worker.js';
import { OrderLinkCodec } from './modules/orders/identifiers.js';
import { VERSION } from './version.js';

function main(): void {
  const env = loadEnv();
  initErrorTracking({
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV,
    release: VERSION,
  });
  const logger = createLogger({ level: env.LOG_LEVEL });
  const prisma = createPrisma(env.DATABASE_URL);
  const worker = new JobWorker({
    prisma,
    mailer: createMailer(env),
    logger,
    links: new OrderLinkCodec(env.AUTH_SECRET),
    webOrigin: env.WEB_ORIGIN,
    couriers: createCouriers(env),
  });
  worker.start();

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'Worker stopping');
    void worker
      .stop()
      .then(() => Promise.all([prisma.$disconnect(), flushErrorTracking()]))
      .finally(() => process.exit(0));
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
  const message = error instanceof Error ? error.message : 'Unknown start-up error';
  process.stderr.write(`Fatal: ${message}\n`);
  process.exit(1);
}
