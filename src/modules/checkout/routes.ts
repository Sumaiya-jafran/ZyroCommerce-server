import { Router } from 'express';
import { z } from 'zod';

import { clientIp } from '../../http/client-ip.js';
import { defineRoute, type RouteRegistry } from '../../http/route.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import { EmailInput } from '../auth/schemas.js';
import type { AuthServices } from '../auth/services.js';
import { cartOwner, clearCartCookie } from '../cart/routes.js';
import { resolveCart } from '../cart/service.js';
import type { CheckoutService } from './service.js';

const Text = (min: number, max: number) => z.string().trim().min(min).max(max);

export const CheckoutBody = z
  .object({
    /** A new random UUID per checkout attempt; resend the same one when retrying the same submit. */
    idempotencyKey: z.uuid(),
    name: Text(2, 100),
    phone: z.string().trim().min(10).max(20),
    email: z.union([EmailInput, z.literal('').transform(() => undefined)]).optional(),
    upazilaId: z.number().int().positive(),
    addressLine: Text(5, 300),
    deliveryInstructions: z.string().trim().max(300).optional(),
    expectedTotal: z.number().int().min(0),
    saveAddress: z.boolean().optional(),
  })
  .strict();

/** POST /checkout: places a Cash on Delivery order from the caller's cart (guests welcome). */
export function checkoutRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  auth: AuthServices,
  checkout: CheckoutService,
): Router {
  const router = Router();
  const secure = auth.config.secureCookies;

  defineRoute(
    router,
    registry,
    '/checkout',
    {
      method: 'post',
      path: '/',
      access: access.optionalCustomer,
      summary:
        'Places a Cash on Delivery order from the cart. Prices, stock and delivery are checked on the server; resending the same idempotencyKey returns the first order.',
      tags: ['checkout'],
      body: CheckoutBody,
      response: z.object({
        orderNumber: z.string(),
        lookupToken: z.string(),
        total: z.number().int(),
        replayed: z.boolean(),
      }),
      successStatus: 201,
    },
    async ({ body }, { req, res, auth: customer }) => {
      res.setHeader('Cache-Control', 'no-store');
      const owner = cartOwner(req, customer, secure);
      const resolved = await resolveCart(prisma, owner, auth.now());
      if (resolved.clearGuestCookie) clearCartCookie(res, secure);
      return checkout.placeOrder({
        body,
        cartId: resolved.cartId,
        userId: customer?.user.id ?? null,
        ip: clientIp(req),
      });
    },
  );

  return router;
}
