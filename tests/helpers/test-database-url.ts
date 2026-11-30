import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

/**
 * The database the db tests use and EMPTY between tests. Taken from the environment first
 * (CI), then from TEST_DATABASE_URL in .env, so local runs need no extra export. Only that one
 * variable is read from .env: the rest of it (NODE_ENV, DATABASE_URL, ...) must not leak into tests.
 */
export function resolveTestDatabaseUrl(): string {
  const fromEnv = process.env.TEST_DATABASE_URL;
  if (fromEnv) return fromEnv;
  if (existsSync('.env')) {
    const fromFile = parseEnv(readFileSync('.env', 'utf8')).TEST_DATABASE_URL;
    if (fromFile) return fromFile;
  }
  return 'postgresql://postgres:postgres@localhost:5432/zyrocommerce_test';
}
