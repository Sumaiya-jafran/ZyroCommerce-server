import { z } from 'zod';

import { resolveUnitPrice } from '../../domain/pricing.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { Prisma } from '../../generated/prisma/client.js';
import { liveOfferOfProduct, toOfferSummary, type OfferSummary } from '../offers/live.js';

export const SORTS = ['relevance', 'popular', 'newest', 'price_asc', 'price_desc'] as const;
export type ProductSort = (typeof SORTS)[number];

export interface ProductQuery {
  q?: string | undefined;
  category?: string | undefined;
  league?: string | undefined;
  team?: string | undefined;
  brand?: string | undefined;
  sizes?: string[] | undefined;
  /** Variant colour, matched without regard to case (PRD: filter by colour). */
  colour?: string | undefined;
  minPrice?: number | undefined;
  maxPrice?: number | undefined;
  inStock?: boolean | undefined;
  sort: ProductSort;
  page: number;
  pageSize: number;
}

/** Variants with this many or fewer units show "only a few left". */
export const DEFAULT_LOW_STOCK_THRESHOLD = 3;

export type StockStatus = 'IN_STOCK' | 'LOW_STOCK' | 'OUT_OF_STOCK';

export function stockStatus(stockQty: number, threshold: number | null): StockStatus {
  if (stockQty <= 0) return 'OUT_OF_STOCK';
  return stockQty <= (threshold ?? DEFAULT_LOW_STOCK_THRESHOLD) ? 'LOW_STOCK' : 'IN_STOCK';
}

/** Escapes LIKE wildcards so a search for "50%" matches the text "50%". */
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export const productInclude = (now: Date) =>
  ({
    team: { select: { name: true, slug: true } },
    league: { select: { name: true, slug: true } },
    images: { orderBy: [{ isPrimary: 'desc' as const }, { sortOrder: 'asc' as const }] },
    variants: { where: { isActive: true } },
    offers: liveOfferOfProduct(now),
  }) satisfies Prisma.ProductInclude;

export type ProductWithCard = Prisma.ProductGetPayload<{
  include: ReturnType<typeof productInclude>;
}>;

export interface ProductCard {
  id: string;
  slug: string;
  name: string;
  team: { name: string; slug: string } | null;
  league: { name: string; slug: string } | null;
  price: number;
  originalPrice: number;
  onSale: boolean;
  inStock: boolean;
  image: { url: string; altText: string; width: number; height: number } | null;
  /** The second photo (usually the back), for a hover swap on cards. */
  hoverImage: { url: string; altText: string; width: number; height: number } | null;
  /**
   * Every size with its stock status, in size order. variantId is set when the size has exactly
   * one colour, so a card can add it to the cart straight away; otherwise the shopper picks on
   * the product page. Exact quantities are never shown.
   */
  sizes: { size: string; variantId: string | null; stock: StockStatus }[];
  /** The live offer this product is part of (A-97). Prices above are before the offer. */
  offer: OfferSummary | null;
}

function cardSizes(variants: ProductWithCard['variants']): ProductCard['sizes'] {
  const bySize = new Map<string, ProductWithCard['variants']>();
  for (const v of variants) bySize.set(v.size, [...(bySize.get(v.size) ?? []), v]);
  return [...bySize]
    .sort(([a], [b]) => sizeRank(a) - sizeRank(b) || a.localeCompare(b))
    .map(([size, list]) => {
      const best = list.reduce((a, b) => (b.stockQty > a.stockQty ? b : a));
      return {
        size,
        variantId: list.length === 1 ? best.id : null,
        stock: stockStatus(best.stockQty, best.lowStockThreshold),
      };
    });
}

function offerOf(product: ProductWithCard): OfferSummary | null {
  const row = product.offers[0];
  return row ? toOfferSummary(row.offer) : null;
}

/** Lowest price among the variants shown, and whether any of them can be bought. */
function toCard(product: ProductWithCard, sizes: readonly string[] | undefined): ProductCard {
  const variants = product.variants.filter(
    (v) => !sizes || sizes.length === 0 || sizes.includes(v.size),
  );
  let best: { unitPrice: number; originalUnitPrice: number } | null = null;
  for (const variant of variants) {
    const price = resolveUnitPrice({ ...variant, product });
    if (best === null || price.unitPrice < best.unitPrice) best = price;
  }
  const fallback = resolveUnitPrice({
    id: '',
    sku: '',
    size: '',
    colour: '',
    price: null,
    isActive: true,
    product,
  });
  const price = best ?? fallback;
  const [image, second] = product.images;
  const photo = (i: typeof image) =>
    i ? { url: i.url, altText: i.altText, width: i.width, height: i.height } : null;
  return {
    id: product.id,
    slug: product.slug,
    name: product.name,
    team: product.team,
    league: product.league,
    price: price.unitPrice,
    originalPrice: price.originalUnitPrice,
    onSale: price.unitPrice < price.originalUnitPrice,
    inStock: variants.some((v) => v.stockQty > 0),
    image: photo(image),
    hoverImage: photo(second),
    sizes: cardSizes(variants),
    offer: offerOf(product),
  };
}

/** A product as a storefront card, with every active size (wishlist, A-106). */
export function toProductCard(product: ProductWithCard): ProductCard {
  return toCard(product, undefined);
}

export interface ProductPage {
  items: ProductCard[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * Published products matching the filters. Filtering and sorting run in one SQL query on the
 * price a shopper would actually pay (variant override, else sale, else original price; D-04).
 * In-stock products come first in every sort, so sold-out items never crowd the first page.
 */
export async function listProducts(
  prisma: PrismaClient,
  query: ProductQuery,
  now: Date = new Date(),
): Promise<ProductPage> {
  const q = query.q?.trim();
  const sizeFilter =
    query.sizes && query.sizes.length > 0
      ? Prisma.sql`AND v."size" IN (${Prisma.join(query.sizes)})`
      : Prisma.empty;
  const colourFilter = query.colour
    ? Prisma.sql`AND LOWER(v."colour") = LOWER(${query.colour})`
    : Prisma.empty;

  const where: Prisma.Sql[] = [Prisma.sql`p."status" = 'PUBLISHED'`];
  if (query.category) {
    where.push(Prisma.sql`(c."slug" = ${query.category} OR pc."slug" = ${query.category})`);
  }
  if (query.league) where.push(Prisma.sql`l."slug" = ${query.league}`);
  if (query.team) where.push(Prisma.sql`t."slug" = ${query.team}`);
  if (query.brand) where.push(Prisma.sql`b."slug" = ${query.brand}`);
  if (query.minPrice !== undefined) where.push(Prisma.sql`vp.min_price >= ${query.minPrice}`);
  if (query.maxPrice !== undefined) where.push(Prisma.sql`vp.min_price <= ${query.maxPrice}`);
  if (query.inStock) where.push(Prisma.sql`vp.in_stock`);
  if (q) {
    const pattern = likePattern(q);
    where.push(Prisma.sql`(
      p."name" ILIKE ${pattern} OR t."name" ILIKE ${pattern} OR l."name" ILIKE ${pattern}
      OR word_similarity(${q}, p."name") > 0.4 OR word_similarity(${q}, t."name") > 0.4)`);
  }

  const sort = query.sort === 'relevance' && !q ? 'popular' : query.sort;
  const order = {
    relevance: Prisma.sql`GREATEST(word_similarity(${q ?? ''}, p."name"), word_similarity(${q ?? ''}, COALESCE(t."name", ''))) DESC, p."popularityScore" DESC`,
    popular: Prisma.sql`p."popularityScore" DESC, p."publishedAt" DESC NULLS LAST`,
    newest: Prisma.sql`p."publishedAt" DESC NULLS LAST`,
    price_asc: Prisma.sql`vp.min_price ASC`,
    price_desc: Prisma.sql`vp.min_price DESC`,
  }[sort];

  const rows = await prisma.$queryRaw<{ id: string; total: bigint }[]>`
    WITH vp AS (
      SELECT v."productId",
             MIN(COALESCE(v."price", LEAST(p."originalPrice", COALESCE(p."salePrice", p."originalPrice")))) AS min_price,
             BOOL_OR(v."stockQty" > 0) AS in_stock
      FROM "ProductVariant" v
      JOIN "Product" p ON p."id" = v."productId"
      WHERE v."isActive" ${sizeFilter} ${colourFilter}
      GROUP BY v."productId"
    )
    SELECT p."id", COUNT(*) OVER () AS total
    FROM "Product" p
    JOIN vp ON vp."productId" = p."id"
    JOIN "Category" c ON c."id" = p."categoryId"
    LEFT JOIN "Category" pc ON pc."id" = c."parentId"
    LEFT JOIN "Team" t ON t."id" = p."teamId"
    LEFT JOIN "League" l ON l."id" = p."leagueId"
    LEFT JOIN "Brand" b ON b."id" = p."brandId"
    WHERE ${Prisma.join(where, ' AND ')}
    ORDER BY vp.in_stock DESC, ${order}, p."id"
    LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`;

  const ids = rows.map((r) => r.id);
  const total = rows[0] ? Number(rows[0].total) : await countWhenPageEmpty(prisma, query);
  const products = await prisma.product.findMany({
    where: { id: { in: ids } },
    include: productInclude(now),
  });
  const byId = new Map(products.map((p) => [p.id, p]));
  const items = ids.flatMap((id) => {
    const product = byId.get(id);
    return product ? [toCard(product, query.sizes)] : [];
  });
  return { items, total, page: query.page, pageSize: query.pageSize };
}

/** A page past the end returns no rows (and so no window count); count from page 1 instead. */
async function countWhenPageEmpty(prisma: PrismaClient, query: ProductQuery): Promise<number> {
  if (query.page === 1) return 0;
  const first = await listProducts(prisma, { ...query, page: 1, pageSize: 1 });
  return first.total;
}

export interface ProductDetail {
  id: string;
  slug: string;
  name: string;
  description: string;
  seoTitle: string | null;
  seoDescription: string | null;
  updatedAt: Date;
  category: { name: string; slug: string };
  team: { name: string; slug: string } | null;
  league: { name: string; slug: string } | null;
  brand: { name: string; slug: string } | null;
  images: { url: string; altText: string; width: number; height: number }[];
  variants: {
    id: string;
    sku: string;
    size: string;
    colour: string;
    price: number;
    originalPrice: number;
    stockStatus: StockStatus;
  }[];
  sizeChart: { name: string; unit: string; rows: SizeChartRow[] } | null;
  price: number;
  originalPrice: number;
  inStock: boolean;
  offer: OfferSummary | null;
  /** Name and number printing (R2-3); null when this jersey is not printed. */
  printing: { price: number; nameMaxLength: number; numberMax: number } | null;
}

/** Size chart rows are JSON in the database; anything malformed is not shown. */
export const SizeChartRows = z
  .array(z.record(z.string(), z.union([z.string(), z.number()])))
  .max(20);
export type SizeChartRow = z.infer<typeof SizeChartRows>[number];

const SIZE_ORDER = ['XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL'];
const sizeRank = (size: string) => {
  const index = SIZE_ORDER.indexOf(size.toUpperCase());
  return index === -1 ? SIZE_ORDER.length : index;
};

export async function getProductBySlug(
  prisma: PrismaClient,
  slug: string,
  now: Date = new Date(),
): Promise<ProductDetail | null> {
  const product = await prisma.product.findFirst({
    where: { slug, status: 'PUBLISHED' },
    include: {
      ...productInclude(now),
      category: { select: { name: true, slug: true } },
      brand: { select: { name: true, slug: true } },
      sizeChart: { select: { name: true, unit: true, rows: true } },
    },
  });
  if (!product) return null;
  const card = toCard(product, undefined);
  const variants = product.variants
    .map((v) => {
      const price = resolveUnitPrice({ ...v, product });
      return {
        id: v.id,
        sku: v.sku,
        size: v.size,
        colour: v.colour,
        price: price.unitPrice,
        originalPrice: price.originalUnitPrice,
        stockStatus: stockStatus(v.stockQty, v.lowStockThreshold),
      };
    })
    .sort(
      (a, b) =>
        a.colour.localeCompare(b.colour) ||
        sizeRank(a.size) - sizeRank(b.size) ||
        a.size.localeCompare(b.size),
    );
  return {
    id: product.id,
    slug: product.slug,
    name: product.name,
    description: product.description,
    seoTitle: product.seoTitle,
    seoDescription: product.seoDescription,
    updatedAt: product.updatedAt,
    category: product.category,
    team: product.team,
    league: product.league,
    brand: product.brand,
    images: product.images.map((i) => ({
      url: i.url,
      altText: i.altText,
      width: i.width,
      height: i.height,
    })),
    variants,
    sizeChart: sizeChartOf(product.sizeChart),
    price: card.price,
    originalPrice: card.originalPrice,
    inStock: card.inStock,
    offer: card.offer,
    printing: product.printEnabled
      ? {
          price: product.printPrice,
          nameMaxLength: product.printNameMax,
          numberMax: product.printNumberMax,
        }
      : null,
  };
}

export async function getFilters(prisma: PrismaClient) {
  const published = { status: 'PUBLISHED' as const };
  const [categories, leagues, teams, brands, sizes, colours] = await Promise.all([
    prisma.category.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        name: true,
        slug: true,
        parentId: true,
        id: true,
        _count: { select: { products: { where: published } } },
      },
    }),
    prisma.league.findMany({
      where: { products: { some: published } },
      orderBy: { name: 'asc' },
      select: { name: true, slug: true, _count: { select: { products: { where: published } } } },
    }),
    prisma.team.findMany({
      where: { products: { some: published } },
      orderBy: { name: 'asc' },
      select: {
        name: true,
        slug: true,
        league: { select: { slug: true, name: true } },
        _count: { select: { products: { where: published } } },
      },
    }),
    prisma.brand.findMany({
      where: { products: { some: published } },
      orderBy: { name: 'asc' },
      select: { name: true, slug: true },
    }),
    prisma.productVariant.findMany({
      where: { isActive: true, product: published },
      distinct: ['size'],
      select: { size: true },
    }),
    // Colours as staff typed them, grouped without regard to case, with how many products have each.
    prisma.$queryRaw<{ name: string; productCount: bigint }[]>`
      SELECT MIN(v."colour") AS name, COUNT(DISTINCT v."productId") AS "productCount"
      FROM "ProductVariant" v
      JOIN "Product" p ON p."id" = v."productId"
      WHERE v."isActive" AND p."status" = 'PUBLISHED' AND TRIM(v."colour") <> ''
      GROUP BY LOWER(TRIM(v."colour"))
      ORDER BY 1`,
  ]);
  const parentSlug = new Map(categories.map((c) => [c.id, c.slug]));
  return {
    categories: categories.map((c) => ({
      name: c.name,
      slug: c.slug,
      parentSlug: c.parentId ? (parentSlug.get(c.parentId) ?? null) : null,
      productCount: c._count.products,
    })),
    leagues: leagues.map((l) => ({ name: l.name, slug: l.slug, productCount: l._count.products })),
    teams: teams.map((t) => ({
      name: t.name,
      slug: t.slug,
      leagueSlug: t.league?.slug ?? null,
      leagueName: t.league?.name ?? null,
      productCount: t._count.products,
    })),
    brands,
    sizes: sizes.map((s) => s.size).sort((a, b) => sizeRank(a) - sizeRank(b) || a.localeCompare(b)),
    colours: colours.map((c) => ({ name: c.name.trim(), productCount: Number(c.productCount) })),
  };
}

export async function listSitemapProducts(prisma: PrismaClient) {
  return prisma.product.findMany({
    where: { status: 'PUBLISHED' },
    select: { slug: true, updatedAt: true },
    orderBy: { updatedAt: 'desc' },
    take: 50_000,
  });
}

function sizeChartOf(chart: { name: string; unit: string; rows: unknown } | null) {
  if (!chart) return null;
  const rows = SizeChartRows.safeParse(chart.rows);
  return rows.success ? { name: chart.name, unit: chart.unit, rows: rows.data } : null;
}

export const RELATED_LIMIT = 4;

/**
 * Related products for a product page (FR-03): published, in stock, and closest first: same
 * team, then same league, then same category, then the most popular. Never the product itself.
 */
export async function listRelatedProducts(
  prisma: PrismaClient,
  slug: string,
  limit = RELATED_LIMIT,
  now: Date = new Date(),
): Promise<ProductCard[] | null> {
  const source = await prisma.product.findFirst({
    where: { slug, status: 'PUBLISHED' },
    select: { id: true, teamId: true, leagueId: true, categoryId: true },
  });
  if (!source) return null;
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT p."id"
    FROM "Product" p
    WHERE p."status" = 'PUBLISHED'
      AND p."id" <> ${source.id}::uuid
      AND EXISTS (
        SELECT 1 FROM "ProductVariant" v
        WHERE v."productId" = p."id" AND v."isActive" AND v."stockQty" > 0)
    ORDER BY
      (p."teamId" IS NOT DISTINCT FROM ${source.teamId}::uuid AND p."teamId" IS NOT NULL) DESC,
      (p."leagueId" IS NOT DISTINCT FROM ${source.leagueId}::uuid AND p."leagueId" IS NOT NULL) DESC,
      (p."categoryId" = ${source.categoryId}::uuid) DESC,
      p."popularityScore" DESC,
      p."id"
    LIMIT ${limit}`;
  const ids = rows.map((r) => r.id);
  const products = await prisma.product.findMany({
    where: { id: { in: ids } },
    include: productInclude(now),
  });
  const byId = new Map(products.map((p) => [p.id, p]));
  return ids.flatMap((id) => {
    const product = byId.get(id);
    return product ? [toCard(product, undefined)] : [];
  });
}

/** Published products as cards, in stock first, then by name (offer pages, A-97). */
export async function listCardsByIds(
  prisma: PrismaClient,
  ids: readonly string[],
  now: Date = new Date(),
): Promise<ProductCard[]> {
  if (ids.length === 0) return [];
  const products = await prisma.product.findMany({
    where: { id: { in: [...ids] }, status: 'PUBLISHED' },
    include: productInclude(now),
  });
  return products
    .map((product) => toCard(product, undefined))
    .sort((a, b) => Number(b.inStock) - Number(a.inStock) || a.name.localeCompare(b.name));
}
