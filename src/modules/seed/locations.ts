import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import type { PrismaClient } from '../../lib/prisma.js';

const LocationFile = z.object({
  divisions: z.array(z.object({ id: z.number().int(), name: z.string(), bnName: z.string() })),
  districts: z.array(
    z.object({
      id: z.number().int(),
      divisionId: z.number().int(),
      name: z.string(),
      bnName: z.string(),
    }),
  ),
  upazilas: z.array(
    z.object({
      id: z.number().int(),
      districtId: z.number().int(),
      name: z.string(),
      bnName: z.string(),
      isCityCorporation: z.boolean(),
    }),
  ),
});

export type LocationData = z.infer<typeof LocationFile>;

const DATA_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../prisma/seed-data/bd-locations.json',
);

export function loadLocationData(path = DATA_PATH): LocationData {
  return LocationFile.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/** Dhaka district's id in the dataset; the default "inside Dhaka" delivery rule uses it. */
export const DHAKA_DISTRICT_ID = 47;

/** Inserts or updates every division, district and upazila by id. Safe to run repeatedly. */
export async function seedLocations(
  prisma: PrismaClient,
  data: LocationData = loadLocationData(),
): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      for (const d of data.divisions) {
        await tx.division.upsert({
          where: { id: d.id },
          create: d,
          update: { name: d.name, bnName: d.bnName },
        });
      }
      for (const d of data.districts) {
        await tx.district.upsert({
          where: { id: d.id },
          create: d,
          update: { name: d.name, bnName: d.bnName, divisionId: d.divisionId },
        });
      }
      for (const u of data.upazilas) {
        await tx.upazila.upsert({
          where: { id: u.id },
          create: u,
          update: {
            name: u.name,
            bnName: u.bnName,
            districtId: u.districtId,
            isCityCorporation: u.isCityCorporation,
          },
        });
      }
    },
    { timeout: 60_000 },
  );
}
