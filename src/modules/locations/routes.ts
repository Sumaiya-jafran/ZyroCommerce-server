import { Router } from 'express';
import { z } from 'zod';

import { defineRoute, type RouteRegistry } from '../../http/route.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';

const Place = z.object({ id: z.number().int(), name: z.string(), bnName: z.string().nullable() });

/**
 * Bangladesh divisions, districts and upazilas (with city corporations) for address forms.
 * Source and licence: prisma/seed-data/README.md. About 30 KB, cached for a day.
 */
export function locationsRouter(registry: RouteRegistry, prisma: PrismaClient): Router {
  const router = Router();

  defineRoute(
    router,
    registry,
    '/locations',
    {
      method: 'get',
      path: '/',
      access: access.public,
      summary:
        'All divisions, districts and upazilas (city corporations flagged), for address forms.',
      tags: ['locations'],
      response: z.object({
        divisions: z.array(Place),
        districts: z.array(Place.extend({ divisionId: z.number().int() })),
        upazilas: z.array(
          Place.extend({ districtId: z.number().int(), isCityCorporation: z.boolean() }),
        ),
      }),
    },
    async (_input, { res }) => {
      const [divisions, districts, upazilas] = await Promise.all([
        prisma.division.findMany({
          orderBy: { name: 'asc' },
          select: { id: true, name: true, bnName: true },
        }),
        prisma.district.findMany({
          orderBy: { name: 'asc' },
          select: { id: true, name: true, bnName: true, divisionId: true },
        }),
        prisma.upazila.findMany({
          orderBy: [{ isCityCorporation: 'desc' }, { name: 'asc' }],
          select: { id: true, name: true, bnName: true, districtId: true, isCityCorporation: true },
        }),
      ]);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return { divisions, districts, upazilas };
    },
  );

  return router;
}
