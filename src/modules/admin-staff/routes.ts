import { Router } from 'express';
import { z } from 'zod';

import {
  ALL_PERMISSIONS,
  Permission,
  PRESET_PERMISSIONS,
  StaffPreset,
} from '../../domain/permissions.js';
import { requestId } from '../../http/client-ip.js';
import { defineRoute, type RouteRegistry } from '../../http/route.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import { EmailInput } from '../auth/schemas.js';
import type { AuthServices } from '../auth/services.js';
import { getStaff, listStaff, staffActivity, StaffAdminService } from './service.js';

const Id = z.uuid();
const PermissionSchema = z.enum(Permission);
const PresetSchema = z.enum(StaffPreset);
const Name = z.string().trim().min(1).max(120);

export const StaffSchema = z.object({
  id: Id,
  name: z.string(),
  email: z.string(),
  role: z.enum(['ADMIN', 'STAFF']),
  preset: PresetSchema.nullable(),
  isActive: z.boolean(),
  passwordSet: z.boolean(),
  twoFactorEnabled: z.boolean(),
  permissions: z.array(PermissionSchema),
  lastSignInAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

export function adminStaffRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  auth: AuthServices,
): Router {
  const router = Router();
  const mount = '/admin/staff';
  const tags = ['admin-staff'];
  const manage = access.staff('STAFF_MANAGE');
  const service = new StaffAdminService({
    prisma,
    sessions: auth.sessions,
    mailer: auth.mailer,
    logger: auth.logger,
    webOrigin: auth.config.webOrigin,
    twoFactor: auth.twoFactor,
    now: auth.now,
  });

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/',
      access: manage,
      summary: 'Admin and staff accounts, with each preset’s starting permissions.',
      tags,
      response: z.object({
        items: z.array(StaffSchema),
        permissions: z.array(PermissionSchema),
        presets: z.array(
          z.object({ preset: PresetSchema, permissions: z.array(PermissionSchema) }),
        ),
      }),
    },
    async (_input, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return {
        items: await listStaff(prisma),
        permissions: [...ALL_PERMISSIONS],
        presets: Object.values(StaffPreset).map((preset) => ({
          preset,
          permissions: [...PRESET_PERMISSIONS[preset]],
        })),
      };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/',
      access: manage,
      summary:
        'Creates a staff account and emails a link to choose a password. Permissions default to the preset’s. Audited.',
      tags,
      body: z
        .object({
          name: Name,
          email: EmailInput,
          preset: PresetSchema,
          permissions: z.array(PermissionSchema).max(20).optional(),
        })
        .strict(),
      response: StaffSchema,
      successStatus: 201,
    },
    async ({ body }, { req, auth: staff }) => service.create(body, staff.actor, requestId(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/:id',
      access: manage,
      summary: 'One account.',
      tags,
      params: z.object({ id: Id }),
      response: StaffSchema,
    },
    async ({ params }, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return getStaff(prisma, params.id);
    },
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
        'Renames a staff account, changes its preset, or sets its permissions (the full list). Applies on the next request. Audited.',
      tags,
      params: z.object({ id: Id }),
      body: z
        .object({
          name: Name.optional(),
          preset: PresetSchema.optional(),
          permissions: z.array(PermissionSchema).max(20).optional(),
        })
        .strict(),
      response: StaffSchema,
    },
    async ({ params, body }, { req, auth: staff }) =>
      service.update(params.id, body, staff.actor, requestId(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/:id/active',
      access: manage,
      summary:
        'Switches an account off (signed out everywhere at once) or on. You cannot switch yourself off, and one admin must stay active. Audited.',
      tags,
      params: z.object({ id: Id }),
      body: z.object({ active: z.boolean() }).strict(),
      response: StaffSchema,
    },
    async ({ params, body }, { req, auth: staff }) =>
      service.setActive(params.id, body.active, staff.actor, requestId(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/:id/two-factor/reset',
      access: manage,
      summary:
        'Clears someone’s two-step sign-in after a lost phone and signs them out everywhere; they set it up again at their next sign-in. Not for your own account; only an admin can reset an admin. Audited (A-110).',
      tags,
      params: z.object({ id: Id }),
      response: StaffSchema,
    },
    async ({ params }, { req, auth: staff }) =>
      service.resetTwoFactor(params.id, staff.actor, staff.user.role === 'ADMIN', requestId(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/:id/invite',
      access: manage,
      summary: 'Emails a new link to choose a password; earlier links stop working.',
      tags,
      params: z.object({ id: Id }),
      response: z.object({ ok: z.literal(true) }),
    },
    async ({ params }, { req, auth: staff }) => {
      await service.resendInvite(params.id, staff.actor, requestId(req));
      return { ok: true as const };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/:id/activity',
      access: manage,
      summary: 'Staff activity history (FR-18): what this person changed, newest first.',
      tags,
      params: z.object({ id: Id }),
      query: z.object({ page: z.coerce.number().int().min(1).max(1000).default(1) }),
      response: z.object({
        items: z.array(
          z.object({
            id: Id,
            action: z.string(),
            entity: z.string(),
            entityId: z.string(),
            createdAt: z.iso.datetime(),
          }),
        ),
        total: z.number().int(),
        page: z.number().int(),
        pageSize: z.number().int(),
      }),
    },
    async ({ params, query }, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return staffActivity(prisma, params.id, query.page);
    },
  );

  return router;
}
