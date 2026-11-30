import { execFileSync } from 'node:child_process';

import { resolveTestDatabaseUrl } from './test-database-url.js';

/** Applies committed migrations to the test database once before the run. */
export default function setup(): void {
  const url = resolveTestDatabaseUrl();
  const name = new URL(url).pathname.replace(/^\//, '');
  if (!name.endsWith('_test'))
    throw new Error('TEST_DATABASE_URL must point at a database whose name ends in _test');
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: url },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
}
