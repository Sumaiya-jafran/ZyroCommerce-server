/**
 * Live offers (A-97): ACTIVE offers whose window contains "now". Pricing, the catalogue and the
 * storefront all read them through here, so they agree on what is on offer.
 */
import { z } from 'zod';

import type { LiveOffer, OfferRule } from '../../domain/offers.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';

export const liveOfferWhere = (now: Date) =>
  ({
    status: 'ACTIVE',
    startsAt: { lte: now },
    endsAt: { gt: now },
  }) satisfies Prisma.OfferWhereInput;

/** What a shopper needs to describe an offer: its rule, title, link and end time. */
export const offerSummarySelect = {
  id: true,
  slug: true,
  title: true,
  type: true,
  percentOff: true,
  buyQty: true,
  getQty: true,
  getPercentOff: true,
  bundleSize: true,
  bundlePrice: true,
  startsAt: true,
  endsAt: true,
} satisfies Prisma.OfferSelect;

type OfferRow = Prisma.OfferGetPayload<{ select: typeof offerSummarySelect }>;

export interface OfferSummary {
  slug: string;
  title: string;
  type: 'PERCENT_OFF' | 'BOGO' | 'BUNDLE';
  percentOff: number | null;
  buyQty: number | null;
  getQty: number | null;
  getPercentOff: number | null;
  bundleSize: number | null;
  bundlePrice: number | null;
  /** ISO time; shown as a countdown. */
  endsAt: string;
}

export const OfferSummarySchema = z.object({
  slug: z.string(),
  title: z.string(),
  type: z.enum(['PERCENT_OFF', 'BOGO', 'BUNDLE']),
  percentOff: z.number().int().nullable(),
  buyQty: z.number().int().nullable(),
  getQty: z.number().int().nullable(),
  getPercentOff: z.number().int().nullable(),
  bundleSize: z.number().int().nullable(),
  bundlePrice: z.number().int().nullable(),
  endsAt: z.iso.datetime(),
});

export function toOfferSummary(row: OfferRow): OfferSummary {
  return {
    slug: row.slug,
    title: row.title,
    type: row.type,
    percentOff: row.percentOff,
    buyQty: row.buyQty,
    getQty: row.getQty,
    getPercentOff: row.getPercentOff,
    bundleSize: row.bundleSize,
    bundlePrice: row.bundlePrice,
    endsAt: row.endsAt.toISOString(),
  };
}

/** The pricing rule stored on an offer row. The database CHECK guarantees the fields are set. */
export function ruleOf(row: OfferRow): OfferRule {
  switch (row.type) {
    case 'PERCENT_OFF':
      return { type: 'PERCENT_OFF', percentOff: row.percentOff ?? 0 };
    case 'BOGO':
      return {
        type: 'BOGO',
        buyQty: row.buyQty ?? 1,
        getQty: row.getQty ?? 1,
        getPercentOff: row.getPercentOff ?? 0,
      };
    case 'BUNDLE':
      return {
        type: 'BUNDLE',
        bundleSize: row.bundleSize ?? 2,
        bundlePrice: row.bundlePrice ?? Number.MAX_SAFE_INTEGER,
      };
  }
}

/** Every live offer with its products, earliest start first (the order pricing relies on). */
export async function loadLiveOffers(db: PrismaClient | Tx, now: Date): Promise<LiveOffer[]> {
  const rows = await db.offer.findMany({
    where: liveOfferWhere(now),
    select: { ...offerSummarySelect, products: { select: { productId: true } } },
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
  });
  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    title: row.title,
    rule: ruleOf(row),
    productIds: row.products.map((p) => p.productId),
  }));
}

/** For product includes: the live offer a product belongs to (at most one counts). */
export const liveOfferOfProduct = (now: Date) =>
  ({
    where: { offer: liveOfferWhere(now) },
    select: { offer: { select: offerSummarySelect } },
    orderBy: [{ offer: { startsAt: 'asc' } }, { offerId: 'asc' }],
    take: 1,
  }) satisfies Prisma.Product$offersArgs;
