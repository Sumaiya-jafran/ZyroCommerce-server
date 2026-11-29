import type { Response } from 'express';
import { Router } from 'express';
import { z } from 'zod';

import { defineRoute, type RouteRegistry } from '../../http/route.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import {
  kpis,
  ordersCsv,
  resolveRange,
  salesByDay,
  salesCsv,
  stockCsv,
  stockReport,
  topProducts,
  topProductsCsv,
} from './service.js';

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const RangeQuery = z.object({ from: Day.optional(), to: Day.optional() });
const Int = z.number().int();

function sendCsv(res: Response, name: string, from: string, to: string, csv: string): void {
  res
    .status(200)
    .setHeader('Cache-Control', 'no-store')
    .setHeader('Content-Type', 'text/csv; charset=utf-8')
    .setHeader(
      'Content-Disposition',
      `attachment; filename="zyrocommerce-${name}-${from}-to-${to}.csv"`,
    )
    .send(csv);
}

/**
 * FR-17. Limited reports (KPI counts, stock) need REPORTS_LIMITED; money figures need
 * REPORTS_FULL (A-11). Dates are Bangladesh days, from and to inclusive, at most 366 days.
 */
export function reportsRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  now: () => Date,
): Router {
  const router = Router();
  const mount = '/admin/reports';
  const tags = ['admin-reports'];
  const limited = access.staff('REPORTS_LIMITED');
  const full = access.staff('REPORTS_FULL');

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/kpis',
      access: limited,
      summary: 'KPI cards: orders, sales (full access only), open orders, low and sold-out sizes.',
      tags,
      query: RangeQuery,
      response: z.object({
        from: Day,
        to: Day,
        ordersPlaced: Int,
        ordersCancelled: Int,
        openOrders: Int,
        awaitingPhoneCheck: Int,
        lowStockSizes: Int,
        outOfStockSizes: Int,
        sales: Int.nullable(),
        averageOrderValue: Int.nullable(),
      }),
    },
    async ({ query }, { res, auth }) => {
      res.setHeader('Cache-Control', 'no-store');
      return kpis(
        prisma,
        resolveRange(now(), query.from, query.to),
        auth.permissions.has('REPORTS_FULL'),
      );
    },
  );

  const SalesSchema = z.object({
    from: Day,
    to: Day,
    days: z.array(
      z.object({
        day: Day,
        orders: Int,
        units: Int,
        sales: Int,
        deliveryFees: Int,
        cancelled: Int,
      }),
    ),
    totals: z.object({ orders: Int, units: Int, sales: Int, deliveryFees: Int, cancelled: Int }),
  });
  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/sales',
      access: full,
      summary:
        'Sales per day: orders, items, sales and delivery fees (cancelled and returned orders left out).',
      tags,
      query: RangeQuery,
      response: SalesSchema,
    },
    async ({ query }, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return salesByDay(prisma, resolveRange(now(), query.from, query.to));
    },
  );

  const TopSchema = z.object({
    from: Day,
    to: Day,
    items: z.array(
      z.object({
        productSlug: z.string(),
        productName: z.string(),
        units: Int,
        sales: Int,
        orders: Int,
      }),
    ),
  });
  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/top-products',
      access: full,
      summary: 'The 20 best-selling products by items sold.',
      tags,
      query: RangeQuery,
      response: TopSchema,
    },
    async ({ query }, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return topProducts(prisma, resolveRange(now(), query.from, query.to));
    },
  );

  const StockSchema = z.object({
    from: Day,
    to: Day,
    items: z.array(
      z.object({
        variantId: z.uuid(),
        productId: z.uuid(),
        productName: z.string(),
        sku: z.string(),
        size: z.string(),
        colour: z.string(),
        stockQty: Int,
        lowStockThreshold: Int,
        soldInRange: Int,
      }),
    ),
  });
  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/stock',
      access: limited,
      summary:
        'Stock-out report: sold-out and low sizes of products on sale, with items sold in the range.',
      tags,
      query: RangeQuery,
      response: StockSchema,
    },
    async ({ query }, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return stockReport(prisma, resolveRange(now(), query.from, query.to));
    },
  );

  const csvRoute = (
    path: string,
    accessRule: typeof full,
    summary: string,
    build: (
      range: ReturnType<typeof resolveRange>,
      permissions: ReadonlySet<string>,
    ) => Promise<string>,
    name: string,
  ) => {
    defineRoute(
      router,
      registry,
      mount,
      {
        method: 'get',
        path,
        access: accessRule,
        summary,
        tags,
        query: RangeQuery,
        response: z.undefined(),
        responseType: 'csv',
      },
      async ({ query }, { res, auth }) => {
        const range = resolveRange(now(), query.from, query.to);
        sendCsv(res, name, range.from, range.to, await build(range, auth.permissions));
        return undefined;
      },
    );
  };

  csvRoute(
    '/sales.csv',
    full,
    'Sales per day as CSV (taka).',
    async (r) => salesCsv(await salesByDay(prisma, r)),
    'sales',
  );
  csvRoute(
    '/top-products.csv',
    full,
    'Best sellers as CSV (taka).',
    async (r) => topProductsCsv(await topProducts(prisma, r)),
    'top-products',
  );
  csvRoute(
    '/stock.csv',
    limited,
    'Stock-out report as CSV.',
    async (r) => stockCsv(await stockReport(prisma, r)),
    'stock',
  );
  csvRoute(
    '/orders.csv',
    access.staff('REPORTS_FULL', 'ORDERS_VIEW'),
    'Orders placed in the range as CSV. Phone and address only with full customer access.',
    (r, permissions) => ordersCsv(prisma, r, permissions.has('CUSTOMERS_VIEW_FULL')),
    'orders',
  );

  return router;
}
