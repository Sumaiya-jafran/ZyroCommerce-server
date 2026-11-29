import { Router } from 'express';
import { z } from 'zod';

import { defineRoute, type RouteRegistry } from '../../http/route.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import { searchAudit } from './search.js';

/** The audit log viewer (FR-18). Admin only by default: it shows what everyone changed (A-82). */
export function auditRouter(registry: RouteRegistry, prisma: PrismaClient): Router {
  const router = Router();
  defineRoute(
    router,
    registry,
    '/admin/audit',
    {
      method: 'get',
      path: '/',
      access: access.staff('STAFF_MANAGE'),
      summary:
        'Audit entries, newest first, filtered by area (action prefix such as "order" or "variant.stock"), record, person and Bangladesh dates.',
      tags: ['admin-audit'],
      query: z.object({
        action: z
          .string()
          .trim()
          .regex(/^[a-z_.]{1,60}$/)
          .optional(),
        entity: z
          .string()
          .trim()
          .regex(/^[A-Za-z]{1,40}$/)
          .optional(),
        entityId: z.string().trim().max(100).optional(),
        actorId: z.uuid().optional(),
        from: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        to: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        page: z.coerce.number().int().min(1).max(1000).default(1),
      }),
      response: z.object({
        items: z.array(
          z.object({
            id: z.uuid(),
            at: z.iso.datetime(),
            actorType: z.enum(['CUSTOMER', 'STAFF', 'SYSTEM', 'COURIER', 'GATEWAY']),
            actorId: z.uuid().nullable(),
            actorName: z.string().nullable(),
            action: z.string(),
            entity: z.string(),
            entityId: z.string(),
            before: z.unknown(),
            after: z.unknown(),
          }),
        ),
        total: z.number().int(),
        page: z.number().int(),
        pageSize: z.number().int(),
      }),
    },
    async ({ query }, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return searchAudit(prisma, query);
    },
  );
  return router;
}
