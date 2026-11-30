import { existsSync } from 'node:fs';

import { defineConfig } from 'prisma/config';

// Prisma 7 no longer reads .env by itself, so `prisma migrate ...` would otherwise run against
// the placeholder below. Variables already set in the environment (CI, the host's settings) win over .env.
if (existsSync('.env')) process.loadEnvFile('.env');

// A placeholder keeps `prisma generate` working in CI, where no database is needed.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url:
      process.env.DATABASE_URL ?? 'postgresql://placeholder:placeholder@localhost:5432/placeholder',
  },
});
