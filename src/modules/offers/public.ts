/**
 * What shoppers see of offers (A-97): the live list for the announcement bar and homepage, and
 * one offer's page with its products. Drafts and archived offers are never shown.
 */
import type { Prisma } from '../../generated/prisma/client.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { listCardsByIds, type ProductCard } from '../catalog/service.js';
import { offerState } from './admin.js';
import { liveOfferWhere, offerSummarySelect, toOfferSummary, type OfferSummary } from './live.js';

const publicSelect = {
  ...offerSummarySelect,
  description: true,
  status: true,
  bannerUrl: true,
  bannerAlt: true,
  bannerWidth: true,
  bannerHeight: true,
  showInAnnouncementBar: true,
  showOnHomepage: true,
  announcementText: true,
} satisfies Prisma.OfferSelect;

type PublicRow = Prisma.OfferGetPayload<{ select: typeof publicSelect }>;

export interface PublicOffer extends OfferSummary {
  description: string | null;
  startsAt: string;
  banner: { url: string; altText: string; width: number; height: number } | null;
  showInAnnouncementBar: boolean;
  showOnHomepage: boolean;
  announcementText: string | null;
}

function toPublic(row: PublicRow): PublicOffer {
  return {
    ...toOfferSummary(row),
    description: row.description,
    startsAt: row.startsAt.toISOString(),
    banner:
      row.bannerUrl && row.bannerAlt && row.bannerWidth && row.bannerHeight
        ? {
            url: row.bannerUrl,
            altText: row.bannerAlt,
            width: row.bannerWidth,
            height: row.bannerHeight,
          }
        : null,
    showInAnnouncementBar: row.showInAnnouncementBar,
    showOnHomepage: row.showOnHomepage,
    announcementText: row.announcementText,
  };
}

/** Live offers, ending soonest first. */
export async function listLiveOffers(prisma: PrismaClient, now: Date): Promise<PublicOffer[]> {
  const rows = await prisma.offer.findMany({
    where: liveOfferWhere(now),
    select: publicSelect,
    orderBy: [{ endsAt: 'asc' }, { id: 'asc' }],
    take: 20,
  });
  return rows.map(toPublic);
}

export interface OfferPage {
  offer: PublicOffer;
  state: 'UPCOMING' | 'LIVE' | 'ENDED';
  /** Only while the offer is live. */
  products: ProductCard[];
}

export async function getOfferPage(
  prisma: PrismaClient,
  slug: string,
  now: Date,
): Promise<OfferPage | null> {
  const row = await prisma.offer.findFirst({
    where: { slug, status: 'ACTIVE' },
    select: { ...publicSelect, products: { select: { productId: true } } },
  });
  if (!row) return null;
  const state = offerState(row, now);
  const publicState = state === 'LIVE' ? 'LIVE' : state === 'SCHEDULED' ? 'UPCOMING' : 'ENDED';
  const products =
    publicState === 'LIVE'
      ? await listCardsByIds(
          prisma,
          row.products.map((p) => p.productId),
          now,
        )
      : [];
  return { offer: toPublic(row), state: publicState, products };
}
