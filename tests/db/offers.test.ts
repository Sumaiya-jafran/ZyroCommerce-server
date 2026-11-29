import { rm } from 'node:fs/promises';

import sharp from 'sharp';
import { beforeEach, describe, expect, it } from 'vitest';

import type { Permission } from '../../src/domain/permissions.js';
import {
  browser,
  buildAuthApp,
  createStaff,
  signInStaff,
  TEST_UPLOAD_DIR,
  WEB_ORIGIN,
  type AuthTestApp,
  type Browser,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';
import { addToCart, checkoutBody, createJersey, LOCATIONS, seedShop } from '../helpers/shop.js';

interface AdminOffer {
  id: string;
  slug: string;
  status: string;
  state: string;
  type: string;
  banner: { url: string; width: number; height: number } | null;
  products: { id: string }[];
}

// The test clock starts at 2026-11-29 09:00 UTC.
const STARTS = '2026-11-28T00:00:00.000Z';
const ENDS = '2026-12-31T18:00:00.000Z';

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  await rm(TEST_UPLOAD_DIR, { recursive: true, force: true });
});

async function staffWith(t: AuthTestApp, permissions: Permission[]) {
  const user = await createStaff({ permissions });
  return signInStaff(t.app, user.email ?? '');
}

const fields = (productIds: string[], overrides: Record<string, unknown> = {}) => ({
  title: 'Year end sale',
  description: 'Half price on selected kits.',
  type: 'PERCENT_OFF',
  percentOff: 50,
  startsAt: STARTS,
  endsAt: ENDS,
  showInAnnouncementBar: true,
  showOnHomepage: true,
  announcementText: 'Year end: 50% off selected kits',
  productIds,
  ...overrides,
});

async function createOffer(b: Browser, body: object) {
  const res = await b.post('/admin/offers', body).expect(201);
  return res.body as AdminOffer;
}

const publish = (b: Browser, id: string) =>
  b.post(`/admin/offers/${id}/status`, { status: 'ACTIVE' });

describe('admin offers', () => {
  it('needs the Manage offers permission on every route', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    const products = await staffWith(t, ['PRODUCTS_MANAGE']);
    await products.post('/admin/offers', fields([jersey.productId])).expect(403);
    await products.get('/admin/offers').expect(403);
    const anonymous = await browser(t.app);
    await anonymous.get('/admin/offers').expect(401);
  });

  it('creates a draft that shoppers do not see, then publishes it with an audit trail', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    const b = await staffWith(t, ['OFFERS_MANAGE']);
    const offer = await createOffer(b, fields([jersey.productId]));
    expect(offer).toMatchObject({ slug: 'year-end-sale', status: 'DRAFT', state: 'DRAFT' });

    const shopper = await browser(t.app);
    expect((await shopper.get('/offers').expect(200)).body).toEqual({ items: [] });
    await shopper.get('/offers/year-end-sale').expect(404);

    const live = (await publish(b, offer.id).expect(200)).body as AdminOffer;
    expect(live).toMatchObject({ status: 'ACTIVE', state: 'LIVE' });

    const list = (await shopper.get('/offers').expect(200)).body as {
      items: { slug: string; endsAt: string; announcementText: string }[];
    };
    expect(list.items).toEqual([
      expect.objectContaining({
        slug: 'year-end-sale',
        endsAt: ENDS,
        announcementText: 'Year end: 50% off selected kits',
      }),
    ]);

    const audit = await prisma.auditLog.findMany({
      where: { entity: 'Offer', entityId: offer.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((a) => a.action)).toEqual(['offer.create', 'offer.status.change']);
  });

  it('checks each type has its numbers, and bundles have enough products', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    const b = await staffWith(t, ['OFFERS_MANAGE']);
    await b.post('/admin/offers', fields([jersey.productId], { percentOff: null })).expect(422);
    const res = await b
      .post(
        '/admin/offers',
        fields([jersey.productId], {
          type: 'BUNDLE',
          percentOff: null,
          bundleSize: 3,
          bundlePrice: 300_000,
        }),
      )
      .expect(422);
    expect((res.body as { error: { code: string } }).error.code).toBe('INVALID_OFFER_RULE');
    await b.post('/admin/offers', fields([jersey.productId], { endsAt: STARTS })).expect(422);
  });

  it('refuses to publish two overlapping offers on the same product', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    const b = await staffWith(t, ['OFFERS_MANAGE']);
    const first = await createOffer(b, fields([jersey.productId]));
    await publish(b, first.id).expect(200);

    const second = await createOffer(
      b,
      fields([jersey.productId], {
        title: 'Buy one get one',
        type: 'BOGO',
        percentOff: null,
        buyQty: 1,
        getQty: 1,
        getPercentOff: 100,
      }),
    );
    const clash = await publish(b, second.id).expect(409);
    expect((clash.body as { error: { code: string } }).error.code).toBe('OFFER_PRODUCT_CONFLICT');

    // After the first one ends, the second may run.
    await b
      .put(
        `/admin/offers/${second.id}`,
        fields([jersey.productId], {
          title: 'Buy one get one',
          type: 'BOGO',
          percentOff: null,
          buyQty: 1,
          getQty: 1,
          getPercentOff: 100,
          startsAt: ENDS,
          endsAt: '2027-01-15T18:00:00.000Z',
        }),
      )
      .expect(200);
    await publish(b, second.id).expect(200);
  });

  it('will not publish an offer that has already ended', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    const b = await staffWith(t, ['OFFERS_MANAGE']);
    const offer = await createOffer(
      b,
      fields([jersey.productId], {
        startsAt: '2026-11-01T00:00:00.000Z',
        endsAt: '2026-11-20T00:00:00.000Z',
      }),
    );
    const res = await publish(b, offer.id).expect(422);
    expect((res.body as { error: { code: string } }).error.code).toBe('OFFER_ENDED');
  });

  it('stores the banner as WebP within 1600 px and replaces it', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    const b = await staffWith(t, ['OFFERS_MANAGE']);
    const offer = await createOffer(b, fields([jersey.productId]));
    const image = await sharp({
      create: { width: 3200, height: 1200, channels: 3, background: { r: 200, g: 40, b: 40 } },
    })
      .png()
      .toBuffer();
    const upload = () =>
      b.agent
        .post(`/admin/offers/${offer.id}/banner`)
        .set('x-csrf-token', b.csrfToken)
        .set('origin', WEB_ORIGIN)
        .field('altText', 'Year end sale banner')
        .attach('file', image, 'banner.png');
    const first = (await upload().expect(200)).body as AdminOffer;
    expect(first.banner).toMatchObject({ width: 1600, height: 600 });
    expect(first.banner?.url).toMatch(/\/media\/offers\/.+\.webp$/);
    const second = (await upload().expect(200)).body as AdminOffer;
    expect(second.banner?.url).not.toBe(first.banner?.url);
    const removed = (await b.del(`/admin/offers/${offer.id}/banner`).expect(200))
      .body as AdminOffer;
    expect(removed.banner).toBeNull();
    const actions = await prisma.auditLog.findMany({
      where: { entityId: offer.id, action: { startsWith: 'offer.banner' } },
    });
    expect(actions).toHaveLength(3);
  });
});

describe('offers at the till', () => {
  it('shows the offer on cards, discounts the cart and copies it into the order', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey({ price: 150_000 });
    const staff = await staffWith(t, ['OFFERS_MANAGE']);
    const offer = await createOffer(
      staff,
      fields([jersey.productId], {
        title: 'Buy one get one free',
        type: 'BOGO',
        percentOff: null,
        buyQty: 1,
        getQty: 1,
        getPercentOff: 100,
      }),
    );
    await publish(staff, offer.id).expect(200);

    const shopper = await browser(t.app);
    const cards = (await shopper.get('/catalog/products').expect(200)).body as {
      items: { offer: { slug: string; type: string; endsAt: string } | null }[];
    };
    expect(cards.items[0]?.offer).toMatchObject({ slug: 'buy-one-get-one-free', type: 'BOGO' });

    await addToCart(shopper, jersey.id, 2).expect(200);
    const cart = (
      await shopper.get(`/cart?districtId=${String(LOCATIONS.dhakaDistrict)}`).expect(200)
    ).body as {
      subtotal: number;
      discountTotal: number;
      total: number;
      lines: { discount: number; lineTotal: number }[];
      offers: { title: string; discount: number }[];
    };
    expect(cart).toMatchObject({ subtotal: 300_000, discountTotal: 150_000, total: 158_000 });
    expect(cart.lines[0]).toMatchObject({ discount: 150_000, lineTotal: 150_000 });
    expect(cart.offers).toEqual([
      expect.objectContaining({ title: 'Buy one get one free', discount: 150_000 }),
    ]);

    const placed = (
      await shopper.post('/checkout', checkoutBody({ expectedTotal: 158_000 })).expect(201)
    ).body as { orderNumber: string };
    const order = await prisma.order.findUniqueOrThrow({
      where: { orderNumber: placed.orderNumber },
      include: { items: true },
    });
    expect(order).toMatchObject({
      subtotal: 300_000,
      discountTotal: 150_000,
      deliveryFee: 8_000,
      total: 158_000,
    });
    expect(order.items[0]).toMatchObject({
      discount: 150_000,
      lineTotal: 150_000,
      offerId: offer.id,
      offerTitle: 'Buy one get one free',
    });
  });

  it('stops discounting the moment the offer ends', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey({ price: 150_000 });
    const staff = await staffWith(t, ['OFFERS_MANAGE']);
    const offer = await createOffer(
      staff,
      fields([jersey.productId], { endsAt: '2026-11-29T10:00:00.000Z' }),
    );
    await publish(staff, offer.id).expect(200);

    const shopper = await browser(t.app);
    await addToCart(shopper, jersey.id, 1).expect(200);
    expect(
      ((await shopper.get('/cart').expect(200)).body as { discountTotal: number }).discountTotal,
    ).toBe(75_000);
    const page = (await shopper.get('/offers/year-end-sale').expect(200)).body as {
      state: string;
      products: unknown[];
    };
    expect(page).toMatchObject({ state: 'LIVE' });
    expect(page.products).toHaveLength(1);

    t.clock.advanceSeconds(60 * 60);
    expect(
      ((await shopper.get('/cart').expect(200)).body as { discountTotal: number }).discountTotal,
    ).toBe(0);
    const ended = (await shopper.get('/offers/year-end-sale').expect(200)).body as {
      state: string;
      products: unknown[];
    };
    expect(ended).toEqual(expect.objectContaining({ state: 'ENDED', products: [] }));
    // A shopper who still expects the old total is told the price changed.
    const res = await shopper
      .post('/checkout', checkoutBody({ expectedTotal: 83_000 }))
      .expect(409);
    expect((res.body as { error: { code: string } }).error.code).toBe('PRICE_CHANGED');
  });

  it('applies to manual orders too', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey({ price: 150_000 });
    const staff = await staffWith(t, ['OFFERS_MANAGE', 'ORDERS_CREATE_MANUAL', 'ORDERS_VIEW']);
    const offer = await createOffer(staff, fields([jersey.productId]));
    await publish(staff, offer.id).expect(200);
    const res = await staff
      .post('/admin/orders/manual/quote', {
        upazilaId: LOCATIONS.dhakaUpazila,
        items: [{ variantId: jersey.id, qty: 1 }],
      })
      .expect(200);
    expect(res.body).toEqual({
      subtotal: 150_000,
      discountTotal: 75_000,
      deliveryFee: 8_000,
      total: 83_000,
    });
  });
});

describe('offer product search', () => {
  it('finds products by name for staff who manage offers, without the products permission', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    const b = await staffWith(t, ['OFFERS_MANAGE']);
    const res = await b.get('/admin/offers/products?q=test%20jersey').expect(200);
    expect((res.body as { items: { id: string }[] }).items.map((p) => p.id)).toEqual([
      jersey.productId,
    ]);
  });
});
