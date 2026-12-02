import { createHmac } from 'node:crypto';

import { S3Client } from '@aws-sdk/client-s3';
import { createClient, type RedisClientType } from 'redis';

import type { Env } from './config/env.js';
import type { Logger } from './lib/logger.js';
import type { PrismaClient } from './lib/prisma.js';
import { MemoryRateLimitStore, RateLimiter, RedisRateLimitStore } from './lib/rate-limit.js';
import { GoogleOAuthClient } from './modules/auth/google.js';
import { createAuthServices, type AuthServices } from './modules/auth/services.js';
import type { CourierAdapter, CourierRegistry } from './modules/courier/adapter.js';
import { MockCourier } from './modules/courier/mock.js';
import { SteadfastCourier } from './modules/courier/steadfast.js';
import { CloudinaryStorage } from './modules/media/cloudinary.js';
import { LocalDiskStorage, S3Storage, type ImageStorage } from './modules/media/storage.js';
import { MemoryMailer, ResendMailer, SmtpMailer, type Mailer } from './modules/mail/mailer.js';

export function createMailer(env: Env): Mailer {
  switch (env.MAIL_DRIVER) {
    case 'resend':
      // env validation guarantees the key is set for this driver.
      return new ResendMailer(env.RESEND_API_KEY ?? '', env.MAIL_FROM);
    case 'smtp':
      return new SmtpMailer(env.SMTP_URL, env.MAIL_FROM);
    case 'memory':
      return new MemoryMailer();
  }
}

export interface RateLimitSetup {
  limiter: RateLimiter;
  close: () => Promise<void>;
}

/** Redis when REDIS_URL is set; otherwise counters live in this process (fine for one instance). */
export function createRateLimiter(env: Env, logger: Logger): RateLimitSetup {
  if (env.REDIS_URL === undefined) {
    if (env.NODE_ENV === 'production') {
      logger.warn('REDIS_URL is not set: rate limits are per process and reset on restart');
    }
    return {
      limiter: new RateLimiter(new MemoryRateLimitStore(), logger),
      close: () => Promise.resolve(),
    };
  }
  const client: RedisClientType = createClient({
    url: env.REDIS_URL,
    socket: {
      connectTimeout: 5_000,
      reconnectStrategy: (retries) => Math.min(retries * 500, 5_000),
    },
  });
  client.on('error', (error: unknown) => {
    logger.warn({ err: error }, 'Redis connection error');
  });
  client.connect().catch((error: unknown) => {
    logger.warn(
      { err: error },
      'Redis is unreachable; rate limits will allow requests until it is back',
    );
  });
  return {
    limiter: new RateLimiter(new RedisRateLimitStore(client), logger),
    close: async () => {
      if (client.isOpen) await client.quit();
    },
  };
}

export function createAuth(
  env: Env,
  deps: { prisma: PrismaClient; logger: Logger; mailer: Mailer; limiter: RateLimiter },
): AuthServices {
  const google =
    env.GOOGLE_CLIENT_ID !== undefined && env.GOOGLE_CLIENT_SECRET !== undefined
      ? new GoogleOAuthClient({
          clientId: env.GOOGLE_CLIENT_ID,
          clientSecret: env.GOOGLE_CLIENT_SECRET,
        })
      : null;
  return createAuthServices({
    ...deps,
    google,
    config: {
      secret: env.AUTH_SECRET,
      webOrigin: env.WEB_ORIGIN.replace(/\/+$/, ''),
      apiPublicUrl: env.API_PUBLIC_URL.replace(/\/+$/, ''),
      secureCookies: env.NODE_ENV === 'production',
      adminTwoFactorRequired: env.ADMIN_TWO_FACTOR === 'required',
    },
  });
}

/**
 * The couriers this shop can book. Steadfast is only registered when its credentials are
 * supplied (Q-03, A-88), so no live courier API is ever called without them; the test courier
 * stays available outside production (A-20).
 */
export function createCouriers(env: Env): CourierRegistry {
  const adapters: CourierAdapter[] = [];
  const mockOn = env.COURIER_MOCK ?? env.NODE_ENV !== 'production';
  if (mockOn && env.NODE_ENV !== 'production') {
    const secret =
      env.COURIER_MOCK_WEBHOOK_SECRET ??
      createHmac('sha256', env.AUTH_SECRET).update('mock-courier-webhook').digest('hex');
    adapters.push(new MockCourier(secret));
  }
  if (env.STEADFAST_API_KEY && env.STEADFAST_SECRET_KEY && env.STEADFAST_WEBHOOK_TOKEN) {
    adapters.push(
      new SteadfastCourier({
        apiKey: env.STEADFAST_API_KEY,
        secretKey: env.STEADFAST_SECRET_KEY,
        webhookToken: env.STEADFAST_WEBHOOK_TOKEN,
        baseUrl: env.STEADFAST_BASE_URL,
      }),
    );
  }
  return new Map(adapters.map((a) => [a.provider, a]));
}

/**
 * Product photo storage (Q-27). For S3 the access keys come from the standard AWS variables
 * (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY) or the host's role; this app never reads them itself.
 */
export function createMediaStorage(env: Env): ImageStorage {
  if (env.MEDIA_STORAGE === 'cloudinary') {
    // env validation guarantees all three are set for cloudinary.
    return CloudinaryStorage.fromCredentials({
      cloudName: env.CLOUDINARY_CLOUD_NAME ?? '',
      apiKey: env.CLOUDINARY_API_KEY ?? '',
      apiSecret: env.CLOUDINARY_API_SECRET ?? '',
      folder: env.CLOUDINARY_FOLDER,
    });
  }
  if (env.MEDIA_STORAGE === 's3') {
    const client = new S3Client({
      region: env.S3_REGION,
      ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
    });
    // env validation guarantees both are set for s3.
    return new S3Storage({
      client,
      bucket: env.S3_BUCKET ?? '',
      publicBaseUrl: env.MEDIA_PUBLIC_URL ?? '',
    });
  }
  return new LocalDiskStorage(
    env.UPLOAD_DIR,
    env.MEDIA_PUBLIC_URL ?? `${env.API_PUBLIC_URL}/media`,
  );
}
