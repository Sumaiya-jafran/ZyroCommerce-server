import type { Request } from 'express';
import { Router } from 'express';
import { z } from 'zod';

import { PrintRequestSchema } from '../cart/routes.js';
import { requestId } from '../../http/client-ip.js';
import { defineRoute, type RouteRegistry } from '../../http/route.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import type { AuthServices } from '../auth/services.js';
import type { OrderLinkCodec } from '../orders/identifiers.js';
import {
  bulkChangeStatus,
  changeStatusAsStaff,
  createManualOrder,
  listAdminOrders,
  quoteManualOrder,
  recordCashReceived,
  recordPhoneCheck,
  recordRefund,
  REFUND_METHODS,
  searchVariantsForOrder,
} from './service.js';
import { BULK_MAX, ordersCsv } from './export.js';
import { loadAdminOrder } from './view.js';
import { writeAudit } from '../audit/service.js';

const Id = z.uuid();
const OrderStatus = z.enum([
  'PENDING',
  'CONFIRMED',
  'PROCESSING',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
  'RETURNED',
  'FAILED',
  'ON_HOLD',
]);
const PaymentStatus = z.enum([
  'UNPAID',
  'PENDING',
  'PAID',
  'FAILED',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
]);
const Channel = z.enum(['STOREFRONT', 'MANUAL_PHONE', 'MANUAL_WALK_IN']);
const Note = z.string().trim().max(500).optional();

export const AdminOrderSchema = z.object({
  id: Id,
  orderNumber: z.string(),
  channel: Channel,
  placedAt: z.iso.datetime(),
  status: OrderStatus,
  paymentStatus: PaymentStatus,
  paymentMethod: z.enum(['COD', 'ONLINE']),
  nextStatuses: z.array(OrderStatus),
  returnWindowOpen: z.boolean(),
  /** Printed items can only be returned when faulty (A-105). */
  hasPrintedItems: z.boolean(),
  customerId: Id,
  /** False when this staff member may not see phone numbers and addresses. */
  contactVisible: z.boolean(),
  customer: z.object({
    name: z.string(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
  }),
  address: z.object({
    division: z.string(),
    district: z.string(),
    upazila: z.string().nullable(),
    line: z.string().nullable(),
    deliveryInstructions: z.string().nullable(),
  }),
  items: z.array(
    z.object({
      productName: z.string(),
      productSlug: z.string(),
      sku: z.string(),
      size: z.string(),
      colour: z.string(),
      imageUrl: z.string().nullable(),
      qty: z.number().int(),
      unitPrice: z.number().int(),
      originalUnitPrice: z.number().int(),
      discount: z.number().int(),
      offerTitle: z.string().nullable(),
      /** Name and number printed on each item (R2-3), e.g. "MESSI 10". */
      printText: z.string().nullable(),
      printName: z.string().nullable(),
      printNumber: z.number().int().nullable(),
      printFee: z.number().int(),
      lineTotal: z.number().int(),
    }),
  ),
  subtotal: z.number().int(),
  deliveryFee: z.number().int(),
  discountTotal: z.number().int(),
  /** The coupon used, if any; its discount is part of discountTotal (A-102). */
  coupon: z.object({ code: z.string(), discount: z.number().int() }).nullable(),
  total: z.number().int(),
  paidAmount: z.number().int(),
  refundedAmount: z.number().int(),
  risk: z.object({
    score: z.number().int(),
    reasons: z.array(z.string()),
    needsPhoneConfirm: z.boolean(),
    phoneConfirmedAt: z.iso.datetime().nullable(),
    phoneConfirmedBy: z.string().nullable(),
  }),
  createdBy: z.string().nullable(),
  cancelReason: z.string().nullable(),
  refunds: z.array(
    z.object({
      amount: z.number().int(),
      reason: z.string(),
      method: z.string(),
      at: z.iso.datetime(),
      by: z.string(),
    }),
  ),
  /** Newest first. At most one is QUEUED or BOOKED at a time. */
  shipments: z.array(
    z.object({
      id: Id,
      courier: z.enum(['MOCK', 'PATHAO', 'STEADFAST', 'REDX', 'MANUAL']),
      carrier: z.string(),
      bookingStatus: z.enum(['NOT_BOOKED', 'QUEUED', 'BOOKED', 'FAILED', 'CANCELLED']),
      consignmentId: z.string().nullable(),
      trackingCode: z.string().nullable(),
      trackingStatus: z.string().nullable(),
      rawStatus: z.string().nullable(),
      codAmount: z.number().int(),
      bookedAt: z.iso.datetime().nullable(),
      lastSyncedAt: z.iso.datetime().nullable(),
      createdAt: z.iso.datetime(),
    }),
  ),
  timeline: z.array(
    z.object({
      at: z.iso.datetime(),
      kind: z.enum(['status', 'payment', 'activity']),
      text: z.string(),
      note: z.string().nullable(),
      by: z.string(),
    }),
  ),
});

const StatusChangeBody = z.object({
  to: OrderStatus,
  note: Note,
  cancelReason: z.string().trim().max(300).optional(),
  /** DELIVERED -> RETURNED with printed items: staff confirm the items are faulty (A-105). */
  faulty: z.boolean().optional(),
});

export function adminOrdersRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  auth: AuthServices,
  links: OrderLinkCodec,
): Router {
  const router = Router();
  const mount = '/admin/orders';
  const tags = ['admin-orders'];
  const ridOpt = (req: Request) => requestId(req);

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/',
      access: access.staff('ORDERS_VIEW'),
      summary:
        'Orders, newest first. Search by order number, name or (with full customer access) phone. queue=phone-confirm lists risky orders to call, oldest first.',
      tags,
      query: z.object({
        q: z.string().trim().max(100).optional(),
        status: OrderStatus.optional(),
        queue: z.enum(['phone-confirm']).optional(),
        page: z.coerce.number().int().min(1).max(1000).default(1),
      }),
      response: z.object({
        items: z.array(
          z.object({
            id: Id,
            orderNumber: z.string(),
            placedAt: z.iso.datetime(),
            status: OrderStatus,
            paymentStatus: PaymentStatus,
            channel: Channel,
            customerName: z.string(),
            customerPhone: z.string().nullable(),
            district: z.string(),
            total: z.number().int(),
            itemCount: z.number().int(),
            riskScore: z.number().int(),
            awaitingPhoneCheck: z.boolean(),
          }),
        ),
        total: z.number().int(),
        page: z.number().int(),
        pageSize: z.number().int(),
      }),
    },
    async ({ query }, { res, auth: staff }) => {
      res.setHeader('Cache-Control', 'no-store');
      return listAdminOrders(prisma, query, staff.permissions.has('CUSTOMERS_VIEW_FULL'));
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/variant-search',
      access: access.staff('ORDERS_CREATE_MANUAL'),
      summary: 'Sizes on sale, by product name or SKU, for a manual order.',
      tags,
      query: z.object({ q: z.string().trim().min(2).max(100) }),
      response: z.object({
        items: z.array(
          z.object({
            variantId: Id,
            productName: z.string(),
            sku: z.string(),
            size: z.string(),
            colour: z.string(),
            price: z.number().int(),
            stockQty: z.number().int(),
            printing: z
              .object({
                price: z.number().int(),
                nameMaxLength: z.number().int(),
                numberMax: z.number().int(),
              })
              .nullable(),
          }),
        ),
      }),
    },
    async ({ query }, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return { items: await searchVariantsForOrder(prisma, query.q) };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/manual',
      access: access.staff('ORDERS_CREATE_MANUAL'),
      summary:
        'A phone or walk-in order (FR-11). Priced on the server; send the total shown as expectedTotal. Repeats with the same idempotencyKey return the first order.',
      tags,
      body: z
        .object({
          idempotencyKey: z.uuid(),
          channel: z.enum(['MANUAL_PHONE', 'MANUAL_WALK_IN']),
          name: z.string().trim().min(2).max(100),
          phone: z.string().trim().min(10).max(20),
          email: z.email().max(254).optional(),
          upazilaId: z.number().int().positive(),
          addressLine: z.string().trim().min(5).max(300),
          deliveryInstructions: z.string().trim().max(300).optional(),
          items: z
            .array(
              z
                .object({
                  variantId: Id,
                  qty: z.number().int().min(1).max(100),
                  print: PrintRequestSchema.nullable().optional(),
                })
                .strict(),
            )
            .min(1)
            .max(50),
          expectedTotal: z.number().int().min(0),
        })
        .strict(),
      response: z.object({
        id: Id,
        orderNumber: z.string(),
        total: z.number().int(),
        replayed: z.boolean(),
      }),
      successStatus: 201,
    },
    async ({ body }, { auth: staff }) =>
      createManualOrder(prisma, links, body, staff.actor, auth.now()),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/manual/quote',
      access: access.staff('ORDERS_CREATE_MANUAL'),
      summary: 'Prices a manual order without creating it, so staff can read the total out.',
      tags,
      body: z
        .object({
          upazilaId: z.number().int().positive(),
          items: z
            .array(
              z
                .object({
                  variantId: Id,
                  qty: z.number().int().min(1).max(100),
                  print: PrintRequestSchema.nullable().optional(),
                })
                .strict(),
            )
            .min(1)
            .max(50),
        })
        .strict(),
      response: z.object({
        subtotal: z.number().int(),
        discountTotal: z.number().int(),
        deliveryFee: z.number().int(),
        total: z.number().int(),
      }),
    },
    async ({ body }) => quoteManualOrder(prisma, body, auth.now()),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/bulk-status',
      access: access.staff('ORDERS_UPDATE'),
      summary:
        'Moves up to 100 orders to one status (A-18). Each order is checked on its own; the result lists failures.',
      tags,
      body: StatusChangeBody.extend({ orderIds: z.array(Id).min(1).max(100) }).strict(),
      response: z.object({
        results: z.array(
          z.object({
            orderId: Id,
            orderNumber: z.string().nullable(),
            ok: z.boolean(),
            code: z.string().nullable(),
            message: z.string().nullable(),
          }),
        ),
      }),
    },
    async ({ body }, { req, auth: staff }) =>
      bulkChangeStatus(prisma, body.orderIds, body, staff.actor, auth.now(), ridOpt(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/export',
      access: access.staff('ORDERS_VIEW'),
      summary: `The chosen orders (up to ${String(BULK_MAX)}) as CSV, in the order given. Contact details only with full customer access.`,
      tags,
      body: z.object({ orderIds: z.array(Id).min(1).max(BULK_MAX) }).strict(),
      response: z.undefined(),
      responseType: 'csv',
    },
    async ({ body }, { req, res, auth: staff }) => {
      const fullContact = staff.permissions.has('CUSTOMERS_VIEW_FULL');
      const ids = [...new Set(body.orderIds)];
      const { csv, count } = await ordersCsv(prisma, ids, fullContact);
      // Customer data leaving the system is worth a trace (A-108).
      await prisma.$transaction((tx) =>
        writeAudit(tx, {
          actor: staff.actor,
          action: 'orders.export',
          entity: 'Order',
          entityId: 'csv-export',
          after: { count, fullContact },
          requestId: ridOpt(req) ?? null,
        }),
      );
      const date = auth.now().toISOString().slice(0, 10);
      res
        .status(200)
        .setHeader('Cache-Control', 'no-store')
        .setHeader('Content-Type', 'text/csv; charset=utf-8')
        .setHeader('Content-Disposition', `attachment; filename="zyrocommerce-orders-${date}.csv"`)
        .send(csv);
      return undefined;
    },
  );

  const detail = async (id: string, fullContact: boolean) =>
    loadAdminOrder(prisma, id, { fullContact, now: auth.now() });

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/:id',
      access: access.staff('ORDERS_VIEW'),
      summary: 'One order with items, payment, risk and its full timeline.',
      tags,
      params: z.object({ id: Id }),
      response: AdminOrderSchema,
    },
    async ({ params }, { res, auth: staff }) => {
      res.setHeader('Cache-Control', 'no-store');
      return detail(params.id, staff.permissions.has('CUSTOMERS_VIEW_FULL'));
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/:id/status',
      access: access.staff('ORDERS_UPDATE'),
      summary: 'Changes the order status. Cancelling needs a reason. Audited.',
      tags,
      params: z.object({ id: Id }),
      body: StatusChangeBody.strict(),
      response: AdminOrderSchema,
    },
    async ({ params, body }, { req, auth: staff }) => {
      await changeStatusAsStaff(prisma, params.id, body, staff.actor, auth.now(), ridOpt(req));
      return detail(params.id, staff.permissions.has('CUSTOMERS_VIEW_FULL'));
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/:id/phone-check',
      access: access.staff('ORDERS_UPDATE', 'CUSTOMERS_VIEW_FULL'),
      summary:
        'Result of calling a risky order’s customer: CONFIRMED (and confirm the order), NO_ANSWER, or REJECTED (cancels).',
      tags,
      params: z.object({ id: Id }),
      body: z
        .object({
          result: z.enum(['CONFIRMED', 'NO_ANSWER', 'REJECTED']),
          note: Note,
          confirmOrder: z.boolean().default(true),
        })
        .strict(),
      response: AdminOrderSchema,
    },
    async ({ params, body }, { req, auth: staff }) => {
      await recordPhoneCheck(prisma, params.id, body, staff.actor, auth.now(), ridOpt(req));
      return detail(params.id, true);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/:id/cash-received',
      access: access.staff('ORDERS_UPDATE'),
      summary: 'Records the COD cash for a delivered order and marks it paid. Audited.',
      tags,
      params: z.object({ id: Id }),
      response: AdminOrderSchema,
    },
    async ({ params }, { req, auth: staff }) => {
      await recordCashReceived(prisma, params.id, staff.actor, ridOpt(req));
      return detail(params.id, staff.permissions.has('CUSTOMERS_VIEW_FULL'));
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/:id/refunds',
      access: access.staff('REFUNDS_MANAGE'),
      summary: 'Records money given back for a paid order (never more than was paid). Audited.',
      tags,
      params: z.object({ id: Id }),
      body: z
        .object({
          amount: z.number().int().min(1).max(100_000_000),
          reason: z.string().trim().min(3).max(300),
          method: z.enum(REFUND_METHODS),
        })
        .strict(),
      response: AdminOrderSchema,
    },
    async ({ params, body }, { req, auth: staff }) => {
      await recordRefund(prisma, params.id, body, staff.actor, ridOpt(req));
      return detail(params.id, staff.permissions.has('CUSTOMERS_VIEW_FULL'));
    },
  );

  return router;
}
