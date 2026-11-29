import { execFileSync } from 'node:child_process';

/** Applies committed migrations to the test database once before the run. */
export default function setup(): void {
  const url =
    process.env.TEST_DATABASE_URL ??
    'postgresql://zyro:zyro_local_only@localhost:5432/zyrocommerce_test';
  const name = new URL(url).pathname.replace(/^\//, '');
  if (!name.endsWith('_test'))
    throw new Error('TEST_DATABASE_URL must point at a database whose name ends in _test');
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: url },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
}
