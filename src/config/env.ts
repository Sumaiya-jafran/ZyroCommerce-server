import { z } from 'zod';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

const csv = z.string().transform((value) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0),
);

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
    LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    /** Rate limits and short-lived caches only (decisions.md D-05). Without it, limits are per process. */
    REDIS_URL: z.url({ protocol: /^rediss?$/ }).optional(),
    /** Signs access tokens and the Google sign-in state cookie. At least 32 characters of randomness. */
    AUTH_SECRET: z.string().min(32),
    /**
     * Two-step sign-in for the admin account (R2-7, A-110): "required" (default) makes the admin
     * set it up before using the admin; "optional" is for local work only and refused in production.
     */
    ADMIN_TWO_FACTOR: z.enum(['required', 'optional']).default('required'),
    /** The storefront's public origin. Login and reset links in emails point here. */
    WEB_ORIGIN: z.url({ protocol: /^https?$/ }).default('http://localhost:3000'),
    /** This API's public base URL. The Google redirect URI is built from it. */
    API_PUBLIC_URL: z.url({ protocol: /^https?$/ }).default('http://localhost:4000'),
    /** Google sign-in for customers. Leave both empty to switch it off. */
    GOOGLE_CLIENT_ID: z.string().min(1).optional(),
    GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
    /** smtp (Mailpit locally), resend (production), or memory (tests only). */
    MAIL_DRIVER: z.enum(['smtp', 'resend', 'memory']).default('smtp'),
    MAIL_FROM: z.string().min(3).default('ZyroCommerce <no-reply@zyrocommerce.local>'),
    /** Folder for uploaded product images (local disk storage, Q-27). */
    UPLOAD_DIR: z.string().min(1).default('uploads'),
    /** Where product photos go: local disk (UPLOAD_DIR), an S3-compatible bucket or Cloudinary (Q-27). */
    MEDIA_STORAGE: z.enum(['local', 's3', 'cloudinary']).default('local'),
    S3_BUCKET: z.string().min(3).max(63).optional(),
    /** AWS region, or "auto" for Cloudflare R2. */
    S3_REGION: z.string().min(2).default('auto'),
    /** For R2, MinIO and other S3-compatible services; leave empty for AWS S3. */
    S3_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
    S3_FORCE_PATH_STYLE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    /** Public base URL for uploaded images. Defaults to API_PUBLIC_URL + /media. */
    MEDIA_PUBLIC_URL: z.url({ protocol: /^https?$/ }).optional(),
    /** Also run the job worker inside the API process (one-server hosting). Default: separate process. */
    RUN_WORKER_IN_API: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    /**
     * The test courier (A-20): bookings stay inside this app and staff can act out courier updates.
     * Default on outside production; it cannot be switched on in production.
     */
    COURIER_MOCK: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === 'true')),
    /** Shared secret for the test courier's signed webhooks. Defaults to one derived from AUTH_SECRET. */
    COURIER_MOCK_WEBHOOK_SECRET: z.string().min(32).optional(),
    /**
     * Steadfast courier (Q-03, A-88). Set all three to register it; leave all empty to keep it off.
     * Keys come from the Steadfast merchant panel; the webhook token is one you choose and also
     * enter in that panel. Bookings also need Settings > courier mode = live (A-89).
     */
    STEADFAST_API_KEY: z.string().min(8).optional(),
    STEADFAST_SECRET_KEY: z.string().min(8).optional(),
    STEADFAST_WEBHOOK_TOKEN: z.string().min(32).optional(),
    STEADFAST_BASE_URL: z.url({ protocol: /^https$/ }).default('https://portal.packzy.com/api/v1'),
    /** Cloudinary photo storage (Q-27, A-91), used when MEDIA_STORAGE is cloudinary. */
    CLOUDINARY_CLOUD_NAME: z
      .string()
      .regex(/^[a-z0-9_-]{2,64}$/i)
      .optional(),
    CLOUDINARY_API_KEY: z.string().min(5).optional(),
    CLOUDINARY_API_SECRET: z.string().min(10).optional(),
    /** Folder inside the Cloudinary account, so one account can hold several shops. */
    CLOUDINARY_FOLDER: z
      .string()
      .regex(/^[a-z0-9][a-z0-9/_-]{0,99}$/)
      .default('zyrocommerce'),
    /** Sentry error tracking (Q-34, A-92). Off when empty. */
    SENTRY_DSN: z.url({ protocol: /^https$/ }).optional(),
    SENTRY_ENVIRONMENT: z.string().min(1).max(64).optional(),
    SMTP_URL: z.url({ protocol: /^smtps?$/ }).default('smtp://localhost:1025'),
    RESEND_API_KEY: z.string().min(1).optional(),
    /** Origins allowed to call the API with credentials, comma-separated. */
    CORS_ORIGINS: csv.default(['http://localhost:3000']),
    /** Number of reverse-proxy hops to trust for client IPs (Express "trust proxy"). */
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
    JSON_BODY_LIMIT: z
      .string()
      .regex(/^\d+(b|kb|mb)$/)
      .default('100kb'),
  })
  .superRefine((env, ctx) => {
    if ((env.GOOGLE_CLIENT_ID === undefined) !== (env.GOOGLE_CLIENT_SECRET === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['GOOGLE_CLIENT_SECRET'],
        message: 'set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or neither',
      });
    }
    if (env.MAIL_DRIVER === 'resend' && env.RESEND_API_KEY === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['RESEND_API_KEY'],
        message: 'required when MAIL_DRIVER is resend',
      });
    }
    if (env.MEDIA_STORAGE === 's3') {
      for (const key of ['S3_BUCKET', 'MEDIA_PUBLIC_URL'] as const) {
        if (env[key] === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'required when MEDIA_STORAGE is s3',
          });
        }
      }
    }
    if (env.MEDIA_STORAGE === 'cloudinary') {
      for (const key of [
        'CLOUDINARY_CLOUD_NAME',
        'CLOUDINARY_API_KEY',
        'CLOUDINARY_API_SECRET',
      ] as const) {
        if (env[key] === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'required when MEDIA_STORAGE is cloudinary',
          });
        }
      }
    }
    const steadfast = [
      'STEADFAST_API_KEY',
      'STEADFAST_SECRET_KEY',
      'STEADFAST_WEBHOOK_TOKEN',
    ] as const;
    const steadfastSet = steadfast.filter((key) => env[key] !== undefined);
    if (steadfastSet.length > 0 && steadfastSet.length < steadfast.length) {
      for (const key of steadfast) {
        if (env[key] === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'set all three Steadfast variables, or none',
          });
        }
      }
    }
    if (env.NODE_ENV !== 'production') return;
    if (env.AUTH_SECRET.startsWith('change-me')) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_SECRET'],
        message: 'replace the example value in production',
      });
    }
    if (env.ADMIN_TWO_FACTOR === 'optional') {
      ctx.addIssue({
        code: 'custom',
        path: ['ADMIN_TWO_FACTOR'],
        message: 'two-step sign-in is required for the admin in production',
      });
    }
    if (env.COURIER_MOCK === true) {
      ctx.addIssue({
        code: 'custom',
        path: ['COURIER_MOCK'],
        message: 'the test courier cannot run in production',
      });
    }
    if (env.MAIL_DRIVER === 'memory') {
      ctx.addIssue({
        code: 'custom',
        path: ['MAIL_DRIVER'],
        message: 'memory is for tests only',
      });
    }
    for (const key of ['WEB_ORIGIN', 'API_PUBLIC_URL'] as const) {
      if (!env[key].startsWith('https://')) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'must use https in production' });
      }
    }
    for (const origin of env.CORS_ORIGINS) {
      if (!origin.startsWith('https://')) {
        ctx.addIssue({
          code: 'custom',
          path: ['CORS_ORIGINS'],
          message: 'every origin must use https in production',
        });
      }
    }
  });

export type Env = z.infer<typeof EnvSchema>;

/**
 * Parses and validates the environment once at start-up.
 * The error lists variable names and rules only, never values, so secrets cannot leak into logs.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${problems}`);
  }
  return result.data;
}
