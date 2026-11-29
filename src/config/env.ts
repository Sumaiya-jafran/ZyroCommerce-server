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
    /** Rate limits and short-lived caches only (decisions.md D-05). Optional until Milestone 2. */
    REDIS_URL: z.url({ protocol: /^rediss?$/ }).optional(),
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
    if (env.NODE_ENV !== 'production') return;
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
