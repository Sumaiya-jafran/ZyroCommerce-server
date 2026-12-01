import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';

import { PRINT_NAME_MAX_LIMIT, PRINT_NUMBER_MAX_LIMIT } from '../../domain/printing.js';
import { requestId } from '../../http/client-ip.js';
import { defineRoute, type RouteRegistry } from '../../http/route.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { SLUG_PATTERN } from '../../lib/slug.js';
import { readCookie, sessionCookieNames } from '../auth/cookies.js';
import { CSRF_HEADER } from '../auth/csrf.js';
import { access, authErrors } from '../auth/gate.js';
import type { AuthServices } from '../auth/services.js';
import { adjustStock, resolveQuarantine } from '../inventory/service.js';
import type { ImageStorage } from '../media/storage.js';
import { getSetting } from '../settings/service.js';
import { addProductImage, arrangeImages, deleteImage, updateImageAlt } from './images.js';
import { IMPORT_MAX_ROWS, importProductsCsv } from './import.js';
import { listAdminProducts, listMovements, productsCsv, stockAttention } from './queries.js';
import { createReference, createSizeChart, listReference, SizeChartRows } from './reference.js';
import {
  createProduct,
  createVariant,
  duplicateProduct,
  loadAdminProduct,
  setProductStatus,
  updateProduct,
  updateVariant,
} from './service.js';

const Paisa = z.number().int().min(0).max(100_000_000);
const Id = z.uuid();
const OptionalText = (max: number) => z.string().trim().max(max).nullable().optional();
const Status = z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']);

const ProductFieldsSchema = z.object({
  name: z.string().trim().min(2).max(150),
  slug: z
    .string()
    .trim()
    .max(100)
    .regex(SLUG_PATTERN, 'Use lower-case letters, numbers and hyphens')
    .optional(),
  description: z.string().trim().min(1).max(5000),
  categoryId: Id,
  leagueId: Id.nullable().optional(),
  teamId: Id.nullable().optional(),
  brandId: Id.nullable().optional(),
  sizeChartId: Id.nullable().optional(),
  originalPrice: Paisa,
  salePrice: Paisa.nullable().optional(),
  printEnabled: z.boolean().optional(),
  printPrice: Paisa.optional(),
  printNameMax: z.number().int().min(1).max(PRINT_NAME_MAX_LIMIT).optional(),
  printNumberMax: z.number().int().min(0).max(PRINT_NUMBER_MAX_LIMIT).optional(),
  seoTitle: OptionalText(70),
  seoDescription: OptionalText(160),
});

const VariantFieldsSchema = z.object({
  size: z.string().trim().min(1).max(10),
  colour: z.string().trim().min(1).max(40),
  sku: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9-]{1,63}$/, 'SKU: letters, numbers and hyphens'),
  price: Paisa.nullable().optional(),
  lowStockThreshold: z.number().int().min(0).max(1000).nullable().optional(),
});

const ImageSchema = z.object({
  id: Id,
  url: z.string(),
  altText: z.string(),
  sortOrder: z.number().int(),
  isPrimary: z.boolean(),
  width: z.number().int(),
  height: z.number().int(),
});
const Named = z.object({ id: Id, name: z.string() }).nullable();

export const AdminProductSchema = z.object({
  id: Id,
  name: z.string(),
  slug: z.string(),
  description: z.string(),
  status: Status,
  category: z.object({ id: Id, name: z.string() }),
  league: Named,
  team: Named,
  brand: Named,
  sizeChart: Named,
  originalPrice: z.number().int(),
  salePrice: z.number().int().nullable(),
  printEnabled: z.boolean(),
  printPrice: z.number().int(),
  printNameMax: z.number().int(),
  printNumberMax: z.number().int(),
  seoTitle: z.string().nullable(),
  seoDescription: z.string().nullable(),
  publishedAt: z.iso.datetime().nullable(),
  archivedAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime(),
  images: z.array(ImageSchema),
  variants: z.array(
    z.object({
      id: Id,
      size: z.string(),
      colour: z.string(),
      sku: z.string(),
      price: z.number().int().nullable(),
      stockQty: z.number().int(),
      quarantineQty: z.number().int(),
      lowStockThreshold: z.number().int().nullable(),
      isLowStock: z.boolean(),
      isActive: z.boolean(),
    }),
  ),
});

/** Largest upload multer will buffer; the shop setting (default 5 MB) is checked after. */
const HARD_UPLOAD_LIMIT = 10_000_000;

/**
 * Cheap checks before a multipart body is read into memory: an admin session cookie and the
 * CSRF header must be present. The full sign-in, permission and CSRF checks still run in the
 * route itself; this only stops anonymous requests from making the server buffer large files.
 */
export function uploadGuard(secure: boolean) {
  const names = sessionCookieNames('ADMIN', secure);
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: HARD_UPLOAD_LIMIT, files: 1, fields: 5, fieldSize: 2_000 },
  }).single('file');
  return (req: Request, res: Response, next: NextFunction) => {
    if (!readCookie(req, names.access) || !req.get(CSRF_HEADER)) {
      next(authErrors.required());
      return;
    }
    upload(req, res, (error: unknown) => {
      if (error instanceof multer.MulterError) {
        next(
          error.code === 'LIMIT_FILE_SIZE'
            ? new AppError(413, 'FILE_TOO_LARGE', 'The photo is too large')
            : new AppError(400, 'BAD_UPLOAD', 'Send one photo in the "file" field'),
        );
        return;
      }
      next(error);
    });
  };
}

export function adminCatalogRouter(
  registry: RouteRegistry,
  prisma: PrismaClient,
  auth: AuthServices,
  storage: ImageStorage,
): Router {
  const router = Router();
  const mount = '/admin/catalog';
  const manage = access.staff('PRODUCTS_MANAGE');
  const tags = ['admin-catalog'];
  const rid = (req: Request) => requestId(req);

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/products',
      access: manage,
      summary: 'Products for the admin list, newest change first. Search by name, slug or SKU.',
      tags,
      query: z.object({
        q: z.string().trim().max(100).optional(),
        status: Status.optional(),
        page: z.coerce.number().int().min(1).max(1000).default(1),
      }),
      response: z.object({
        items: z.array(
          z.object({
            id: Id,
            name: z.string(),
            slug: z.string(),
            status: Status,
            category: z.string(),
            originalPrice: z.number().int(),
            salePrice: z.number().int().nullable(),
            variantCount: z.number().int(),
            stockTotal: z.number().int(),
            lowStockCount: z.number().int(),
            imageUrl: z.string().nullable(),
            updatedAt: z.iso.datetime(),
          }),
        ),
        total: z.number().int(),
        page: z.number().int(),
        pageSize: z.number().int(),
      }),
    },
    async ({ query }, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return listAdminProducts(prisma, { ...query, pageSize: 25 });
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/products/export.csv',
      access: manage,
      summary: 'Every product and size as CSV (FR-13). Prices in taka.',
      tags,
      response: z.undefined(),
      responseType: 'csv',
    },
    async (_input, { res }) => {
      const csv = await productsCsv(prisma);
      const date = new Date().toISOString().slice(0, 10);
      res
        .status(200)
        .setHeader('Cache-Control', 'no-store')
        .setHeader('Content-Type', 'text/csv; charset=utf-8')
        .setHeader(
          'Content-Disposition',
          `attachment; filename="zyrocommerce-products-${date}.csv"`,
        )
        .send(csv);
      return undefined;
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/products/:id',
      access: manage,
      summary: 'One product with its sizes, stock and photos.',
      tags,
      params: z.object({ id: Id }),
      response: AdminProductSchema,
    },
    async ({ params }, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return loadAdminProduct(prisma, params.id);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/products',
      access: manage,
      summary: 'Creates a draft product. Audited.',
      tags,
      body: ProductFieldsSchema.strict(),
      response: AdminProductSchema,
      successStatus: 201,
    },
    async ({ body }, { req, auth: staff }) => createProduct(prisma, body, staff.actor, rid(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'patch',
      path: '/products/:id',
      access: manage,
      summary: 'Edits product details. Price changes are written to the audit log.',
      tags,
      params: z.object({ id: Id }),
      body: ProductFieldsSchema.partial().strict(),
      response: AdminProductSchema,
    },
    async ({ params, body }, { req, auth: staff }) =>
      updateProduct(prisma, params.id, body, staff.actor, rid(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/products/:id/status',
      access: manage,
      summary: 'Publish, unpublish (draft) or archive. Products are never deleted.',
      tags,
      params: z.object({ id: Id }),
      body: z.object({ status: Status }).strict(),
      response: AdminProductSchema,
    },
    async ({ params, body }, { req, auth: staff }) =>
      setProductStatus(prisma, params.id, body.status, staff.actor, rid(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/products/:id/duplicate',
      access: manage,
      summary: 'Copies a product as a draft, with photos and sizes but no stock.',
      tags,
      params: z.object({ id: Id }),
      response: AdminProductSchema,
      successStatus: 201,
    },
    async ({ params }, { req, auth: staff }) =>
      duplicateProduct(prisma, params.id, staff.actor, rid(req)),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/products/:id/variants',
      access: manage,
      summary:
        'Adds a size and colour. Opening stock (initialStock) also needs the Manage stock permission.',
      tags,
      params: z.object({ id: Id }),
      body: VariantFieldsSchema.extend({
        initialStock: z.number().int().min(0).max(100_000).optional(),
      }).strict(),
      response: AdminProductSchema,
      successStatus: 201,
    },
    async ({ params, body }, { req, auth: staff }) => {
      if (body.initialStock && !staff.permissions.has('STOCK_MANAGE')) throw authErrors.forbidden();
      return createVariant(prisma, params.id, body, staff.actor, rid(req));
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'patch',
      path: '/variants/:id',
      access: manage,
      summary:
        'Edits a size, or turns it off (sizes are never deleted). Price changes are audited.',
      tags,
      params: z.object({ id: Id }),
      body: VariantFieldsSchema.partial().extend({ isActive: z.boolean().optional() }).strict(),
      response: AdminProductSchema,
    },
    async ({ params, body }, { req, auth: staff }) =>
      updateVariant(prisma, params.id, body, staff.actor, rid(req)),
  );

  const ImportAction = z.enum(['CREATE', 'UPDATE', 'UNCHANGED']).nullable();
  router.post('/products/import', uploadGuard(auth.config.secureCookies));
  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/products/import',
      access: manage,
      summary: `Imports products and sizes from CSV (multipart field "file", same columns as the export, at most ${String(IMPORT_MAX_ROWS)} rows). apply=false only checks the file and lists the changes; apply=true writes every row or none.`,
      tags,
      body: z.object({ apply: z.enum(['true', 'false']).default('false') }),
      bodyType: 'multipart',
      response: z.object({
        applied: z.boolean(),
        rows: z.array(
          z.object({
            row: z.number().int(),
            slug: z.string(),
            sku: z.string(),
            product: ImportAction,
            variant: ImportAction,
            changes: z.array(z.string()),
            errors: z.array(z.string()),
          }),
        ),
        summary: z.object({
          productsCreated: z.number().int(),
          productsUpdated: z.number().int(),
          sizesCreated: z.number().int(),
          sizesUpdated: z.number().int(),
          unchanged: z.number().int(),
          rowsWithErrors: z.number().int(),
        }),
      }),
    },
    async ({ body }, { req, auth: staff }) => {
      const file = req.file;
      if (!file) throw new AppError(400, 'BAD_UPLOAD', 'Send one CSV file in the "file" field');
      if (file.size > 2_000_000) {
        throw new AppError(413, 'FILE_TOO_LARGE', 'CSV files can be up to 2 MB');
      }
      const text = new TextDecoder('utf-8', { fatal: false }).decode(file.buffer);
      if (text.includes('\uFFFD')) {
        throw new AppError(422, 'INVALID_CSV', 'Save the file as CSV UTF-8 and try again');
      }
      return importProductsCsv(prisma, text, {
        apply: body.apply === 'true',
        actor: staff.actor,
        canSetStock: staff.permissions.has('STOCK_MANAGE'),
        requestId: rid(req),
      });
    },
  );

  router.post('/products/:id/images', uploadGuard(auth.config.secureCookies));
  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/products/:id/images',
      access: manage,
      summary:
        'Uploads a photo (multipart field "file"). It is checked, re-encoded as WebP and resized to at most 1600 px.',
      tags,
      params: z.object({ id: Id }),
      body: z.object({ altText: z.string().trim().min(3).max(200) }),
      bodyType: 'multipart',
      response: AdminProductSchema,
      successStatus: 201,
    },
    async ({ params, body }, { req, auth: staff }) => {
      const file = req.file;
      if (!file) throw new AppError(400, 'BAD_UPLOAD', 'Send one photo in the "file" field');
      const maxBytes = await getSetting(prisma, 'uploads.maxImageBytes');
      if (file.size > maxBytes) {
        throw new AppError(
          413,
          'FILE_TOO_LARGE',
          `Photos can be up to ${String(Math.floor(maxBytes / 1_000_000))} MB`,
        );
      }
      return addProductImage(prisma, storage, {
        productId: params.id,
        bytes: file.buffer,
        altText: body.altText,
        actor: staff.actor,
        ...(rid(req) ? { requestId: rid(req) } : {}),
      });
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'put',
      path: '/products/:id/images/arrangement',
      access: manage,
      summary: 'Sets the photo order and the primary photo.',
      tags,
      params: z.object({ id: Id }),
      body: z.object({ imageIds: z.array(Id).min(1).max(50), primaryId: Id }).strict(),
      response: AdminProductSchema,
    },
    async ({ params, body }) => arrangeImages(prisma, params.id, body),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'patch',
      path: '/images/:id',
      access: manage,
      summary: 'Changes a photo’s description (alt text).',
      tags,
      params: z.object({ id: Id }),
      body: z.object({ altText: z.string().trim().min(3).max(200) }).strict(),
      response: AdminProductSchema,
    },
    async ({ params, body }) => updateImageAlt(prisma, params.id, body.altText),
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'delete',
      path: '/images/:id',
      access: manage,
      summary: 'Removes a photo. The next photo becomes primary if needed.',
      tags,
      params: z.object({ id: Id }),
      response: AdminProductSchema,
    },
    async ({ params }, { req, auth: staff }) =>
      deleteImage(prisma, storage, params.id, staff.actor, rid(req)),
  );

  const ReferenceSchema = z.object({
    categories: z.array(
      z.object({ id: Id, name: z.string(), slug: z.string(), parentId: Id.nullable() }),
    ),
    leagues: z.array(z.object({ id: Id, name: z.string(), slug: z.string() })),
    teams: z.array(
      z.object({ id: Id, name: z.string(), slug: z.string(), leagueId: Id.nullable() }),
    ),
    brands: z.array(z.object({ id: Id, name: z.string(), slug: z.string() })),
    sizeCharts: z.array(
      z.object({
        id: Id,
        name: z.string(),
        unit: z.string(),
        rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
      }),
    ),
  });

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/reference',
      access: manage,
      summary: 'Categories, leagues, teams, brands and size charts for the product form.',
      tags,
      response: ReferenceSchema,
    },
    async (_input, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return listReference(prisma);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/reference/:kind',
      access: manage,
      summary: 'Adds a category, league, team or brand.',
      tags,
      params: z.object({ kind: z.enum(['category', 'league', 'team', 'brand']) }),
      body: z
        .object({
          name: z.string().trim().min(2).max(80),
          parentId: Id.optional(),
          leagueId: Id.optional(),
        })
        .strict(),
      response: ReferenceSchema,
      successStatus: 201,
    },
    async ({ params, body }, { auth: staff }) => {
      await createReference(prisma, params.kind, body, staff.actor);
      return listReference(prisma);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/size-charts',
      access: manage,
      summary: 'Adds a size chart. Each row is one size with its measurements.',
      tags,
      body: z
        .object({
          name: z.string().trim().min(2).max(80),
          unit: z.enum(['cm', 'in']),
          rows: SizeChartRows,
        })
        .strict(),
      response: ReferenceSchema,
      successStatus: 201,
    },
    async ({ body }, { auth: staff }) => {
      await createSizeChart(prisma, body, staff.actor);
      return listReference(prisma);
    },
  );

  return router;
}

const StockRow = z.object({
  variantId: Id,
  productId: Id,
  productName: z.string(),
  productStatus: Status,
  sku: z.string(),
  size: z.string(),
  colour: z.string(),
  stockQty: z.number().int(),
  quarantineQty: z.number().int(),
  threshold: z.number().int(),
});

/** Stock changes and history (FR-14). Every change needs a reason and a note. */
export function adminInventoryRouter(registry: RouteRegistry, prisma: PrismaClient): Router {
  const router = Router();
  const mount = '/admin/inventory';
  const stock = access.staff('STOCK_MANAGE');
  const tags = ['admin-inventory'];

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/attention',
      access: stock,
      summary:
        'Sizes at or below their low-stock level, and returned units waiting for inspection.',
      tags,
      response: z.object({ lowStock: z.array(StockRow), awaitingInspection: z.array(StockRow) }),
    },
    async (_input, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return stockAttention(prisma);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/variants/:id/adjust',
      access: stock,
      summary:
        'Adds or removes stock with a reason and a note. Writes a movement and an audit entry.',
      tags,
      params: z.object({ id: Id }),
      body: z
        .object({
          qty: z.number().int().min(1).max(100_000),
          reason: z.enum([
            'INITIAL_STOCK',
            'RESTOCK',
            'ADJUSTMENT_UP',
            'ADJUSTMENT_DOWN',
            'DAMAGE',
            'LOSS',
          ]),
          note: z.string().trim().min(3).max(300),
        })
        .strict(),
      response: z.object({ stockQty: z.number().int() }),
    },
    async ({ params, body }, { req, auth: staff }) => {
      const level = await prisma.$transaction((tx) =>
        adjustStock(tx, {
          variantId: params.id,
          ...body,
          actor: staff.actor,
          ...(requestId(req) ? { requestId: requestId(req) } : {}),
        }),
      );
      return { stockQty: level };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/variants/:id/inspect-returns',
      access: stock,
      summary:
        'After inspecting returned units: put them back on sale, or write them off with a note.',
      tags,
      params: z.object({ id: Id }),
      body: z
        .object({
          qty: z.number().int().min(1).max(100_000),
          outcome: z.enum(['RESTOCK', 'WRITE_OFF']),
          note: z.string().trim().max(300).default(''),
        })
        .strict(),
      response: z.object({ status: z.literal('ok') }),
    },
    async ({ params, body }, { req, auth: staff }) => {
      await prisma.$transaction((tx) =>
        resolveQuarantine(tx, {
          variantId: params.id,
          ...body,
          actor: staff.actor,
          ...(requestId(req) ? { requestId: requestId(req) } : {}),
        }),
      );
      return { status: 'ok' as const };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/variants/:id/movements',
      access: stock,
      summary: 'Stock history of one size, newest first.',
      tags,
      params: z.object({ id: Id }),
      query: z.object({ page: z.coerce.number().int().min(1).max(1000).default(1) }),
      response: z.object({
        items: z.array(
          z.object({
            id: Id,
            at: z.iso.datetime(),
            bucket: z.enum(['SELLABLE', 'QUARANTINE']),
            qtyChange: z.number().int(),
            qtyAfter: z.number().int(),
            reason: z.string(),
            note: z.string().nullable(),
            actor: z.string(),
            orderNumber: z.string().nullable(),
          }),
        ),
        total: z.number().int(),
        page: z.number().int(),
        pageSize: z.number().int(),
      }),
    },
    async ({ params, query }, { res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return listMovements(prisma, params.id, query.page);
    },
  );

  return router;
}
