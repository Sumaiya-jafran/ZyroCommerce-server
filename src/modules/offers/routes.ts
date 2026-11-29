import type { Request } from 'express';
import { Router } from 'express';
import { z } from 'zod';

import { requestId } from '../../http/client-ip.js';
import { defineRoute, type RouteRegistry } from '../../http/route.js';
import { AppError, Errors } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { SLUG_PATTERN } from '../../lib/slug.js';
import { uploadGuard } from '../admin-catalog/routes.js';
import { access } from '../auth/gate.js';
import type { AuthServices } from '../auth/services.js';
import { ProductCardSchema } from '../catalog/routes.js';
import type { ImageStorage } from '../media/storage.js';
import { getSetting } from '../settings/service.js';
import {
  createOffer,
  listAdminOffers,
  loadAdminOffer,
  MAX_OFFER_PRODUCTS,
  removeOfferBanner,
  setOfferBanner,
  searchOfferProducts,
  setOfferStatus,
  updateOffer,
} from './admin.js';
import { OfferSummarySchema } from './live.js';
import { getOfferPage, listLiveOffers } from './public.js';

const Id = z.uuid();
const Slug = z.string().trim().max(100).regex(SLUG_PATTERN);
const OfferType = z.enum(['PERCENT_OFF', 'BOGO', 'BUNDLE']);
const OfferStatus = z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']);
const OfferState = z.enum(['DRAFT', 'SCHEDULED', 'LIVE', 'ENDED', 'ARCHIVED']);
const Paisa = z.number().int().min(1).max(100_000_000);
const When = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const Banner = z.object({
  url: z.string(),
  altText: z.string(),
  width: z.number().int(),
  height: z.number().int(),
});

const PublicOfferSchema = OfferSummarySchema.extend({
  description: z.string().nullable(),
  startsAt: z.iso.datetime(),
  banner: Banner.nullable(),
  showInAnnouncementBar: z.boolean(),
  showOnHomepage: z.boolean(),
  announcementText: z.string().nullable(),
});

const OfferFieldsSchema = z
  .object({
    title: z.string().trim().min(3).max(80),
    slug: Slug.optional(),
    description: z.string().trim().max(500).nullable().optional(),
    type: OfferType,
    percentOff: z.number().int().min(1).max(90).nullable().optional(),
    buyQty: z.number().int().min(1).max(5).nullable().optional(),
    getQty: z.number().int().min(1).max(5).nullable().optional(),
    getPercentOff: z.number().int().min(1).max(100).nullable().optional(),
    bundleSize: z
      .union([z.literal(2), z.literal(3)])
      .nullable()
      .optional(),
    bundlePrice: Paisa.nullable().optional(),
    startsAt: When,
    endsAt: When,
    showInAnnouncementBar: z.boolean(),
    showOnHomepage: z.boolean(),
    announcementText: z.string().trim().max(90).nullable().optional(),
    productIds: z
      .array(Id)
      .min(1)
      .max(MAX_OFFER_PRODUCTS)
      .transform((ids) => [...new Set(ids)]),
  })
  .strict();

const AdminOfferSchema = z.object({
  id: Id,
  title: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  type: OfferType,
  status: OfferStatus,
  state: OfferState,
  percentOff: z.number().int().nullable(),
  buyQty: z.number().int().nullable(),
  getQty: z.number().int().nullable(),
  getPercentOff: z.number().int().nullable(),
  bundleSize: z.number().int().nullable(),
  bundlePrice: z.number().int().nullable(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  banner: Banner.nullable(),
  showInAnnouncementBar: z.boolean(),
  showOnHomepage: z.boolean(),
  announcementText: z.string().nullable(),
  updatedAt: z.iso.datetime(),
  products: z.array(
    z.object({
      id: Id,
      name: z.string(),
      slug: z.string(),
      status: z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']),
      price: z.number().int(),
      image: z.object({ url: z.string(), altText: z.string() }).nullable(),
    }),
  ),
});

/** Public offers. Short shared caching, like the catalogue. */
export function offersRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  now: () => Date,
): Router {
  const router = Router();
  const mount = '/offers';
  const cache = 'public, max-age=30, stale-while-revalidate=60';

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/',
      access: access.public,
      summary: 'Live offers, ending soonest first, for the announcement bar and the homepage.',
      tags: ['offers'],
      response: z.object({ items: z.array(PublicOfferSchema) }),
    },
    async (_input, { res }) => {
      res.setHeader('Cache-Control', cache);
      return { items: await listLiveOffers(prisma, now()) };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/:slug',
      access: access.public,
      summary: 'One published offer with its products (products only while it is live).',
      tags: ['offers'],
      params: z.object({ slug: Slug }),
      response: z.object({
        offer: PublicOfferSchema,
        state: z.enum(['UPCOMING', 'LIVE', 'ENDED']),
        products: z.array(ProductCardSchema),
      }),
    },
    async ({ params }, { res }) => {
      const page = await getOfferPage(prisma, params.slug, now());
      if (!page) throw Errors.notFound('Offer not found');
      res.setHeader('Cache-Control', cache);
      return page;
    },
  );

  return router;
}

export function adminOffersRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  auth: AuthServices,
  storage: ImageStorage,
): Router {
  const router = Router();
  const mount = '/admin/offers';
  const manage = access.staff('OFFERS_MANAGE');
  const tags = ['admin-offers'];
  const rid = (req: Request) => requestId(req);

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/',
      access: manage,
      summary: 'Offers, latest end first. Archived offers only when asked for.',
      tags,
      query: z.object({ status: OfferStatus.optional() }).strict(),
      response: z.object({
        items: z.array(
          AdminOfferSchema.pick({
            id: true,
            title: true,
            slug: true,
            type: true,
            status: true,
            state: true,
            percentOff: true,
            buyQty: true,
            getQty: true,
            getPercentOff: true,
            bundleSize: true,
            bundlePrice: true,
            startsAt: true,
            endsAt: true,
          }).extend({ hasBanner: z.boolean(), productCount: z.number().int() }),
        ),
      }),
    },
    async ({ query }) => listAdminOffers(prisma, query, auth.now()),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/',
      access: manage,
      summary: 'Creates an offer as a draft.',
      tags,
      body: OfferFieldsSchema,
      response: AdminOfferSchema,
      successStatus: 201,
    },
    async ({ body }, { req, auth: staff }) =>
      createOffer(prisma, body, staff.actor, auth.now(), rid(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/products',
      access: manage,
      summary: 'Products to add to an offer: search by name or SKU (archived ones are left out).',
      tags,
      query: z.object({ q: z.string().trim().max(100).default('') }).strict(),
      response: z.object({ items: AdminOfferSchema.shape.products }),
    },
    async ({ query }) => searchOfferProducts(prisma, query.q),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/:id',
      access: manage,
      summary: 'One offer with its products.',
      tags,
      params: z.object({ id: Id }),
      response: AdminOfferSchema,
    },
    async ({ params }) => loadAdminOffer(prisma, params.id, auth.now()),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'put',
      path: '/:id',
      access: manage,
      summary:
        'Replaces an offer. A published offer cannot overlap another published offer on the same product.',
      tags,
      params: z.object({ id: Id }),
      body: OfferFieldsSchema,
      response: AdminOfferSchema,
    },
    async ({ params, body }, { req, auth: staff }) =>
      updateOffer(prisma, params.id, body, staff.actor, auth.now(), rid(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/:id/status',
      access: manage,
      summary: 'Publishes (ACTIVE), returns to draft, or archives an offer.',
      tags,
      params: z.object({ id: Id }),
      body: z.object({ status: OfferStatus }).strict(),
      response: AdminOfferSchema,
    },
    async ({ params, body }, { req, auth: staff }) =>
      setOfferStatus(prisma, params.id, body.status, staff.actor, auth.now(), rid(req)),
  );

  router.post('/:id/banner', uploadGuard(auth.config.secureCookies));
  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/:id/banner',
      access: manage,
      summary:
        'Uploads the banner (multipart field "file"). It is checked, re-encoded as WebP and resized to at most 1600 px.',
      tags,
      params: z.object({ id: Id }),
      body: z.object({ altText: z.string().trim().min(3).max(200) }),
      bodyType: 'multipart',
      response: AdminOfferSchema,
    },
    async ({ params, body }, { req, auth: staff }) => {
      const file = req.file;
      if (!file) throw new AppError(400, 'BAD_UPLOAD', 'Send one image in the "file" field');
      const maxBytes = await getSetting(prisma, 'uploads.maxImageBytes');
      if (file.size > maxBytes) {
        throw new AppError(
          413,
          'FILE_TOO_LARGE',
          `Images can be up to ${String(Math.floor(maxBytes / 1_000_000))} MB`,
        );
      }
      return setOfferBanner(prisma, storage, {
        offerId: params.id,
        bytes: file.buffer,
        altText: body.altText,
        actor: staff.actor,
        now: auth.now(),
        requestId: rid(req),
      });
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'delete',
      path: '/:id/banner',
      access: manage,
      summary: 'Removes the banner.',
      tags,
      params: z.object({ id: Id }),
      response: AdminOfferSchema,
    },
    async ({ params }, { req, auth: staff }) =>
      removeOfferBanner(prisma, storage, {
        offerId: params.id,
        actor: staff.actor,
        now: auth.now(),
        requestId: rid(req),
      }),
  );

  return router;
}
