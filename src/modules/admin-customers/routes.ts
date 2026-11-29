import { Router } from 'express';
import { z } from 'zod';

import { requestId } from '../../http/client-ip.js';
import { defineRoute, type RouteRegistry } from '../../http/route.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import type { AuthServices } from '../auth/services.js';
import {
  addCustomerNote,
  blockCustomer,
  listCustomers,
  loadCustomer,
  unblockCustomer,
} from './service.js';

const Id = z.uuid();

const CustomerSchema = z.object({
  id: Id,
  name: z.string(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  hasAccount: z.boolean(),
  createdAt: z.iso.datetime(),
  blocked: z.boolean(),
  blockedAt: z.iso.datetime().nullable(),
  blockedReason: z.string().nullable(),
  orderCount: z.number().int(),
  totalSpent: z.number().int(),
  orders: z.array(
    z.object({
      id: Id,
      orderNumber: z.string(),
      placedAt: z.iso.datetime(),
      status: z.string(),
      paymentStatus: z.string(),
      total: z.number().int(),
      channel: z.string(),
    }),
  ),
  notes: z.array(z.object({ id: Id, body: z.string(), at: z.iso.datetime(), by: z.string() })),
});

/** Customers (FR-15). Limited access sees names and orders only (A-11). */
export function adminCustomersRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  auth: AuthServices,
): Router {
  const router = Router();
  const mount = '/admin/customers';
  const tags = ['admin-customers'];
  const full = (permissions: ReadonlySet<string>) => permissions.has('CUSTOMERS_VIEW_FULL');

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/',
      access: access.staff('CUSTOMERS_VIEW_LIMITED'),
      summary:
        'Customers, most recently active first. Search by name, or by phone or email with full access.',
      tags,
      query: z.object({
        q: z.string().trim().max(100).optional(),
        blocked: z.enum(['true', 'false']).optional(),
        page: z.coerce.number().int().min(1).max(1000).default(1),
      }),
      response: z.object({
        items: z.array(
          z.object({
            id: Id,
            name: z.string(),
            phone: z.string().nullable(),
            email: z.string().nullable(),
            orderCount: z.number().int(),
            totalSpent: z.number().int(),
            lastOrderAt: z.iso.datetime().nullable(),
            blocked: z.boolean(),
          }),
        ),
        total: z.number().int(),
        page: z.number().int(),
        pageSize: z.number().int(),
      }),
    },
    async ({ query }, { res, auth: staff }) => {
      res.setHeader('Cache-Control', 'no-store');
      return listCustomers(
        prisma,
        {
          q: query.q,
          blocked: query.blocked === undefined ? undefined : query.blocked === 'true',
          page: query.page,
        },
        full(staff.permissions),
      );
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/:id',
      access: access.staff('CUSTOMERS_VIEW_LIMITED'),
      summary: 'One customer with order history and staff notes.',
      tags,
      params: z.object({ id: Id }),
      response: CustomerSchema,
    },
    async ({ params }, { res, auth: staff }) => {
      res.setHeader('Cache-Control', 'no-store');
      return loadCustomer(prisma, params.id, full(staff.permissions));
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/:id/notes',
      access: access.staff('CUSTOMERS_VIEW_FULL'),
      summary: 'Adds a staff note to a customer.',
      tags,
      params: z.object({ id: Id }),
      body: z.object({ body: z.string().trim().min(2).max(1000) }).strict(),
      response: CustomerSchema,
      successStatus: 201,
    },
    async ({ params, body }, { auth: staff }) => {
      await addCustomerNote(prisma, params.id, body.body, staff.actor);
      return loadCustomer(prisma, params.id, true);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/:id/block',
      access: access.staff('CUSTOMERS_VIEW_FULL', 'ORDERS_UPDATE'),
      summary:
        'Blocks the customer’s phone (and email if asked) from ordering online. Open orders are not changed. Audited.',
      tags,
      params: z.object({ id: Id }),
      body: z
        .object({
          reason: z.string().trim().min(3).max(300),
          includeEmail: z.boolean().default(false),
        })
        .strict(),
      response: CustomerSchema,
    },
    async ({ params, body }, { req, auth: staff }) => {
      await blockCustomer(prisma, params.id, body, staff.actor, auth.now(), requestId(req));
      return loadCustomer(prisma, params.id, true);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/:id/unblock',
      access: access.staff('CUSTOMERS_VIEW_FULL', 'ORDERS_UPDATE'),
      summary: 'Removes the customer’s block. Audited.',
      tags,
      params: z.object({ id: Id }),
      response: CustomerSchema,
    },
    async ({ params }, { req, auth: staff }) => {
      await unblockCustomer(prisma, params.id, staff.actor, auth.now(), requestId(req));
      return loadCustomer(prisma, params.id, true);
    },
  );

  return router;
}
