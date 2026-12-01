import { z } from 'zod';

import { formatBdMobile } from '../../domain/phone.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { shipmentCarrier } from '../courier/labels.js';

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

/** What a customer sees about their own order. Staff-only fields (risk, notes) are never included. */
export const OrderViewSchema = z.object({
  orderNumber: z.string(),
  placedAt: z.iso.datetime(),
  status: OrderStatus,
  paymentStatus: PaymentStatus,
  paymentMethod: z.enum(['COD', 'ONLINE']),
  customer: z.object({ name: z.string(), phone: z.string(), email: z.string().nullable() }),
  address: z.object({
    division: z.string(),
    district: z.string(),
    upazila: z.string(),
    line: z.string(),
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
  /** The parcel's courier and tracking code once it is booked; null before that. */
  shipment: z
    .object({
      carrier: z.string(),
      trackingCode: z.string().nullable(),
      trackingStatus: z.string().nullable(),
    })
    .nullable(),
  /** Status changes, oldest first. Who made them is not shown to customers. */
  timeline: z.array(z.object({ status: OrderStatus, at: z.iso.datetime() })),
});

export type OrderView = z.input<typeof OrderViewSchema>;

export const orderViewInclude = {
  items: { orderBy: { id: 'asc' as const } },
  statusEvents: { orderBy: { createdAt: 'asc' as const } },
  shipments: {
    where: { bookingStatus: 'BOOKED' as const },
    orderBy: { bookedAt: 'desc' as const },
    take: 1,
  },
} satisfies Prisma.OrderInclude;

type OrderWithView = Prisma.OrderGetPayload<{ include: typeof orderViewInclude }>;

export function toOrderView(order: OrderWithView): OrderView {
  return {
    orderNumber: order.orderNumber,
    placedAt: order.placedAt.toISOString(),
    status: order.status,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    customer: {
      name: order.customerName,
      phone: formatBdMobile(order.customerPhone),
      email: order.customerEmail,
    },
    address: {
      division: order.division,
      district: order.district,
      upazila: order.upazila,
      line: order.addressLine,
      deliveryInstructions: order.deliveryInstructions,
    },
    items: order.items.map((item) => ({
      productName: item.productName,
      productSlug: item.productSlug,
      sku: item.sku,
      size: item.size,
      colour: item.colour,
      imageUrl: item.imageUrl,
      qty: item.qty,
      unitPrice: item.unitPrice,
      originalUnitPrice: item.originalUnitPrice,
      discount: item.discount,
      offerTitle: item.offerTitle,
      printText: item.printText,
      printName: item.printName,
      printNumber: item.printNumber,
      printFee: item.printFee,
      lineTotal: item.lineTotal,
    })),
    subtotal: order.subtotal,
    deliveryFee: order.deliveryFee,
    discountTotal: order.discountTotal,
    coupon: order.couponCode ? { code: order.couponCode, discount: order.couponDiscount } : null,
    total: order.total,
    shipment: order.shipments[0]
      ? {
          carrier: shipmentCarrier(order.shipments[0]),
          trackingCode: order.shipments[0].trackingCode,
          trackingStatus: order.shipments[0].trackingStatus,
        }
      : null,
    timeline: order.statusEvents.map((e) => ({
      status: e.toStatus,
      at: e.createdAt.toISOString(),
    })),
  };
}
