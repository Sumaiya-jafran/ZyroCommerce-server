import type { Request } from 'express';
import { Router } from 'express';
import { z } from 'zod';

import { requestId } from '../../http/client-ip.js';
import { defineRoute, type RouteRegistry } from '../../http/route.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import type { AuthServices } from '../auth/services.js';
import {
  createCoupon,
  listAdminCoupons,
  loadAdminCoupon,
  setCouponStatus,
  updateCoupon,
} from './admin.js';

const Id = z.uuid();
const CouponType = z.enum(['PERCENT', 'FIXED']);
const CouponStatus = z.enum(['ACTIVE', 'DISABLED']);
const CouponState = z.enum(['DISABLED', 'SCHEDULED', 'ACTIVE', 'EXPIRED', 'USED_UP']);
const Paisa = z.number().int().min(1).max(100_000_000);
const When = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const Count = z.number().int().min(1).max(1_000_000);

const CouponFieldsSchema = z
  .object({
    code: z.string().trim().min(3).max(30),
    description: z.string().trim().max(200).nullable().optional(),
    type: CouponType,
    percentOff: z.number().int().min(1).max(90).nullable().optional(),
    amountOff: Paisa.nullable().optional(),
    maxDiscount: Paisa.nullable().optional(),
    minOrder: z.number().int().min(0).max(100_000_000),
    startsAt: When,
    endsAt: When.nullable().optional(),
    usageLimit: Count.nullable().optional(),
    perCustomerLimit: Count.nullable().optional(),
  })
  .strict();

const AdminCouponSchema = z.object({
  id: Id,
  code: z.string(),
  description: z.string().nullable(),
  type: CouponType,
  status: CouponStatus,
  state: CouponState,
  percentOff: z.number().int().nullable(),
  amountOff: z.number().int().nullable(),
  maxDiscount: z.number().int().nullable(),
  minOrder: z.number().int(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime().nullable(),
  usageLimit: z.number().int().nullable(),
  perCustomerLimit: z.number().int().nullable(),
  /** Orders that used it, leaving out cancelled ones. */
  usedCount: z.number().int(),
  /** Paisa taken off those orders. */
  discountGiven: z.number().int(),
  updatedAt: z.iso.datetime(),
});

/** Admin coupons (Release 2, A-102). Same permission as offers. */
export function adminCouponsRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  auth: AuthServices,
): Router {
  const router = Router();
  const mount = '/admin/coupons';
  const manage = access.staff('OFFERS_MANAGE');
  const tags = ['admin-coupons'];
  const rid = (req: Request) => requestId(req);

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/',
      access: manage,
      summary: 'Coupons, newest first, with how often each was used.',
      tags,
      query: z
        .object({ q: z.string().trim().max(30).optional(), status: CouponStatus.optional() })
        .strict(),
      response: z.object({ items: z.array(AdminCouponSchema) }),
    },
    async ({ query }) => listAdminCoupons(prisma, query, auth.now()),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/',
      access: manage,
      summary: 'Creates a coupon. Codes are stored in capitals and must be unique.',
      tags,
      body: CouponFieldsSchema,
      response: AdminCouponSchema,
      successStatus: 201,
    },
    async ({ body }, { req, auth: staff }) =>
      createCoupon(prisma, body, staff.actor, auth.now(), rid(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/:id',
      access: manage,
      summary: 'One coupon with its use so far.',
      tags,
      params: z.object({ id: Id }),
      response: AdminCouponSchema,
    },
    async ({ params }) => loadAdminCoupon(prisma, params.id, auth.now()),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'put',
      path: '/:id',
      access: manage,
      summary: 'Replaces a coupon. A code already used on orders cannot be renamed.',
      tags,
      params: z.object({ id: Id }),
      body: CouponFieldsSchema,
      response: AdminCouponSchema,
    },
    async ({ params, body }, { req, auth: staff }) =>
      updateCoupon(prisma, params.id, body, staff.actor, auth.now(), rid(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/:id/status',
      access: manage,
      summary: 'Switches a coupon on (ACTIVE) or off (DISABLED).',
      tags,
      params: z.object({ id: Id }),
      body: z.object({ status: CouponStatus }).strict(),
      response: AdminCouponSchema,
    },
    async ({ params, body }, { req, auth: staff }) =>
      setCouponStatus(prisma, params.id, body.status, staff.actor, auth.now(), rid(req)),
  );

  return router;
}
