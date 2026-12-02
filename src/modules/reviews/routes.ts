import { Router } from 'express';
import { z } from 'zod';

import { requestId } from '../../http/client-ip.js';
import { defineRoute, type RouteRegistry } from '../../http/route.js';
import { Errors } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import {
  BODY_MAX,
  BODY_MIN,
  deleteMyReview,
  listAdminReviews,
  listFeaturedReviews,
  listProductReviews,
  moderateReview,
  myReview,
  saveMyReview,
} from './service.js';

const Status = z.enum(['PENDING', 'APPROVED', 'REJECTED']);
const Page = z.coerce.number().int().min(1).max(1000).default(1);
const Slug = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(120);

const PublicReviewSchema = z.object({
  id: z.uuid(),
  rating: z.number().int().min(1).max(5),
  body: z.string(),
  /** First name and last initial from the delivered order, e.g. "Rahim U.". */
  authorName: z.string(),
  createdAt: z.iso.datetime(),
});

export const RatingSummarySchema = z.object({
  average: z.number().nullable(),
  count: z.number().int(),
  /** Approved reviews with 1 to 5 stars, in that order. */
  stars: z.array(z.number().int()).length(5),
});

const MyReviewSchema = z.object({
  /** True when the customer has a delivered order with this product. */
  canReview: z.boolean(),
  review: z
    .object({
      id: z.uuid(),
      rating: z.number().int(),
      body: z.string(),
      authorName: z.string(),
      status: Status,
      createdAt: z.iso.datetime(),
      updatedAt: z.iso.datetime(),
    })
    .nullable(),
});

const AdminReviewSchema = z.object({
  id: z.uuid(),
  rating: z.number().int(),
  body: z.string(),
  authorName: z.string(),
  customerEmail: z.string().nullable(),
  status: Status,
  featured: z.boolean(),
  staffNote: z.string().nullable(),
  product: z.object({ id: z.uuid(), name: z.string(), slug: z.string() }),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  moderatedAt: z.iso.datetime().nullable(),
});

/** Public reviews: a product's approved reviews and the homepage's featured ones (R2-5). */
export function publicReviewsRouter(registry: RouteRegistry, prisma: PrismaClient): Router {
  const router = Router();
  const mount = '/reviews';
  const cache = 'public, max-age=60, stale-while-revalidate=300';

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/featured',
      access: access.public,
      summary: 'Approved reviews staff chose for the homepage, newest pick first (at most 6).',
      tags: ['reviews'],
      response: z.object({
        items: z.array(
          PublicReviewSchema.extend({
            product: z.object({
              name: z.string(),
              slug: z.string(),
              image: z
                .object({
                  url: z.string(),
                  altText: z.string(),
                  width: z.number().int(),
                  height: z.number().int(),
                })
                .nullable(),
            }),
          }),
        ),
      }),
    },
    async (_input, { res }) => {
      res.setHeader('Cache-Control', cache);
      return listFeaturedReviews(prisma);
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
      summary: 'Approved reviews of a product, newest first, with its average rating.',
      tags: ['reviews'],
      params: z.object({ slug: Slug }),
      query: z.object({ page: Page }).strict(),
      response: z.object({
        summary: RatingSummarySchema,
        items: z.array(PublicReviewSchema),
        page: z.number().int(),
        pageSize: z.number().int(),
        total: z.number().int(),
      }),
    },
    async ({ params, query }, { res }) => {
      const result = await listProductReviews(prisma, params.slug, query.page);
      if (!result) throw Errors.notFound('Product not found');
      res.setHeader('Cache-Control', cache);
      return result;
    },
  );

  return router;
}

/** The signed-in customer's own review of a product. */
export function accountReviewsRouter(registry: RouteRegistry, prisma: PrismaClient): Router {
  const router = Router();
  const mount = '/account';
  const params = z.object({ productId: z.uuid() });

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/reviews/:productId',
      access: access.customer,
      summary: 'Whether the customer may review this product, and their review if they wrote one.',
      tags: ['account'],
      params,
      response: MyReviewSchema,
    },
    async ({ params: p }, { res, auth }) => {
      res.setHeader('Cache-Control', 'no-store');
      return myReview(prisma, auth.user.id, p.productId);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'put',
      path: '/reviews/:productId',
      access: access.customer,
      summary:
        'Writes or rewrites the customer’s review (needs a delivered order with the product). It waits for staff approval again.',
      tags: ['account'],
      params,
      body: z
        .object({
          rating: z.number().int().min(1).max(5),
          body: z.string().trim().min(BODY_MIN).max(BODY_MAX),
        })
        .strict(),
      response: MyReviewSchema,
    },
    async ({ params: p, body }, { auth }) => saveMyReview(prisma, auth.user.id, p.productId, body),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'delete',
      path: '/reviews/:productId',
      access: access.customer,
      summary: 'Deletes the customer’s review of this product.',
      tags: ['account'],
      params,
      response: MyReviewSchema,
    },
    async ({ params: p }, { auth }) => {
      await deleteMyReview(prisma, auth.user.id, p.productId);
      return myReview(prisma, auth.user.id, p.productId);
    },
  );

  return router;
}

/** Review moderation (A-107). Needs the "Moderate reviews" permission. */
export function adminReviewsRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  now: () => Date,
): Router {
  const router = Router();
  const mount = '/admin/reviews';
  const manage = access.staff('REVIEWS_MANAGE');
  const tags = ['admin-reviews'];

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/',
      access: manage,
      summary: 'Reviews by status; pending ones oldest first. Includes counts for each status.',
      tags,
      query: z
        .object({
          status: Status.optional(),
          featured: z
            .enum(['true', 'false'])
            .transform((v) => v === 'true')
            .optional(),
          page: Page,
        })
        .strict(),
      response: z.object({
        items: z.array(AdminReviewSchema),
        total: z.number().int(),
        page: z.number().int(),
        pageSize: z.number().int(),
        counts: z.object({
          PENDING: z.number().int(),
          APPROVED: z.number().int(),
          REJECTED: z.number().int(),
          featured: z.number().int(),
        }),
      }),
    },
    async ({ query }) => listAdminReviews(prisma, query),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'patch',
      path: '/:id',
      access: manage,
      summary:
        'Approves or rejects a review, features it on the homepage, or sets the staff note. Rejecting un-features it.',
      tags,
      params: z.object({ id: z.uuid() }),
      body: z
        .object({
          status: z.enum(['APPROVED', 'REJECTED']).optional(),
          featured: z.boolean().optional(),
          staffNote: z.string().trim().max(300).nullable().optional(),
        })
        .strict(),
      response: AdminReviewSchema,
    },
    async ({ params, body }, { req, auth }) =>
      moderateReview(
        prisma,
        params.id,
        { ...body, staffNote: body.staffNote === '' ? null : body.staffNote },
        auth.actor,
        now(),
        requestId(req),
      ),
  );

  return router;
}
