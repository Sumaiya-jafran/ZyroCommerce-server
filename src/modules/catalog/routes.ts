import { Router } from 'express';
import { z } from 'zod';

import { defineRoute, type RouteRegistry } from '../../http/route.js';
import { Errors } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import {
  getFilters,
  getProductBySlug,
  listRelatedProducts,
  listProducts,
  listSitemapProducts,
  SORTS,
} from './service.js';
import { OfferSummarySchema } from '../offers/live.js';

const Slug = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(120);
const Money = z.coerce.number().int().min(0).max(100_000_000);
const Named = z.object({ name: z.string(), slug: z.string() });
const Image = z.object({
  url: z.string(),
  altText: z.string(),
  width: z.number().int(),
  height: z.number().int(),
});
const StockStatus = z.enum(['IN_STOCK', 'LOW_STOCK', 'OUT_OF_STOCK']);

export const ProductCardSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  name: z.string(),
  team: Named.nullable(),
  league: Named.nullable(),
  price: z.number().int(),
  originalPrice: z.number().int(),
  onSale: z.boolean(),
  inStock: z.boolean(),
  image: Image.nullable(),
  hoverImage: Image.nullable(),
  sizes: z.array(
    z.object({ size: z.string(), variantId: z.uuid().nullable(), stock: StockStatus }),
  ),
  offer: OfferSummarySchema.nullable(),
});

const ProductListQuery = z
  .object({
    q: z.string().trim().max(100).optional(),
    category: Slug.optional(),
    league: Slug.optional(),
    team: Slug.optional(),
    brand: Slug.optional(),
    /** Comma-separated, e.g. "M,L". */
    sizes: z
      .string()
      .max(100)
      .transform((value) =>
        value
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0 && s.length <= 10),
      )
      .optional(),
    /** A variant colour from /catalog/filters, e.g. "Blue". Matched without regard to case. */
    colour: z.string().trim().min(1).max(40).optional(),
    minPrice: Money.optional(),
    maxPrice: Money.optional(),
    inStock: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    sort: z.enum(SORTS).default('popular'),
    page: z.coerce.number().int().min(1).max(1000).default(1),
    pageSize: z.coerce.number().int().min(1).max(48).default(24),
  })
  .strict();

const ProductDetailSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  seoTitle: z.string().nullable(),
  seoDescription: z.string().nullable(),
  updatedAt: z.iso.datetime(),
  category: Named,
  team: Named.nullable(),
  league: Named.nullable(),
  brand: Named.nullable(),
  images: z.array(Image),
  variants: z.array(
    z.object({
      id: z.uuid(),
      sku: z.string(),
      size: z.string(),
      colour: z.string(),
      price: z.number().int(),
      originalPrice: z.number().int(),
      stockStatus: StockStatus,
    }),
  ),
  sizeChart: z
    .object({
      name: z.string(),
      unit: z.string(),
      rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
    })
    .nullable(),
  price: z.number().int(),
  originalPrice: z.number().int(),
  inStock: z.boolean(),
  offer: OfferSummarySchema.nullable(),
  printing: z
    .object({
      price: z.number().int(),
      nameMaxLength: z.number().int(),
      numberMax: z.number().int(),
    })
    .nullable(),
});

/** Public catalogue. Responses are the same for everyone, so short shared caching is safe. */
export function catalogRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  now: () => Date = () => new Date(),
): Router {
  const router = Router();
  const mount = '/catalog';
  const cache = 'public, max-age=60, stale-while-revalidate=300';

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/products',
      access: access.public,
      summary: 'Published products with search, filters, sorting and pages. Prices are in paisa.',
      tags: ['catalog'],
      query: ProductListQuery,
      response: z.object({
        items: z.array(ProductCardSchema),
        total: z.number().int(),
        page: z.number().int(),
        pageSize: z.number().int(),
      }),
    },
    async ({ query }, { res }) => {
      res.setHeader('Cache-Control', cache);
      return listProducts(prisma, query, now());
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/products/:slug',
      access: access.public,
      summary: 'One published product with its images, sizes, prices and stock status.',
      tags: ['catalog'],
      params: z.object({ slug: Slug }),
      response: ProductDetailSchema,
    },
    async ({ params }, { res }) => {
      const product = await getProductBySlug(prisma, params.slug, now());
      if (!product) throw Errors.notFound('Product not found');
      res.setHeader('Cache-Control', cache);
      return { ...product, updatedAt: product.updatedAt.toISOString() };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/products/:slug/related',
      access: access.public,
      summary:
        'Up to 4 in-stock products like this one: same team, then league, then category (FR-03).',
      tags: ['catalog'],
      params: z.object({ slug: Slug }),
      response: z.object({ items: z.array(ProductCardSchema) }),
    },
    async ({ params }, { res }) => {
      const items = await listRelatedProducts(prisma, params.slug, undefined, now());
      if (!items) throw Errors.notFound('Product not found');
      res.setHeader('Cache-Control', cache);
      return { items };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/filters',
      access: access.public,
      summary:
        'Values for the shop filters: categories, leagues, teams, brands, sizes and colours.',
      tags: ['catalog'],
      response: z.object({
        categories: z.array(
          z.object({
            name: z.string(),
            slug: z.string(),
            parentSlug: z.string().nullable(),
            productCount: z.number().int(),
          }),
        ),
        leagues: z.array(Named.extend({ productCount: z.number().int() })),
        teams: z.array(
          z.object({
            name: z.string(),
            slug: z.string(),
            leagueSlug: z.string().nullable(),
            leagueName: z.string().nullable(),
            productCount: z.number().int(),
          }),
        ),
        brands: z.array(Named),
        sizes: z.array(z.string()),
        colours: z.array(z.object({ name: z.string(), productCount: z.number().int() })),
      }),
    },
    async (_input, { res }) => {
      res.setHeader('Cache-Control', cache);
      return getFilters(prisma);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/sitemap',
      access: access.public,
      summary: 'Slugs and last-modified times of published products, for the storefront sitemap.',
      tags: ['catalog'],
      response: z.object({
        products: z.array(z.object({ slug: z.string(), updatedAt: z.iso.datetime() })),
      }),
    },
    async (_input, { res }) => {
      res.setHeader('Cache-Control', cache);
      const products = await listSitemapProducts(prisma);
      return {
        products: products.map((p) => ({ slug: p.slug, updatedAt: p.updatedAt.toISOString() })),
      };
    },
  );

  return router;
}
