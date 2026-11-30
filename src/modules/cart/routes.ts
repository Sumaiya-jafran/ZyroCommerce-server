import type { Request, Response } from 'express';
import { Router } from 'express';
import { z } from 'zod';

import { clientIp } from '../../http/client-ip.js';
import { defineRoute, type RouteRegistry } from '../../http/route.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { cartCookieName, cartCookieOptions, readCookie } from '../auth/cookies.js';
import { access, type CustomerAuth } from '../auth/gate.js';
import { RATE_RULES } from '../auth/policy.js';
import type { AuthServices } from '../auth/services.js';
import { OfferSummarySchema } from '../offers/live.js';
import { COUPON_CODE_PATTERN } from '../coupons/rules.js';
import {
  addItem,
  applyCoupon,
  removeCoupon,
  CART_TTL_MS,
  removeItem,
  resolveCart,
  setItemQty,
  viewCart,
  type CartOwner,
} from './service.js';

const StockStatus = z.enum(['IN_STOCK', 'LOW_STOCK', 'OUT_OF_STOCK']);

export const CartSchema = z.object({
  lines: z.array(
    z.object({
      variantId: z.uuid(),
      productName: z.string(),
      productSlug: z.string(),
      size: z.string(),
      colour: z.string(),
      image: z.object({ url: z.string(), altText: z.string() }).nullable(),
      qty: z.number().int(),
      unitPrice: z.number().int(),
      originalUnitPrice: z.number().int(),
      discount: z.number().int(),
      lineTotal: z.number().int(),
      offer: OfferSummarySchema.nullable(),
      stockStatus: StockStatus,
      issue: z.enum(['UNAVAILABLE', 'OUT_OF_STOCK', 'NOT_ENOUGH_STOCK']).nullable(),
    }),
  ),
  itemCount: z.number().int(),
  subtotal: z.number().int(),
  discountTotal: z.number().int(),
  offers: z.array(
    z.object({
      offerId: z.uuid(),
      slug: z.string(),
      title: z.string(),
      discount: z.number().int(),
    }),
  ),
  coupon: z
    .object({
      code: z.string(),
      discount: z.number().int(),
      problem: z
        .enum(['NOT_VALID', 'NOT_STARTED', 'EXPIRED', 'USED_UP', 'ALREADY_USED', 'MIN_ORDER'])
        .nullable(),
      message: z.string().nullable(),
      shortBy: z.number().int().nullable(),
    })
    .nullable(),
  deliveryFee: z.number().int().nullable(),
  total: z.number().int().nullable(),
  freeDeliveryThreshold: z.number().int().nullable(),
  limits: z.object({ maxQtyPerVariant: z.number().int(), maxItemsPerOrder: z.number().int() }),
  canCheckout: z.boolean(),
});

const Qty = z.number().int().min(1).max(100);
const VariantParams = z.object({ variantId: z.uuid() });

/** The cart owner for this request: the signed-in customer, else the guest cookie. */
export function cartOwner(req: Request, auth: CustomerAuth | null, secure: boolean): CartOwner {
  const token = readCookie(req, cartCookieName(secure));
  return {
    userId: auth?.user.id ?? null,
    guestToken: token && /^[\w-]{20,100}$/.test(token) ? token : null,
  };
}

export function clearCartCookie(res: Response, secure: boolean): void {
  res.clearCookie(cartCookieName(secure), cartCookieOptions(secure));
}

/** Cart routes. Guests and signed-in customers both have a cart (FR-05). */
export function cartRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  auth: AuthServices,
): Router {
  const router = Router();
  const mount = '/cart';
  const secure = auth.config.secureCookies;

  async function resolve(req: Request, res: Response, customer: CustomerAuth | null) {
    const owner = cartOwner(req, customer, secure);
    const resolved = await resolveCart(prisma, owner, auth.now());
    if (resolved.clearGuestCookie) clearCartCookie(res, secure);
    res.setHeader('Cache-Control', 'no-store');
    return { owner, cartId: resolved.cartId };
  }

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/',
      access: access.optionalCustomer,
      summary:
        'The caller’s cart with live prices and stock. With districtId, also the delivery fee and total.',
      tags: ['cart'],
      query: z.object({ districtId: z.coerce.number().int().min(1).max(10_000).optional() }),
      response: CartSchema,
    },
    async ({ query }, { req, res, auth: customer }) => {
      const { cartId } = await resolve(req, res, customer);
      return viewCart(prisma, cartId, auth.now(), query.districtId);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/items',
      access: access.optionalCustomer,
      summary:
        'Adds a quantity of one size and colour to the cart. Creates a guest cart if needed.',
      tags: ['cart'],
      body: z.object({ variantId: z.uuid(), qty: Qty }).strict(),
      response: CartSchema,
    },
    async ({ body }, { req, res, auth: customer }) => {
      await auth.limiter.hit(RATE_RULES.cartWritePerIp, clientIp(req));
      const { owner, cartId } = await resolve(req, res, customer);
      const result = await addItem(prisma, owner, cartId, body, auth.now());
      if (result.newGuestToken) {
        res.cookie(
          cartCookieName(secure),
          result.newGuestToken,
          cartCookieOptions(secure, CART_TTL_MS),
        );
      }
      return viewCart(prisma, result.cartId, auth.now());
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'put',
      path: '/items/:variantId',
      access: access.optionalCustomer,
      summary: 'Sets the quantity of a cart line.',
      tags: ['cart'],
      params: VariantParams,
      body: z.object({ qty: Qty }).strict(),
      response: CartSchema,
    },
    async ({ params, body }, { req, res, auth: customer }) => {
      await auth.limiter.hit(RATE_RULES.cartWritePerIp, clientIp(req));
      const { cartId } = await resolve(req, res, customer);
      await setItemQty(prisma, cartId, { variantId: params.variantId, qty: body.qty }, auth.now());
      return viewCart(prisma, cartId, auth.now());
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'delete',
      path: '/items/:variantId',
      access: access.optionalCustomer,
      summary: 'Removes a line from the cart.',
      tags: ['cart'],
      params: VariantParams,
      response: CartSchema,
    },
    async ({ params }, { req, res, auth: customer }) => {
      await auth.limiter.hit(RATE_RULES.cartWritePerIp, clientIp(req));
      const { cartId } = await resolve(req, res, customer);
      await removeItem(prisma, cartId, params.variantId);
      return viewCart(prisma, cartId, auth.now());
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'put',
      path: '/coupon',
      access: access.optionalCustomer,
      summary:
        'Puts a coupon code on the cart (one per order). Unknown or switched-off codes get the same answer.',
      tags: ['cart'],
      body: z
        .object({
          code: z
            .string()
            .trim()
            .toUpperCase()
            .regex(COUPON_CODE_PATTERN, 'Enter the code as it was given to you'),
        })
        .strict(),
      response: CartSchema,
    },
    async ({ body }, { req, res, auth: customer }) => {
      await auth.limiter.hit(RATE_RULES.couponTryPerIp, clientIp(req));
      const { cartId } = await resolve(req, res, customer);
      await applyCoupon(prisma, cartId, body.code, auth.now());
      return viewCart(prisma, cartId, auth.now());
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'delete',
      path: '/coupon',
      access: access.optionalCustomer,
      summary: 'Takes the coupon code off the cart.',
      tags: ['cart'],
      response: CartSchema,
    },
    async (_input, { req, res, auth: customer }) => {
      await auth.limiter.hit(RATE_RULES.cartWritePerIp, clientIp(req));
      const { cartId } = await resolve(req, res, customer);
      await removeCoupon(prisma, cartId);
      return viewCart(prisma, cartId, auth.now());
    },
  );

  return router;
}
