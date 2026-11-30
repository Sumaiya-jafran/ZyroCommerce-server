/**
 * Writes a new order with its purchase-time snapshot (build rule 4) and reserves its stock
 * (D-03). Shared by storefront checkout and staff manual orders, so both record orders the same
 * way. Runs inside the caller's transaction.
 */
import type { Actor } from '../../domain/actor.js';
import type { PriceQuote, PricingVariant } from '../../domain/pricing.js';
import type { RiskResult } from '../../domain/risk.js';
import type { OrderChannel } from '../../generated/prisma/enums.js';
import type { Tx } from '../../lib/prisma.js';
import { blankToNull } from '../../lib/text.js';
import { reserveStock } from '../inventory/service.js';
import { newOrderNumber, type OrderLinkCodec } from './identifiers.js';

export type SnapshotVariant = PricingVariant & { productSlug: string; imageUrl: string | null };

/** Variants with what an order snapshot and the price calculation need. */
export async function loadOrderVariants(
  tx: Tx,
  ids: string[],
): Promise<Map<string, SnapshotVariant>> {
  const variants = await tx.productVariant.findMany({
    where: { id: { in: ids } },
    include: {
      product: {
        include: {
          images: {
            orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }],
            take: 1,
            select: { url: true },
          },
        },
      },
    },
  });
  return new Map(
    variants.map((v) => [
      v.id,
      {
        id: v.id,
        sku: v.sku,
        size: v.size,
        colour: v.colour,
        price: v.price,
        isActive: v.isActive,
        product: {
          id: v.product.id,
          name: v.product.name,
          status: v.product.status,
          originalPrice: v.product.originalPrice,
          salePrice: v.product.salePrice,
        },
        productSlug: v.product.slug,
        imageUrl: v.product.images[0]?.url ?? null,
      },
    ]),
  );
}

export interface DeliveryPlace {
  id: number;
  name: string;
  districtId: number;
  district: { name: string; division: { name: string } };
}

export interface NewOrder {
  channel: OrderChannel;
  actor: Actor;
  userId: string | null;
  customerId: string;
  createdById: string | null;
  name: string;
  phone: string;
  email: string | null;
  upazila: DeliveryPlace;
  addressLine: string;
  deliveryInstructions: string | null | undefined;
  priced: PriceQuote;
  variants: Map<string, SnapshotVariant>;
  risk: RiskResult;
  placedAt: Date;
}

export async function insertOrder(
  tx: Tx,
  links: OrderLinkCodec,
  input: NewOrder,
): Promise<{ id: string; orderNumber: string }> {
  const { priced, actor } = input;
  const orderNumber = newOrderNumber();
  const order = await tx.order.create({
    data: {
      orderNumber,
      lookupTokenHash: links.hash(links.token(orderNumber)),
      channel: input.channel,
      userId: input.userId,
      customerId: input.customerId,
      createdById: input.createdById,
      paymentMethod: 'COD',
      customerName: input.name,
      customerPhone: input.phone,
      customerEmail: input.email,
      division: input.upazila.district.division.name,
      district: input.upazila.district.name,
      upazila: input.upazila.name,
      addressLine: input.addressLine.trim(),
      deliveryInstructions: blankToNull(input.deliveryInstructions ?? undefined),
      districtId: input.upazila.districtId,
      upazilaId: input.upazila.id,
      subtotal: priced.subtotal,
      deliveryFee: priced.deliveryFee,
      discountTotal: priced.discountTotal,
      couponId: priced.coupon?.id ?? null,
      couponCode: priced.coupon?.code ?? null,
      couponDiscount: priced.coupon?.discount ?? 0,
      total: priced.total,
      riskScore: input.risk.score,
      riskReasons: input.risk.reasons,
      needsPhoneConfirm: input.risk.needsPhoneConfirm,
      placedAt: input.placedAt,
      items: {
        create: priced.lines.map((line) => {
          const variant = input.variants.get(line.variantId);
          return {
            variantId: line.variantId,
            productName: line.productName,
            productSlug: variant?.productSlug ?? '',
            sku: line.sku,
            size: line.size,
            colour: line.colour,
            imageUrl: variant?.imageUrl ?? null,
            originalUnitPrice: line.originalUnitPrice,
            unitPrice: line.unitPrice,
            discount: line.discount,
            offerId: line.offerId,
            offerTitle: line.offerTitle,
            qty: line.qty,
            printFee: line.printFee,
            lineTotal: line.lineTotal,
          };
        }),
      },
      statusEvents: {
        create: { fromStatus: null, toStatus: 'PENDING', actorType: actor.type, actorId: actor.id },
      },
      paymentEvents: {
        create: { fromStatus: null, toStatus: 'UNPAID', actorType: actor.type, actorId: actor.id },
      },
    },
    select: { id: true, orderNumber: true },
  });

  // One conditional update per variant; throws (and rolls back) if any is short.
  await reserveStock(tx, {
    orderId: order.id,
    lines: priced.lines.map((l) => ({ variantId: l.variantId, qty: l.qty })),
    actor,
    expiresAt: null,
  });
  return order;
}
