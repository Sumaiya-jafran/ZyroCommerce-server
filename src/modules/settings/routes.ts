import { Router } from 'express';
import { z } from 'zod';

import { defineRoute, type RouteRegistry } from '../../http/route.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import { requestId } from '../../http/client-ip.js';
import {
  getDeliverySettings,
  getGeneralSettings,
  SETTING_SCHEMAS,
  updateDeliverySettings,
  updateGeneralSettings,
} from './service.js';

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

/** Every general setting with its own validation (money in paisa, sizes in bytes). */
const GeneralSettingsSchema = z.object({
  'shop.name': SETTING_SCHEMAS['shop.name'],
  'shop.contactPhone': SETTING_SCHEMAS['shop.contactPhone'],
  'shop.contactEmail': SETTING_SCHEMAS['shop.contactEmail'],
  'shop.address': SETTING_SCHEMAS['shop.address'],
  'shop.whatsappNumber': SETTING_SCHEMAS['shop.whatsappNumber'],
  'payments.codEnabled': SETTING_SCHEMAS['payments.codEnabled'],
  'notifications.customerOrderEmail': SETTING_SCHEMAS['notifications.customerOrderEmail'],
  'notifications.newOrderEmail': SETTING_SCHEMAS['notifications.newOrderEmail'],
  'order.maxQtyPerVariant': SETTING_SCHEMAS['order.maxQtyPerVariant'],
  'order.maxItemsPerOrder': SETTING_SCHEMAS['order.maxItemsPerOrder'],
  'orders.autoCancelHours': SETTING_SCHEMAS['orders.autoCancelHours'],
  'orders.returnWindowDays': SETTING_SCHEMAS['orders.returnWindowDays'],
  'risk.highValueThreshold': SETTING_SCHEMAS['risk.highValueThreshold'],
  'uploads.maxImageBytes': SETTING_SCHEMAS['uploads.maxImageBytes'],
  'courier.mode': SETTING_SCHEMAS['courier.mode'],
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
      summary:
        'Public shop details: delivery fees, free-delivery threshold, WhatsApp number, contact details and whether checkout is open.',
      tags: ['shop'],
      response: DeliverySettingsSchema.extend({
        whatsappNumber: z.string().nullable(),
        shopName: z.string(),
        contactPhone: z.string().nullable(),
        contactEmail: z.string().nullable(),
        address: z.string().nullable(),
        /** False while Cash on Delivery is switched off: checkout is paused. */
        checkoutOpen: z.boolean(),
      }),
    },
    async (_input, { res }) => {
      const [delivery, general] = await Promise.all([
        getDeliverySettings(prisma),
        getGeneralSettings(prisma),
      ]);
      res.setHeader('Cache-Control', 'public, max-age=60');
      return {
        ...delivery,
        whatsappNumber: general['shop.whatsappNumber'],
        shopName: general['shop.name'],
        contactPhone: general['shop.contactPhone'],
        contactEmail: general['shop.contactEmail'],
        address: general['shop.address'],
        checkoutOpen: general['payments.codEnabled'],
      };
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

  defineRoute(
    admin,
    registry,
    '/admin/settings',
    {
      method: 'get',
      path: '/general',
      access: access.staff('SETTINGS_MANAGE'),
      summary:
        'Shop profile, payment methods, notifications, order rules, uploads and the courier sandbox switch.',
      tags: ['admin-settings'],
      response: GeneralSettingsSchema,
    },
    async (_input, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return getGeneralSettings(prisma);
    },
  );

  defineRoute(
    admin,
    registry,
    '/admin/settings',
    {
      method: 'patch',
      path: '/general',
      access: access.staff('SETTINGS_MANAGE'),
      summary: 'Changes the given general settings. One audit entry lists every changed value.',
      tags: ['admin-settings'],
      body: GeneralSettingsSchema.partial().strict(),
      response: GeneralSettingsSchema,
    },
    async ({ body }, { req, auth }) =>
      updateGeneralSettings(prisma, body, auth.actor, requestId(req)),
  );

  return { shop, admin };
}
