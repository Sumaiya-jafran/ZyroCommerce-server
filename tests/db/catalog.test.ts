import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { calculateDeliveryFee } from '../../src/domain/pricing.js';
import { getDeliverySettings, getPricingSettings } from '../../src/modules/settings/service.js';
import { DEFAULT_DELIVERY_FEES, seedDeliveryDefaults } from '../../src/modules/seed/defaults.js';
import { seedDemoCatalog } from '../../src/modules/seed/demo-catalog.js';
import { DHAKA_DISTRICT_ID, seedLocations } from '../../src/modules/seed/locations.js';
import { buildAuthApp } from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';

interface Card {
  slug: string;
  name: string;
  price: number;
  originalPrice: number;
  onSale: boolean;
  inStock: boolean;
}
interface Page {
  items: Card[];
  total: number;
}

// These tests only read, so one seeded database serves the whole file.
beforeAll(async () => {
  await resetDatabase();
  await seedLocations(prisma);
  await seedDeliveryDefaults(prisma);
  await seedDemoCatalog(prisma);
});

const app = () => buildAuthApp().app;
const list = async (query: string) =>
  (await request(app()).get(`/catalog/products?${query}`).expect(200)).body as Page;

describe('seeded reference data', () => {
  it('has every division, district, upazila and city corporation', async () => {
    expect(await prisma.division.count()).toBe(8);
    expect(await prisma.district.count()).toBe(64);
    expect(await prisma.upazila.count({ where: { isCityCorporation: false } })).toBe(495);
    expect(await prisma.upazila.count({ where: { isCityCorporation: true } })).toBe(12);
    const dhaka = await prisma.district.findUniqueOrThrow({ where: { id: DHAKA_DISTRICT_ID } });
    expect(dhaka.name).toBe('Dhaka');
    const dhakaCities = await prisma.upazila.findMany({
      where: { districtId: DHAKA_DISTRICT_ID, isCityCorporation: true },
    });
    expect(dhakaCities.map((c) => c.name).sort()).toEqual([
      'Dhaka North City Corporation',
      'Dhaka South City Corporation',
    ]);
  });

  it('seeding again changes nothing and keeps delivery fees the owner set', async () => {
    await prisma.deliveryRule.updateMany({ where: { districtId: null }, data: { fee: 15_000 } });
    await seedLocations(prisma);
    expect(await seedDeliveryDefaults(prisma)).toBe(false);
    expect(await seedDemoCatalog(prisma)).toBe(0);
    expect(await prisma.upazila.count()).toBe(507);
    const rule = await prisma.deliveryRule.findFirstOrThrow({ where: { districtId: null } });
    expect(rule.fee).toBe(15_000);
    await prisma.deliveryRule.updateMany({
      where: { districtId: null },
      data: { fee: DEFAULT_DELIVERY_FEES.elsewhere },
    });
  });

  it('charges the Dhaka fee inside Dhaka and the default elsewhere', async () => {
    const { rules } = await getDeliverySettings(prisma);
    const settings = await getPricingSettings(prisma);
    expect(
      calculateDeliveryFee(150_000, DHAKA_DISTRICT_ID, rules, settings.freeDeliveryThreshold),
    ).toBe(8_000);
    expect(calculateDeliveryFee(150_000, 8, rules, settings.freeDeliveryThreshold)).toBe(13_000);
  });

  it('serves the location tree', async () => {
    const res = await request(app()).get('/locations').expect(200);
    const body = res.body as {
      divisions: unknown[];
      districts: unknown[];
      upazilas: { isCityCorporation: boolean }[];
    };
    expect(body.divisions).toHaveLength(8);
    expect(body.districts).toHaveLength(64);
    expect(body.upazilas).toHaveLength(507);
    expect(res.headers['cache-control']).toContain('max-age=86400');
  });
});

describe('product listing', () => {
  it('gives cards their sizes with stock status and quick-add ids, never quantities', async () => {
    const page = await list('q=riverside+rovers+home&sort=relevance');
    const card = page.items[0] as unknown as {
      sizes: { size: string; variantId: string | null; stock: string }[];
      hoverImage: unknown;
    };
    expect(card.sizes.length).toBeGreaterThan(1);
    const m = card.sizes.find((s) => s.size === 'M');
    const variant = await prisma.productVariant.findFirstOrThrow({ where: { sku: 'DEMO-001-M' } });
    expect(m).toMatchObject({ variantId: variant.id });
    expect(['IN_STOCK', 'LOW_STOCK', 'OUT_OF_STOCK']).toContain(m?.stock);
    expect(JSON.stringify(card)).not.toContain('stockQty');
    expect(card).toHaveProperty('hoverImage');
  });

  it('counts published jerseys per league and team for the homepage', async () => {
    const body = (await request(app()).get('/catalog/filters').expect(200)).body as {
      leagues: { slug: string; productCount: number }[];
      teams: { slug: string; productCount: number; leagueName: string | null }[];
    };
    expect(body.leagues.find((l) => l.slug === 'continental-cup')?.productCount).toBe(3);
    expect(body.teams.every((t) => t.productCount > 0)).toBe(true);
  });

  it('lists published products, in-stock first, popular by default', async () => {
    const page = await list('pageSize=48');
    expect(page.total).toBe(12);
    const firstOut = page.items.findIndex((p) => !p.inStock);
    expect(firstOut).toBe(11);
    expect(page.items[0]?.name).toBe('Green Delta National Team Home Jersey');
  });

  it('hides drafts and archived products', async () => {
    const product = await prisma.product.findFirstOrThrow({
      where: { slug: 'coastal-tigers-home-jersey-2026' },
    });
    await prisma.product.update({ where: { id: product.id }, data: { status: 'DRAFT' } });
    try {
      expect((await list('pageSize=48')).items.map((p) => p.slug)).not.toContain(product.slug);
      await request(app()).get(`/catalog/products/${product.slug}`).expect(404);
    } finally {
      await prisma.product.update({ where: { id: product.id }, data: { status: 'PUBLISHED' } });
    }
  });

  it('sorts by the price the shopper pays, including sale prices', async () => {
    const asc = await list('sort=price_asc&pageSize=48&inStock=true');
    const prices = asc.items.map((p) => p.price);
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
    const sale = asc.items.find((p) => p.slug === 'riverside-rovers-away-jersey-2026');
    expect(sale).toMatchObject({ price: 120_000, originalPrice: 150_000, onSale: true });

    const desc = await list('sort=price_desc&pageSize=48&inStock=true');
    expect(desc.items.map((p) => p.price)).toEqual([...prices].sort((a, b) => b - a));
  });

  it('uses a variant price override when it is the cheapest', async () => {
    const variant = await prisma.productVariant.findFirstOrThrow({ where: { sku: 'DEMO-001-M' } });
    await prisma.productVariant.update({ where: { id: variant.id }, data: { price: 99_000 } });
    try {
      const page = await list('q=riverside+rovers+home&sort=relevance');
      expect(page.items[0]).toMatchObject({
        slug: 'riverside-rovers-home-jersey-2026',
        price: 99_000,
      });
    } finally {
      await prisma.productVariant.update({ where: { id: variant.id }, data: { price: null } });
    }
  });

  it('filters by category, league, team, size, price and stock', async () => {
    expect((await list('category=retro')).total).toBe(2);
    expect((await list('league=continental-cup')).total).toBe(3);
    expect((await list('team=padma-falcons')).total).toBe(3);
    expect(
      (await list('minPrice=150000&maxPrice=160000')).items.every(
        (p) => p.price >= 150_000 && p.price <= 160_000,
      ),
    ).toBe(true);
    const xxl = await list('sizes=XXL&inStock=true');
    expect(xxl.items.map((p) => p.slug).sort()).toEqual(
      [
        'coastal-tigers-home-jersey-2026',
        'green-delta-national-team-home-jersey',
        'riverside-rovers-home-jersey-2026',
      ].sort(),
    );
    expect((await list('inStock=true')).total).toBe(11);
  });

  it('filters by colour without regard to case', async () => {
    expect((await list('colour=Red')).total).toBe(3);
    expect((await list('colour=red')).total).toBe(3);
    expect((await list('colour=Purple')).total).toBe(0);
  });

  it('searches names, teams and leagues, and tolerates small typos', async () => {
    expect((await list('q=falcons')).items.map((p) => p.slug)).toContain(
      'padma-falcons-home-jersey-2026',
    );
    expect((await list('q=continental')).total).toBe(3);
    expect((await list('q=riversyde&sort=relevance')).items[0]?.slug).toMatch(/^riverside-rovers/);
    expect((await list('q=%25%25%25')).total).toBe(0);
  });

  it('pages results and reports the total past the last page', async () => {
    const first = await list('pageSize=5&page=1');
    const third = await list('pageSize=5&page=3');
    expect(first.items).toHaveLength(5);
    expect(third.items).toHaveLength(2);
    const beyond = await list('pageSize=5&page=9');
    expect(beyond).toMatchObject({ items: [], total: 12 });
  });

  it('rejects unknown parameters and bad values', async () => {
    await request(app()).get('/catalog/products?material=mesh').expect(400);
    await request(app()).get('/catalog/products?sort=cheapest').expect(400);
    await request(app()).get('/catalog/products?pageSize=500').expect(400);
  });
});

describe('product page', () => {
  it('returns sizes in order with prices and stock status, never stock counts', async () => {
    const res = await request(app())
      .get('/catalog/products/riverside-rovers-home-jersey-2026')
      .expect(200);
    const body = res.body as {
      variants: Record<string, unknown>[];
      sizeChart: { rows: unknown[] } | null;
    };
    expect(body.variants.map((v) => v.size)).toEqual(['S', 'M', 'L', 'XL', 'XXL']);
    expect(body.variants.map((v) => v.stockStatus)).toEqual([
      'IN_STOCK',
      'IN_STOCK',
      'IN_STOCK',
      'LOW_STOCK',
      'LOW_STOCK',
    ]);
    expect(body.variants[0]).not.toHaveProperty('stockQty');
    expect(body.sizeChart?.rows).toHaveLength(5);
  });

  it('marks a sold-out product', async () => {
    const res = await request(app())
      .get('/catalog/products/padma-falcons-third-jersey-2026')
      .expect(200);
    expect(res.body).toMatchObject({ inStock: false });
  });

  it('suggests related products: same team first, in stock only, never itself', async () => {
    const res = await request(app())
      .get('/catalog/products/riverside-rovers-home-jersey-2026/related')
      .expect(200);
    const items = (
      res.body as { items: { slug: string; inStock: boolean; team: { name: string } | null }[] }
    ).items;
    expect(items.length).toBeGreaterThan(0);
    expect(items.length).toBeLessThanOrEqual(4);
    expect(items.map((i) => i.slug)).not.toContain('riverside-rovers-home-jersey-2026');
    expect(items.every((i) => i.inStock)).toBe(true);
    expect(items[0]?.team?.name).toBe('Riverside Rovers');

    // A sold-out product is never suggested.
    const padma = await request(app())
      .get('/catalog/products/padma-falcons-home-jersey-2026/related')
      .expect(200);
    expect((padma.body as { items: { slug: string }[] }).items.map((i) => i.slug)).not.toContain(
      'padma-falcons-third-jersey-2026',
    );
    await request(app()).get('/catalog/products/no-such-jersey/related').expect(404);
  });

  it('lists filters and sitemap entries', async () => {
    const filters = (await request(app()).get('/catalog/filters').expect(200)).body as {
      sizes: string[];
      leagues: unknown[];
      colours: { name: string; productCount: number }[];
    };
    expect(filters.sizes).toEqual(['S', 'M', 'L', 'XL', 'XXL']);
    expect(filters.colours).toContainEqual({ name: 'Red', productCount: 3 });
    expect(filters.colours.map((c) => c.name)).toEqual([
      'Black',
      'Blue',
      'Green',
      'Orange',
      'Red',
      'White',
      'Yellow',
    ]);
    expect(filters.leagues).toHaveLength(2);
    const sitemap = (await request(app()).get('/catalog/sitemap').expect(200)).body as {
      products: unknown[];
    };
    expect(sitemap.products).toHaveLength(12);
  });
});
