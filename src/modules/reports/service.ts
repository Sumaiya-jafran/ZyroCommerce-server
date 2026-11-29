/**
 * Reports (FR-17). Dates are Bangladesh calendar days (Asia/Dhaka, UTC+6, no daylight saving).
 * "Sales" counts orders placed in the range that were not cancelled or returned (A-80); it is
 * what the shop expects to collect, not cash received.
 */
import { DEFAULT_LOW_STOCK_THRESHOLD } from '../catalog/service.js';
import { csvRow } from '../../lib/csv.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { formatBdMobile } from '../../domain/phone.js';

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_RANGE_DAYS = 366;
const NOT_SALES = ['CANCELLED', 'RETURNED'] as const;
const OPEN_STATUSES = ['PENDING', 'CONFIRMED', 'PROCESSING', 'ON_HOLD'] as const;

export interface DateRange {
  from: string; // YYYY-MM-DD, Dhaka
  to: string; // inclusive
  start: Date; // UTC instant of from 00:00 Dhaka
  end: Date; // UTC instant of the day after `to`, 00:00 Dhaka (exclusive)
}

/** Today in Dhaka as YYYY-MM-DD. */
export function dhakaDate(at: Date): string {
  return new Date(at.getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 10);
}

function dhakaMidnight(day: string): Date {
  return new Date(Date.parse(`${day}T00:00:00Z`) - DHAKA_OFFSET_MS);
}

/** Resolves a range; defaults to the last 30 days including today. */
export function resolveRange(now: Date, from?: string, to?: string): DateRange {
  const toDay = to ?? dhakaDate(now);
  const fromDay = from ?? dhakaDate(new Date(dhakaMidnight(toDay).getTime() - 29 * DAY_MS));
  const start = dhakaMidnight(fromDay);
  const end = new Date(dhakaMidnight(toDay).getTime() + DAY_MS);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    throw new AppError(422, 'INVALID_RANGE', 'The start date must be on or before the end date');
  }
  if ((end.getTime() - start.getTime()) / DAY_MS > MAX_RANGE_DAYS) {
    throw new AppError(422, 'RANGE_TOO_LONG', `Pick at most ${String(MAX_RANGE_DAYS)} days`);
  }
  return { from: fromDay, to: toDay, start, end };
}

/** Every day in the range, so days without orders show as zero. */
function daysOf(range: DateRange): string[] {
  const days: string[] = [];
  for (let t = range.start.getTime(); t < range.end.getTime(); t += DAY_MS) {
    days.push(dhakaDate(new Date(t)));
  }
  return days;
}

export async function kpis(prisma: PrismaClient, range: DateRange, full: boolean) {
  const placed = { placedAt: { gte: range.start, lt: range.end } };
  const [ordersPlaced, cancelled, sales, openOrders, awaitingPhoneCheck, stock] = await Promise.all(
    [
      prisma.order.count({ where: placed }),
      prisma.order.count({ where: { ...placed, status: 'CANCELLED' } }),
      prisma.order.aggregate({
        where: { ...placed, status: { notIn: [...NOT_SALES] } },
        _sum: { total: true },
        _count: true,
      }),
      prisma.order.count({ where: { status: { in: [...OPEN_STATUSES] } } }),
      prisma.order.count({
        where: {
          needsPhoneConfirm: true,
          phoneConfirmedAt: null,
          status: { in: ['PENDING', 'ON_HOLD'] },
        },
      }),
      stockCounts(prisma),
    ],
  );
  const salesTotal = sales._sum.total ?? 0;
  return {
    from: range.from,
    to: range.to,
    ordersPlaced,
    ordersCancelled: cancelled,
    /** Orders not yet shipped or cancelled, right now. */
    openOrders,
    awaitingPhoneCheck,
    lowStockSizes: stock.low,
    outOfStockSizes: stock.out,
    /** Money figures need full reports access (A-11). */
    sales: full ? salesTotal : null,
    averageOrderValue: full ? (sales._count > 0 ? Math.round(salesTotal / sales._count) : 0) : null,
  };
}

async function stockCounts(prisma: PrismaClient) {
  const rows = await prisma.$queryRaw<{ low: bigint; out: bigint }[]>`
    SELECT
      count(*) FILTER (WHERE v."stockQty" > 0 AND v."stockQty" <= coalesce(v."lowStockThreshold", ${DEFAULT_LOW_STOCK_THRESHOLD}))::bigint AS low,
      count(*) FILTER (WHERE v."stockQty" = 0)::bigint AS out
    FROM "ProductVariant" v JOIN "Product" p ON p."id" = v."productId"
    WHERE v."isActive" AND p."status" = 'PUBLISHED'`;
  return { low: Number(rows[0]?.low ?? 0), out: Number(rows[0]?.out ?? 0) };
}

export async function salesByDay(prisma: PrismaClient, range: DateRange) {
  const rows = await prisma.$queryRaw<
    {
      day: string;
      orders: bigint;
      units: bigint;
      sales: bigint;
      delivery: bigint;
      cancelled: bigint;
    }[]
  >`
    -- placedAt is stored as UTC without a zone: mark it UTC, then read it in Dhaka.
    SELECT to_char((o."placedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') AS day,
      count(*) FILTER (WHERE o."status" NOT IN ('CANCELLED', 'RETURNED'))::bigint AS orders,
      coalesce(sum(i.units) FILTER (WHERE o."status" NOT IN ('CANCELLED', 'RETURNED')), 0)::bigint AS units,
      coalesce(sum(o."total") FILTER (WHERE o."status" NOT IN ('CANCELLED', 'RETURNED')), 0)::bigint AS sales,
      coalesce(sum(o."deliveryFee") FILTER (WHERE o."status" NOT IN ('CANCELLED', 'RETURNED')), 0)::bigint AS delivery,
      count(*) FILTER (WHERE o."status" = 'CANCELLED')::bigint AS cancelled
    FROM "Order" o
    JOIN (SELECT "orderId", sum("qty") AS units FROM "OrderItem" GROUP BY "orderId") i ON i."orderId" = o."id"
    WHERE o."placedAt" >= ${range.start} AND o."placedAt" < ${range.end}
    GROUP BY 1`;
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const days = daysOf(range).map((day) => {
    const r = byDay.get(day);
    return {
      day,
      orders: Number(r?.orders ?? 0),
      units: Number(r?.units ?? 0),
      sales: Number(r?.sales ?? 0),
      deliveryFees: Number(r?.delivery ?? 0),
      cancelled: Number(r?.cancelled ?? 0),
    };
  });
  const totals = days.reduce(
    (t, d) => ({
      orders: t.orders + d.orders,
      units: t.units + d.units,
      sales: t.sales + d.sales,
      deliveryFees: t.deliveryFees + d.deliveryFees,
      cancelled: t.cancelled + d.cancelled,
    }),
    { orders: 0, units: 0, sales: 0, deliveryFees: 0, cancelled: 0 },
  );
  return { from: range.from, to: range.to, days, totals };
}

export async function topProducts(prisma: PrismaClient, range: DateRange, limit = 20) {
  const rows = await prisma.$queryRaw<
    { productSlug: string; productName: string; units: bigint; sales: bigint; orders: bigint }[]
  >`
    SELECT i."productSlug", max(i."productName") AS "productName",
      sum(i."qty")::bigint AS units, sum(i."lineTotal")::bigint AS sales,
      count(DISTINCT o."id")::bigint AS orders
    FROM "OrderItem" i JOIN "Order" o ON o."id" = i."orderId"
    WHERE o."placedAt" >= ${range.start} AND o."placedAt" < ${range.end}
      AND o."status" NOT IN ('CANCELLED', 'RETURNED')
    GROUP BY i."productSlug"
    ORDER BY units DESC, sales DESC, i."productSlug"
    LIMIT ${limit}`;
  return {
    from: range.from,
    to: range.to,
    items: rows.map((r) => ({
      productSlug: r.productSlug,
      productName: r.productName,
      units: Number(r.units),
      sales: Number(r.sales),
      orders: Number(r.orders),
    })),
  };
}

/** Sold-out and low sizes of products on sale, with units sold in the range (stock-out report). */
export async function stockReport(prisma: PrismaClient, range: DateRange) {
  const rows = await prisma.$queryRaw<
    {
      variantId: string;
      productId: string;
      productName: string;
      sku: string;
      size: string;
      colour: string;
      stockQty: number;
      threshold: number;
      sold: bigint;
    }[]
  >`
    SELECT v."id" AS "variantId", p."id" AS "productId", p."name" AS "productName", v."sku",
      v."size", v."colour", v."stockQty",
      coalesce(v."lowStockThreshold", ${DEFAULT_LOW_STOCK_THRESHOLD})::int AS threshold,
      coalesce((
        SELECT sum(i."qty") FROM "OrderItem" i JOIN "Order" o ON o."id" = i."orderId"
        WHERE i."variantId" = v."id" AND o."placedAt" >= ${range.start} AND o."placedAt" < ${range.end}
          AND o."status" NOT IN ('CANCELLED', 'RETURNED')
      ), 0)::bigint AS sold
    FROM "ProductVariant" v JOIN "Product" p ON p."id" = v."productId"
    WHERE v."isActive" AND p."status" = 'PUBLISHED'
      AND v."stockQty" <= coalesce(v."lowStockThreshold", ${DEFAULT_LOW_STOCK_THRESHOLD})
    ORDER BY v."stockQty" ASC, sold DESC, p."name", v."sku"
    LIMIT 500`;
  return {
    from: range.from,
    to: range.to,
    items: rows.map((r) => ({
      variantId: r.variantId,
      productId: r.productId,
      productName: r.productName,
      sku: r.sku,
      size: r.size,
      colour: r.colour,
      stockQty: r.stockQty,
      lowStockThreshold: r.threshold,
      soldInRange: Number(r.sold),
    })),
  };
}

const taka = (paisa: number) => (paisa / 100).toFixed(2);

/** UTF-8 with a byte-order mark so Excel reads Bangla names correctly. */
function csvFile(lines: string[]): string {
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function salesCsv(report: Awaited<ReturnType<typeof salesByDay>>): string {
  return csvFile([
    csvRow(['Date', 'Orders', 'Items', 'Sales (Tk)', 'Delivery fees (Tk)', 'Cancelled orders']),
    ...report.days.map((d) =>
      csvRow([d.day, d.orders, d.units, taka(d.sales), taka(d.deliveryFees), d.cancelled]),
    ),
  ]);
}

export function topProductsCsv(report: Awaited<ReturnType<typeof topProducts>>): string {
  return csvFile([
    csvRow(['Product', 'Items sold', 'Orders', 'Sales (Tk)']),
    ...report.items.map((p) => csvRow([p.productName, p.units, p.orders, taka(p.sales)])),
  ]);
}

export function stockCsv(report: Awaited<ReturnType<typeof stockReport>>): string {
  return csvFile([
    csvRow(['Product', 'SKU', 'Size', 'Colour', 'In stock', 'Low-stock level', 'Sold in range']),
    ...report.items.map((v) =>
      csvRow([
        v.productName,
        v.sku,
        v.size,
        v.colour,
        v.stockQty,
        v.lowStockThreshold,
        v.soldInRange,
      ]),
    ),
  ]);
}

/**
 * Orders placed in the range as CSV. Phone and address only with full customer access (A-11);
 * at most 10,000 rows per file.
 */
export async function ordersCsv(prisma: PrismaClient, range: DateRange, withContact: boolean) {
  const orders = await prisma.order.findMany({
    where: { placedAt: { gte: range.start, lt: range.end } },
    orderBy: { placedAt: 'asc' },
    take: 10_000,
    select: {
      orderNumber: true,
      placedAt: true,
      channel: true,
      status: true,
      paymentStatus: true,
      customerName: true,
      customerPhone: true,
      district: true,
      upazila: true,
      addressLine: true,
      subtotal: true,
      deliveryFee: true,
      discountTotal: true,
      total: true,
      items: { select: { qty: true } },
    },
  });
  const header = [
    'Order',
    'Placed (Dhaka)',
    'Channel',
    'Status',
    'Payment',
    'Customer',
    ...(withContact ? ['Phone', 'Address', 'Upazila'] : []),
    'District',
    'Items',
    'Subtotal (Tk)',
    'Delivery (Tk)',
    'Discount (Tk)',
    'Total (Tk)',
  ];
  return csvFile([
    csvRow(header),
    ...orders.map((o) =>
      csvRow([
        o.orderNumber,
        new Date(o.placedAt.getTime() + DHAKA_OFFSET_MS)
          .toISOString()
          .slice(0, 16)
          .replace('T', ' '),
        o.channel,
        o.status,
        o.paymentStatus,
        o.customerName,
        ...(withContact ? [formatBdMobile(o.customerPhone), o.addressLine, o.upazila] : []),
        o.district,
        o.items.reduce((sum, i) => sum + i.qty, 0),
        taka(o.subtotal),
        taka(o.deliveryFee),
        taka(o.discountTotal),
        taka(o.total),
      ]),
    ),
  ]);
}
