import { Router } from 'express';
import { z } from 'zod';

import { defineRoute, type RouteRegistry } from '../../http/route.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import { getDeliverySettings, getSetting, updateDeliverySettings } from './service.js';

const Paisa = z.number().int().min(0).max(10_000_000);

const DeliverySettingsSchema = z.object({
  rules: z.array(
    z.object({
      id: z.uuid(),
      districtId: z.number().int().nullable(),
      districtName: z.string().nullable(),
      minOrderValue: z.number().int(),
      fee: z.number().int(),
    }),
  ),
  freeDeliveryThreshold: z.number().int().nullable(),
});

export function settingsRouters(
  registry: RouteRegistry,
  prisma: PrismaClient,
): { shop: Router; admin: Router } {
  const shop = Router();
  const admin = Router();

  defineRoute(
    shop,
    registry,
    '/shop',
    {
      method: 'get',
      path: '/info',
      access: access.public,
      summary: 'Public shop details: delivery fees, free-delivery threshold, WhatsApp number.',
      tags: ['shop'],
      response: DeliverySettingsSchema.extend({ whatsappNumber: z.string().nullable() }),
    },
    async (_input, { res }) => {
      const [delivery, whatsappNumber] = await Promise.all([
        getDeliverySettings(prisma),
        getSetting(prisma, 'shop.whatsappNumber'),
      ]);
      res.setHeader('Cache-Control', 'public, max-age=60');
      return { ...delivery, whatsappNumber };
    },
  );

  defineRoute(
    admin,
    registry,
    '/admin/settings',
    {
      method: 'get',
      path: '/delivery',
      access: access.staff('SETTINGS_MANAGE'),
      summary: 'Delivery fees by district and the free-delivery threshold.',
      tags: ['admin-settings'],
      response: DeliverySettingsSchema,
    },
    async (_input, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return getDeliverySettings(prisma);
    },
  );

  defineRoute(
    admin,
    registry,
    '/admin/settings',
    {
      method: 'put',
      path: '/delivery',
      access: access.staff('SETTINGS_MANAGE'),
      summary:
        'Replaces the delivery fee table. One rule with no district and minimum 0 is required (the fee for all other districts). Audited.',
      tags: ['admin-settings'],
      body: z
        .object({
          rules: z
            .array(
              z
                .object({
                  districtId: z.number().int().positive().nullable(),
                  minOrderValue: Paisa,
                  fee: Paisa,
                })
                .strict(),
            )
            .min(1)
            .max(200),
          freeDeliveryThreshold: Paisa.nullable(),
        })
        .strict(),
      response: DeliverySettingsSchema,
    },
    async ({ body }, { req, auth }) =>
      updateDeliverySettings(
        prisma,
        body,
        auth.actor,
        typeof req.id === 'string' ? req.id : undefined,
      ),
  );

  return { shop, admin };
}
