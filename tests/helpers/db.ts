import { createPrisma, type PrismaClient } from '../../src/lib/prisma.js';

/**
 * Integration tests run against a real PostgreSQL database and empty it between tests.
 * To protect real data, the database name must end in "_test".
 */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgresql://zyro:zyro_local_only@localhost:5432/zyrocommerce_test';

export function assertSafeTestDatabase(url: string): void {
  const name = new URL(url).pathname.replace(/^\//, '');
  if (!name.endsWith('_test')) {
    throw new Error(
      `Refusing to run destructive tests against database "${name}": its name must end in _test`,
    );
  }
}

assertSafeTestDatabase(TEST_DATABASE_URL);

export const prisma: PrismaClient = createPrisma(TEST_DATABASE_URL);

export async function resetDatabase(): Promise<void> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length === 0) return;
  const list = tables.map(({ tablename }) => `"public"."${tablename}"`).join(', ');
  // TRUNCATE does not fire the row-level append-only triggers, which is what tests need.
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
}
