/**
 * Seeds reference data: Bangladesh locations and starting delivery fees. Safe to run repeatedly.
 *
 *   npm run db:seed            # locations + delivery fees
 *   npm run db:seed -- --demo  # also a demo catalogue (local development only)
 */
import { createPrisma } from '../src/lib/prisma.js';
import { seedDeliveryDefaults } from '../src/modules/seed/defaults.js';
import { seedDemoCatalog } from '../src/modules/seed/demo-catalog.js';
import { seedLocations } from '../src/modules/seed/locations.js';

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const demo = process.argv.includes('--demo');
  if (demo && process.env.NODE_ENV === 'production')
    throw new Error('--demo is not allowed in production');

  const prisma = createPrisma(url);
  try {
    await seedLocations(prisma);
    process.stdout.write(
      'Locations: 8 divisions, 64 districts, 507 upazilas and city corporations\n',
    );
    const fees = await seedDeliveryDefaults(prisma);
    process.stdout.write(
      fees ? 'Delivery fees: defaults created\n' : 'Delivery fees: already set, left unchanged\n',
    );
    if (demo) {
      const created = await seedDemoCatalog(prisma);
      process.stdout.write(
        created > 0
          ? `Demo catalogue: ${String(created)} products\n`
          : 'Demo catalogue: products exist, skipped\n',
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Seed failed'}\n`);
  process.exit(1);
});
