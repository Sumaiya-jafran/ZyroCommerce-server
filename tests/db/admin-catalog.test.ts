import { readdir, rm } from 'node:fs/promises';

import sharp from 'sharp';
import { beforeEach, describe, expect, it } from 'vitest';

import type { Permission } from '../../src/domain/permissions.js';
import {
  browser,
  buildAuthApp,
  createStaff,
  signInStaff,
  TEST_UPLOAD_DIR,
  type Browser,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';

interface AdminProduct {
  id: string;
  slug: string;
  status: string;
  originalPrice: number;
  salePrice: number | null;
  images: { id: string; url: string; isPrimary: boolean; width: number; height: number }[];
  variants: {
    id: string;
    sku: string;
    stockQty: number;
    price: number | null;
    isActive: boolean;
  }[];
}

const WEB = 'http://localhost:3000';

beforeEach(async () => {
  await resetDatabase();
  await rm(TEST_UPLOAD_DIR, { recursive: true, force: true });
});

async function staffWith(permissions: Permission[]) {
  const t = buildAuthApp();
  const user = await createStaff({ permissions });
  const b = await signInStaff(t.app, user.email ?? '');
  return { t, b, user };
}

async function category(b: Browser) {
  const existing = await prisma.category.findFirst();
  if (existing) return existing.id;
  const res = await b
    .post('/admin/catalog/reference/category', { name: 'Club Jerseys' })
    .expect(201);
  return (res.body as { categories: { id: string }[] }).categories[0]?.id ?? '';
}

async function newProduct(b: Browser, overrides: Record<string, unknown> = {}) {
  const res = await b
    .post('/admin/catalog/products', {
      name: 'Dhaka Lions Home 2026',
      description: 'Breathable home jersey.',
      categoryId: await category(b),
      originalPrice: 180_000,
      ...overrides,
    })
    .expect(201);
  return res.body as AdminProduct;
}

const png = (width = 2400, height = 1200) =>
  sharp({ create: { width, height, channels: 3, background: { r: 20, g: 120, b: 60 } } })
    .png()
    .toBuffer();

function upload(b: Browser, productId: string, file: Buffer, name = 'photo.png') {
  return b.agent
    .post(`/admin/catalog/products/${productId}/images`)
    .set('x-csrf-token', b.csrfToken)
    .set('origin', WEB)
    .field('altText', 'Front of the jersey')
    .attach('file', file, name);
}

describe('admin products', () => {
  it('creates a draft with a slug, edits it and audits price changes', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE']);
    const product = await newProduct(b);
    expect(product).toMatchObject({ slug: 'dhaka-lions-home-2026', status: 'DRAFT' });

    const second = await newProduct(b);
    expect(second.slug).toBe('dhaka-lions-home-2026-2');

    const edited = await b.agent
      .patch(`/admin/catalog/products/${product.id}`)
      .set('x-csrf-token', b.csrfToken)
      .set('origin', WEB)
      .send({ salePrice: 150_000, description: 'Updated' })
      .expect(200);
    expect((edited.body as AdminProduct).salePrice).toBe(150_000);
    const audit = await prisma.auditLog.findMany({
      where: { entityId: product.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((a) => a.action)).toEqual([
      'product.create',
      'product.price.update',
      'product.update',
    ]);
    expect(audit[1]?.before).toEqual({ originalPrice: 180_000, salePrice: null });
  });

  it('refuses a sale price above the original and a taken slug', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE']);
    const product = await newProduct(b);
    await b
      .post('/admin/catalog/products', {
        name: 'Other',
        description: 'x',
        categoryId: (await prisma.category.findFirstOrThrow()).id,
        originalPrice: 100_000,
        salePrice: 120_000,
      })
      .expect(422);
    const clash = await b
      .post('/admin/catalog/products', {
        name: 'Other',
        slug: product.slug,
        description: 'x',
        categoryId: (await prisma.category.findFirstOrThrow()).id,
        originalPrice: 100_000,
      })
      .expect(409);
    expect(clash.body).toMatchObject({ error: { code: 'SLUG_TAKEN' } });
  });

  it('publishes only with a photo and an active size, and archives instead of deleting', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE']);
    const product = await newProduct(b);
    const refused = await b
      .post(`/admin/catalog/products/${product.id}/status`, { status: 'PUBLISHED' })
      .expect(422);
    expect(refused.body).toMatchObject({
      error: { code: 'NOT_READY_TO_PUBLISH', details: { missing: ['a photo', 'an active size'] } },
    });

    await b
      .post(`/admin/catalog/products/${product.id}/variants`, {
        size: 'M',
        colour: 'Green',
        sku: 'dl-h26-m',
      })
      .expect(201);
    await upload(b, product.id, await png()).expect(201);
    const published = await b
      .post(`/admin/catalog/products/${product.id}/status`, { status: 'PUBLISHED' })
      .expect(200);
    expect((published.body as AdminProduct & { publishedAt: string }).publishedAt).toBeTruthy();

    // Now visible on the storefront, and hidden again once archived.
    await b.agent.get(`/catalog/products/${product.slug}`).expect(200);
    await b
      .post(`/admin/catalog/products/${product.id}/status`, { status: 'ARCHIVED' })
      .expect(200);
    await b.agent.get(`/catalog/products/${product.slug}`).expect(404);
    expect(await prisma.product.count()).toBe(1);
  });

  it('adds sizes with unique upper-case SKUs; opening stock needs the stock permission', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE']);
    const product = await newProduct(b);
    const res = await b
      .post(`/admin/catalog/products/${product.id}/variants`, {
        size: 'L',
        colour: 'Green',
        sku: 'dl-h26-l',
      })
      .expect(201);
    expect((res.body as AdminProduct).variants[0]?.sku).toBe('DL-H26-L');
    const dupe = await b
      .post(`/admin/catalog/products/${product.id}/variants`, {
        size: 'XL',
        colour: 'Green',
        sku: 'DL-H26-L',
      })
      .expect(409);
    expect(dupe.body).toMatchObject({ error: { code: 'SKU_TAKEN' } });
    await b
      .post(`/admin/catalog/products/${product.id}/variants`, {
        size: 'S',
        colour: 'Green',
        sku: 'DL-H26-S',
        initialStock: 5,
      })
      .expect(403);

    const { b: both } = await staffWith(['PRODUCTS_MANAGE', 'STOCK_MANAGE']);
    const withStock = await both
      .post(`/admin/catalog/products/${product.id}/variants`, {
        size: 'S',
        colour: 'Green',
        sku: 'DL-H26-S',
        initialStock: 5,
      })
      .expect(201);
    const s = (withStock.body as AdminProduct).variants.find((v) => v.sku === 'DL-H26-S');
    expect(s?.stockQty).toBe(5);
    expect(
      await prisma.inventoryMovement.count({
        where: { variantId: s?.id, reason: 'INITIAL_STOCK' },
      }),
    ).toBe(1);
  });

  it('turns sizes off and audits variant price changes', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE']);
    const product = await newProduct(b);
    const created = await b
      .post(`/admin/catalog/products/${product.id}/variants`, {
        size: 'M',
        colour: 'Green',
        sku: 'DL-M',
      })
      .expect(201);
    const variantId = (created.body as AdminProduct).variants[0]?.id ?? '';
    const res = await b.agent
      .patch(`/admin/catalog/variants/${variantId}`)
      .set('x-csrf-token', b.csrfToken)
      .set('origin', WEB)
      .send({ price: 200_000, isActive: false })
      .expect(200);
    expect((res.body as AdminProduct).variants[0]).toMatchObject({
      price: 200_000,
      isActive: false,
    });
    expect(
      await prisma.auditLog.count({
        where: { action: 'variant.price.update', entityId: variantId },
      }),
    ).toBe(1);
  });

  it('duplicates as a draft with copied sizes but no stock', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE', 'STOCK_MANAGE']);
    const product = await newProduct(b);
    await b
      .post(`/admin/catalog/products/${product.id}/variants`, {
        size: 'M',
        colour: 'Green',
        sku: 'DL-M',
        initialStock: 7,
      })
      .expect(201);
    await upload(b, product.id, await png()).expect(201);
    const copy = (await b.post(`/admin/catalog/products/${product.id}/duplicate`).expect(201))
      .body as AdminProduct;
    expect(copy).toMatchObject({ status: 'DRAFT', slug: 'dhaka-lions-home-2026-copy' });
    expect(copy.variants).toMatchObject([{ sku: 'DL-M-COPY', stockQty: 0 }]);
    expect(copy.images).toHaveLength(1);
  });

  it('lists and searches products, including by SKU', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE']);
    const product = await newProduct(b);
    await b
      .post(`/admin/catalog/products/${product.id}/variants`, {
        size: 'M',
        colour: 'Green',
        sku: 'FIND-ME-1',
      })
      .expect(201);
    await newProduct(b, { name: 'Something else' });
    const all = await b.get('/admin/catalog/products').expect(200);
    expect((all.body as { total: number }).total).toBe(2);
    const bySku = await b.get('/admin/catalog/products?q=find-me').expect(200);
    expect(bySku.body).toMatchObject({ total: 1, items: [{ id: product.id, variantCount: 1 }] });
  });

  it('exports CSV with one row per size, taka prices and formula-safe cells', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE']);
    const product = await newProduct(b, { name: '=HYPERLINK("x")' });
    await b
      .post(`/admin/catalog/products/${product.id}/variants`, {
        size: 'M',
        colour: 'Green',
        sku: 'CSV-M',
      })
      .expect(201);
    const res = await b.get('/admin/catalog/products/export.csv').expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toMatch(
      /attachment; filename="zyrocommerce-products-/,
    );
    const lines = res.text
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(lines[0]).toMatch(/^product_name,slug,status/);
    expect(lines[1]).toContain(`"'=HYPERLINK(""x"")"`);
    expect(lines[1]).toContain('1800.00');
    expect(lines[1]).toContain('CSV-M');
  });

  it('needs the products permission for every admin catalogue route', async () => {
    const { b } = await staffWith(['ORDERS_VIEW']);
    await b.get('/admin/catalog/products').expect(403);
    await b.get('/admin/catalog/products/export.csv').expect(403);
    await b.post('/admin/catalog/reference/brand', { name: 'Nope' }).expect(403);
    const guest = await browser(buildAuthApp().app);
    await guest.get('/admin/catalog/products').expect(401);
  });
});

describe('product photos', () => {
  it('re-encodes uploads as WebP no larger than 1600 px and serves them', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE']);
    const product = await newProduct(b);
    const res = await upload(b, product.id, await png(2400, 1200)).expect(201);
    const image = (res.body as AdminProduct).images[0];
    expect(image).toMatchObject({ isPrimary: true, width: 1600, height: 800 });
    expect(image?.url).toMatch(
      /^http:\/\/localhost:4000\/media\/products\/[0-9a-f-]+\/[0-9a-f-]+\.webp$/,
    );

    const path = new URL(image?.url ?? '').pathname;
    const served = await b.agent.get(path).buffer(true).expect(200);
    expect(served.headers['content-type']).toBe('image/webp');
    expect(served.headers['cache-control']).toContain('immutable');
    const meta = await sharp(served.body as Buffer).metadata();
    expect(meta.format).toBe('webp');
  });

  it('rejects files that are not real images, whatever their name', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE']);
    const product = await newProduct(b);
    const res = await upload(
      b,
      product.id,
      Buffer.from('<svg onload="alert(1)"></svg>'),
      'evil.png',
    ).expect(422);
    expect(res.body).toMatchObject({ error: { code: 'INVALID_IMAGE' } });
    const gif = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#000' } })
      .gif()
      .toBuffer();
    await upload(b, product.id, gif, 'a.gif').expect(422);
  });

  it('enforces the upload size setting', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE']);
    const product = await newProduct(b);
    await prisma.setting.create({ data: { key: 'uploads.maxImageBytes', value: { v: 100_000 } } });
    const big = await sharp({
      create: {
        width: 1500,
        height: 1500,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
        noise: { type: 'gaussian', mean: 128, sigma: 60 },
      },
    })
      .png()
      .toBuffer();
    expect(big.length).toBeGreaterThan(100_000);
    const res = await upload(b, product.id, big).expect(413);
    expect(res.body).toMatchObject({ error: { code: 'FILE_TOO_LARGE' } });
  });

  it('refuses uploads without a session before reading the file', async () => {
    const t = buildAuthApp();
    const guest = await browser(t.app);
    await guest.agent
      .post('/admin/catalog/products/0191a0a0-0000-7000-8000-000000000000/images')
      .set('x-csrf-token', guest.csrfToken)
      .set('origin', WEB)
      .attach('file', await png(), 'p.png')
      .expect(401);
  });

  it('orders photos, moves the primary and deletes files nothing uses', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE']);
    const product = await newProduct(b);
    await upload(b, product.id, await png(800, 800)).expect(201);
    const second = (await upload(b, product.id, await png(900, 900)).expect(201))
      .body as AdminProduct;
    const [first, next] = second.images;
    expect(first?.isPrimary).toBe(true);

    const arranged = await b
      .put(`/admin/catalog/products/${product.id}/images/arrangement`, {
        imageIds: [next?.id, first?.id],
        primaryId: next?.id,
      })
      .expect(200);
    expect((arranged.body as AdminProduct).images.map((i) => i.id)).toEqual([next?.id, first?.id]);

    const afterDelete = await b.del(`/admin/catalog/images/${next?.id ?? ''}`).expect(200);
    expect((afterDelete.body as AdminProduct).images).toMatchObject([
      { id: first?.id, isPrimary: true },
    ]);
    const files = await readdir(`${TEST_UPLOAD_DIR}/products/${product.id}`);
    expect(files).toHaveLength(1);

    await b
      .put(`/admin/catalog/products/${product.id}/images/arrangement`, {
        imageIds: [first?.id, first?.id],
        primaryId: first?.id,
      })
      .expect(422);
  });
});

describe('inventory', () => {
  async function variantWithStock(b: Browser, stock: number) {
    const product = await newProduct(b);
    const res = await b
      .post(`/admin/catalog/products/${product.id}/variants`, {
        size: 'M',
        colour: 'Green',
        sku: `INV-${String(Date.now())}`,
        initialStock: stock,
      })
      .expect(201);
    return (res.body as AdminProduct).variants[0]?.id ?? '';
  }

  it('adjusts stock with a reason and note, never below zero, and keeps history', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE', 'STOCK_MANAGE']);
    const variantId = await variantWithStock(b, 5);
    const up = await b
      .post(`/admin/inventory/variants/${variantId}/adjust`, {
        qty: 10,
        reason: 'RESTOCK',
        note: 'Delivery from supplier',
      })
      .expect(200);
    expect(up.body).toEqual({ stockQty: 15 });
    const down = await b
      .post(`/admin/inventory/variants/${variantId}/adjust`, {
        qty: 2,
        reason: 'DAMAGE',
        note: 'Torn seams',
      })
      .expect(200);
    expect(down.body).toEqual({ stockQty: 13 });
    const tooMuch = await b
      .post(`/admin/inventory/variants/${variantId}/adjust`, {
        qty: 99,
        reason: 'LOSS',
        note: 'Count',
      })
      .expect(422);
    expect(tooMuch.body).toMatchObject({ error: { code: 'INSUFFICIENT_STOCK' } });
    await b
      .post(`/admin/inventory/variants/${variantId}/adjust`, {
        qty: 1,
        reason: 'RESTOCK',
        note: '',
      })
      .expect(400);

    const history = await b.get(`/admin/inventory/variants/${variantId}/movements`).expect(200);
    expect(
      (
        history.body as {
          items: { reason: string; qtyChange: number; qtyAfter: number; note: string }[];
        }
      ).items.map((m) => [m.reason, m.qtyChange, m.qtyAfter]),
    ).toEqual([
      ['DAMAGE', -2, 13],
      ['RESTOCK', 10, 15],
      ['INITIAL_STOCK', 5, 5],
    ]);
    expect(
      await prisma.auditLog.count({
        where: { action: 'variant.stock.adjust', entityId: variantId },
      }),
    ).toBe(3);
  });

  it('lists low stock using each size’s threshold, and returned units', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE', 'STOCK_MANAGE']);
    const low = await variantWithStock(b, 2);
    const fine = await variantWithStock(b, 20);
    await prisma.productVariant.update({
      where: { id: fine },
      data: { lowStockThreshold: 25, quarantineQty: 1 },
    });
    const res = await b.get('/admin/inventory/attention').expect(200);
    const body = res.body as {
      lowStock: { variantId: string }[];
      awaitingInspection: { variantId: string }[];
    };
    expect(body.lowStock.map((r) => r.variantId).sort()).toEqual([low, fine].sort());
    expect(body.awaitingInspection.map((r) => r.variantId)).toEqual([fine]);

    await b
      .post(`/admin/inventory/variants/${fine}/inspect-returns`, { qty: 1, outcome: 'RESTOCK' })
      .expect(200);
    expect((await prisma.productVariant.findUniqueOrThrow({ where: { id: fine } })).stockQty).toBe(
      21,
    );
  });

  it('needs the stock permission', async () => {
    const { b } = await staffWith(['PRODUCTS_MANAGE']);
    await b.get('/admin/inventory/attention').expect(403);
  });
});
