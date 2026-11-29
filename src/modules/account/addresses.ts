import { Router } from 'express';
import { z } from 'zod';

import { formatBdMobile, normaliseBdMobile } from '../../domain/phone.js';
import { defineRoute, type RouteRegistry } from '../../http/route.js';
import { AppError } from '../../lib/errors.js';
import { blankToNull } from '../../lib/text.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { access } from '../auth/gate.js';
import { checkoutErrors, MAX_SAVED_ADDRESSES } from '../checkout/service.js';

const AddressSchema = z.object({
  id: z.uuid(),
  label: z.string().nullable(),
  recipientName: z.string(),
  phone: z.string(),
  divisionId: z.number().int(),
  districtId: z.number().int(),
  upazilaId: z.number().int(),
  division: z.string(),
  district: z.string(),
  upazila: z.string(),
  line: z.string(),
  deliveryInstructions: z.string().nullable(),
  isDefault: z.boolean(),
});

const addressInclude = { upazilaRef: { include: { district: true } } } as const;

/** Saved delivery addresses for signed-in customers (FR-09), used to fill in checkout. */
export function addressesRouter(registry: RouteRegistry, prisma: PrismaClient): Router {
  const router = Router();
  const mount = '/account';

  const list = async (userId: string) => {
    const rows = await prisma.address.findMany({
      where: { userId },
      include: addressInclude,
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
    return {
      addresses: rows.map((a) => ({
        id: a.id,
        label: a.label,
        recipientName: a.recipientName,
        phone: formatBdMobile(a.phone),
        divisionId: a.upazilaRef.district.divisionId,
        districtId: a.upazilaRef.districtId,
        upazilaId: a.upazilaId,
        division: a.division,
        district: a.district,
        upazila: a.upazila,
        line: a.line,
        deliveryInstructions: a.deliveryInstructions,
        isDefault: a.isDefault,
      })),
    };
  };
  const ListSchema = z.object({ addresses: z.array(AddressSchema) });

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/addresses',
      access: access.customer,
      summary: 'The signed-in customer’s saved addresses, default first.',
      tags: ['account'],
      response: ListSchema,
    },
    async (_input, { res, auth }) => {
      res.setHeader('Cache-Control', 'no-store');
      return list(auth.user.id);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/addresses',
      access: access.customer,
      summary: `Saves an address (at most ${String(MAX_SAVED_ADDRESSES)}).`,
      tags: ['account'],
      body: z
        .object({
          label: z.string().trim().max(40).optional(),
          recipientName: z.string().trim().min(2).max(100),
          phone: z.string().trim().min(10).max(20),
          upazilaId: z.number().int().positive(),
          line: z.string().trim().min(5).max(300),
          deliveryInstructions: z.string().trim().max(300).optional(),
          isDefault: z.boolean().optional(),
        })
        .strict(),
      response: ListSchema,
      successStatus: 201,
    },
    async ({ body }, { auth }) => {
      const phone = normaliseBdMobile(body.phone);
      if (!phone) throw checkoutErrors.invalidPhone();
      const upazila = await prisma.upazila.findUnique({
        where: { id: body.upazilaId },
        include: { district: { include: { division: true } } },
      });
      if (!upazila) throw checkoutErrors.invalidLocation();
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${auth.user.id}::uuid FOR UPDATE`;
        const count = await tx.address.count({ where: { userId: auth.user.id } });
        if (count >= MAX_SAVED_ADDRESSES) {
          throw new AppError(
            422,
            'ADDRESS_LIMIT',
            `You can save up to ${String(MAX_SAVED_ADDRESSES)} addresses`,
          );
        }
        const isDefault = count === 0 || body.isDefault === true;
        if (isDefault) {
          await tx.address.updateMany({
            where: { userId: auth.user.id },
            data: { isDefault: false },
          });
        }
        await tx.address.create({
          data: {
            userId: auth.user.id,
            label: blankToNull(body.label),
            recipientName: body.recipientName,
            phone,
            upazilaId: upazila.id,
            division: upazila.district.division.name,
            district: upazila.district.name,
            upazila: upazila.name,
            line: body.line,
            deliveryInstructions: blankToNull(body.deliveryInstructions),
            isDefault,
          },
        });
      });
      return list(auth.user.id);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'delete',
      path: '/addresses/:id',
      access: access.customer,
      summary: 'Deletes one of the signed-in customer’s saved addresses.',
      tags: ['account'],
      params: z.object({ id: z.uuid() }),
      response: ListSchema,
    },
    async ({ params }, { auth }) => {
      await prisma.$transaction(async (tx) => {
        const removed = await tx.address.deleteMany({
          where: { id: params.id, userId: auth.user.id },
        });
        if (removed.count === 0) throw new AppError(404, 'NOT_FOUND', 'Address not found');
        const hasDefault = await tx.address.count({
          where: { userId: auth.user.id, isDefault: true },
        });
        if (hasDefault === 0) {
          const next = await tx.address.findFirst({
            where: { userId: auth.user.id },
            orderBy: { createdAt: 'asc' },
          });
          if (next) await tx.address.update({ where: { id: next.id }, data: { isDefault: true } });
        }
      });
      return list(auth.user.id);
    },
  );

  return router;
}
