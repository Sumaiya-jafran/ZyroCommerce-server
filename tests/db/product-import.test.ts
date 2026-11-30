import { beforeEach, describe, expect, it } from 'vitest';

import type { Permission } from '../../src/domain/permissions.js';
import { buildAuthApp, createStaff, signInStaff, type Browser } from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';

interface Report {
  applied: boolean;
  rows: {
    row: number;
    product: string | null;
    variant: string | null;
    changes: string[];
    errors: string[];
  }[];
  summary: Record<string, number>;
}

const WEB = 'http://localhost:3000';
const HEADER =
  'product_name,slug,status,category,league,team,brand,original_price_bdt,sale_price_bdt,sku,size,colour,variant_price_bdt,stock,returned_awaiting_check,variant_active';

beforeEach(async () => {
  await resetDatabase();
  await prisma.category.create({ data: { name: 'Club Jerseys', slug: 'club-jerseys' } });
  await prisma.league.create({ data: { name: 'Delta Super League', slug: 'delta-super-league' } });
});

async function staffWith(permissions: Permission[]) {
  const t = buildAuthApp();
  const user = await createStaff({ permissions });
  return signInStaff(t.app, user.email ?? '');
}

function upload(b: Browser, csv: string, apply: boolean) {
  return b.agent
    .post('/admin/catalog/products/import')
    .set('x-csrf-token', b.csrfToken)
    .set('origin', WEB)
    .field('apply', String(apply))
    .attach('file', Buffer.from(csv, 'utf8'), 'products.csv');
}

const csv = (...rows: string[]) => `\uFEFF${[HEADER, ...rows].join('\r\n')}\r\n`;

describe('product CSV import', () => {
  it('needs Manage products', async () => {
    const b = await staffWith(['ORDERS_VIEW']);
    await upload(b, csv(), false).expect(403);
  });

  it('previews without writing, then creates draft products with sizes and opening stock', async () => {
    const b = await staffWith(['PRODUCTS_MANAGE', 'STOCK_MANAGE']);
    const file = csv(
      'Dhaka Lions Home 2026,,PUBLISHED,club jerseys,Delta Super League,,,1800,1500,DL-H-M,M,Green,,12,0,true',
      'Dhaka Lions Home 2026,,PUBLISHED,Club Jerseys,Delta Super League,,,1800,1500,DL-H-L,L,Green,1600,5,0,true',
    );
    const preview = (await upload(b, file, false).expect(200)).body as Report;
    expect(preview.applied).toBe(false);
    expect(preview.summary).toMatchObject({
      productsCreated: 1,
      sizesCreated: 2,
      rowsWithErrors: 0,
    });
    expect(await prisma.product.count()).toBe(0);

    const done = (await upload(b, file, true).expect(200)).body as Report;
    expect(done.applied).toBe(true);
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'dhaka-lions-home-2026' },
      include: { variants: { orderBy: { sku: 'asc' } } },
    });
    // Never published by an import, whatever the status column says.
    expect(product).toMatchObject({ status: 'DRAFT', originalPrice: 180_000, salePrice: 150_000 });
    expect(product.variants.map((v) => [v.sku, v.stockQty, v.price])).toEqual([
      ['DL-H-L', 5, 160_000],
      ['DL-H-M', 12, null],
    ]);
    expect(await prisma.inventoryMovement.count({ where: { reason: 'INITIAL_STOCK' } })).toBe(2);
    const actions = (
      await prisma.auditLog.findMany({ where: { action: { not: 'staff.session.login' } } })
    )
      .map((a) => a.action)
      .sort();
    expect(actions).toEqual([
      'product.create',
      'product.import',
      'variant.create',
      'variant.create',
      'variant.stock.adjust',
      'variant.stock.adjust',
    ]);
  });

  it('updates prices with audit entries and never touches stock of existing sizes', async () => {
    const b = await staffWith(['PRODUCTS_MANAGE', 'STOCK_MANAGE']);
    await upload(
      b,
      csv('Dhaka Lions Home 2026,,,Club Jerseys,,,,1800,,DL-H-M,M,Green,,12,0,true'),
      true,
    ).expect(200);
    const report = (
      await upload(
        b,
        csv('Dhaka Lions Home 2026,,,Club Jerseys,,,,1700,,DL-H-M,M,Green,,99,0,false'),
        true,
      ).expect(200)
    ).body as Report;
    expect(report.rows[0]).toMatchObject({ product: 'UPDATE', variant: 'UPDATE' });
    expect(report.rows[0]?.changes).toEqual(['price 1,800 → 1,700', 'size off']);
    const variant = await prisma.productVariant.findUniqueOrThrow({ where: { sku: 'DL-H-M' } });
    expect(variant).toMatchObject({ stockQty: 12, isActive: false });
    expect(await prisma.auditLog.count({ where: { action: 'product.price.update' } })).toBe(1);
  });

  it('writes nothing when any row is wrong, and says which', async () => {
    const b = await staffWith(['PRODUCTS_MANAGE']);
    const report = (
      await upload(
        b,
        csv(
          'Good Jersey,,,Club Jerseys,,,,1800,,GOOD-M,M,Blue,,,,',
          'Bad Jersey,,,Rugby Shirts,,,,abc,,BAD-M,M,Blue,,,,',
          'Third,,,Club Jerseys,,,,1800,2000,GOOD-M,M,Blue,,,,',
        ),
        true,
      ).expect(200)
    ).body as Report;
    expect(report.applied).toBe(false);
    expect(report.rows[1]?.errors).toEqual(
      expect.arrayContaining([
        'Original price: an amount in taka, e.g. 1500',
        'Category "Rugby Shirts" does not exist; add it first',
      ]),
    );
    expect(report.rows[2]?.errors).toEqual(
      expect.arrayContaining([
        'The sale price cannot be higher than the original price',
        'SKU GOOD-M is also on row 2',
      ]),
    );
    expect(await prisma.product.count()).toBe(0);
  });

  it('needs Manage stock to set opening stock', async () => {
    const b = await staffWith(['PRODUCTS_MANAGE']);
    const report = (
      await upload(b, csv('Good Jersey,,,Club Jerseys,,,,1800,,GOOD-M,M,Blue,,5,,'), true).expect(
        200,
      )
    ).body as Report;
    expect(report.rows[0]?.errors).toEqual([
      'Setting opening stock needs the Manage stock permission',
    ]);
  });

  it('refuses files without the needed columns', async () => {
    const b = await staffWith(['PRODUCTS_MANAGE']);
    const res = await upload(b, 'name,price\nX,1\n', false).expect(422);
    expect((res.body as { error: { message: string } }).error.message).toMatch(
      /Missing columns: product_name, category/,
    );
  });

  it('reads back its own export', async () => {
    const b = await staffWith(['PRODUCTS_MANAGE', 'STOCK_MANAGE']);
    await upload(
      b,
      csv(
        'Dhaka Lions Home 2026,,,Club Jerseys,Delta Super League,,,1800,1500,DL-H-M,M,Green,,12,0,true',
      ),
      true,
    ).expect(200);
    const exported = await b.get('/admin/catalog/products/export.csv').expect(200);
    const report = (await upload(b, exported.text, false).expect(200)).body as Report;
    expect(report.summary).toMatchObject({ rowsWithErrors: 0, unchanged: 1 });
  });
});
