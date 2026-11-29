import { Router } from 'express';
import { z } from 'zod';

import { normaliseBdMobile } from '../../domain/phone.js';
import { clientIp } from '../../http/client-ip.js';
import { defineRoute, type RouteRegistry } from '../../http/route.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import { RATE_RULES } from '../auth/policy.js';
import { TokenInput } from '../auth/schemas.js';
import type { AuthServices } from '../auth/services.js';
import { normaliseOrderNumber, type OrderLinkCodec } from './identifiers.js';
import { orderViewInclude, OrderViewSchema, toOrderView } from './view.js';

/** One message for every failed lookup, so it never confirms that an order number exists. */
const notFound = () =>
  new AppError(404, 'ORDER_NOT_FOUND', 'We could not find an order with those details');

const LookupBody = z.union([
  z.object({ token: TokenInput }).strict(),
  z.object({ orderNumber: z.string().trim().max(20), phone: z.string().trim().max(20) }).strict(),
]);

/** Guest order tracking: by the secret link, or by order number plus phone (PRD guest checkout). */
export function orderLookupRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  auth: AuthServices,
  links: OrderLinkCodec,
): Router {
  const router = Router();

  defineRoute(
    router,
    registry,
    '/orders',
    {
      method: 'post',
      path: '/lookup',
      access: access.public,
      summary:
        'Shows an order to whoever holds its tracking link token, or its order number and phone. POST so the secret never appears in a URL.',
      tags: ['orders'],
      body: LookupBody,
      response: OrderViewSchema,
    },
    async ({ body }, { req, res }) => {
      await auth.limiter.hit(RATE_RULES.orderLookupPerIp, clientIp(req));
      res.setHeader('Cache-Control', 'no-store');
      let where: { lookupTokenHash: string } | { orderNumber: string; customerPhone: string };
      if ('token' in body) {
        where = { lookupTokenHash: links.hash(body.token) };
      } else {
        const orderNumber = normaliseOrderNumber(body.orderNumber);
        const phone = normaliseBdMobile(body.phone);
        if (!orderNumber || !phone) throw notFound();
        where = { orderNumber, customerPhone: phone };
      }
      const order = await prisma.order.findFirst({ where, include: orderViewInclude });
      if (!order) throw notFound();
      return toOrderView(order);
    },
  );

  return router;
}

const OrderSummarySchema = z.object({
  orderNumber: z.string(),
  placedAt: z.iso.datetime(),
  status: OrderViewSchema.shape.status,
  paymentStatus: OrderViewSchema.shape.paymentStatus,
  total: z.number().int(),
  itemCount: z.number().int(),
});

/** A signed-in customer's own orders (FR-09). Only orders placed while signed in are linked. */
export function accountOrdersRouter(registry: RouteRegistry, prisma: PrismaClient): Router {
  const router = Router();
  const mount = '/account';

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/orders',
      access: access.customer,
      summary: 'The signed-in customer’s orders, newest first.',
      tags: ['account'],
      query: z.object({ page: z.coerce.number().int().min(1).max(1000).default(1) }),
      response: z.object({
        items: z.array(OrderSummarySchema),
        total: z.number().int(),
        page: z.number().int(),
        pageSize: z.number().int(),
      }),
    },
    async ({ query }, { res, auth }) => {
      res.setHeader('Cache-Control', 'no-store');
      const pageSize = 20;
      const where = { userId: auth.user.id };
      const [orders, total] = await Promise.all([
        prisma.order.findMany({
          where,
          orderBy: { placedAt: 'desc' },
          skip: (query.page - 1) * pageSize,
          take: pageSize,
          include: { items: { select: { qty: true } } },
        }),
        prisma.order.count({ where }),
      ]);
      return {
        items: orders.map((o) => ({
          orderNumber: o.orderNumber,
          placedAt: o.placedAt.toISOString(),
          status: o.status,
          paymentStatus: o.paymentStatus,
          total: o.total,
          itemCount: o.items.reduce((sum, i) => sum + i.qty, 0),
        })),
        total,
        page: query.page,
        pageSize,
      };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/orders/:orderNumber',
      access: access.customer,
      summary: 'One of the signed-in customer’s orders with its live status.',
      tags: ['account'],
      params: z.object({ orderNumber: z.string().max(20) }),
      response: OrderViewSchema,
    },
    async ({ params }, { res, auth }) => {
      res.setHeader('Cache-Control', 'no-store');
      const orderNumber = normaliseOrderNumber(params.orderNumber);
      if (!orderNumber) throw notFound();
      const order = await prisma.order.findFirst({
        where: { orderNumber, userId: auth.user.id },
        include: orderViewInclude,
      });
      if (!order) throw notFound();
      return toOrderView(order);
    },
  );

  return router;
}
