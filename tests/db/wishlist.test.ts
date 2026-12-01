import { beforeEach, describe, expect, it } from 'vitest';

import { staffActor } from '../../src/domain/actor.js';
import { getWishlist, MAX_WISHLIST_ITEMS } from '../../src/modules/account/wishlist.js';
import { adjustStock } from '../../src/modules/inventory/service.js';
import {
  browser,
  buildAuthApp,
  signInCustomer,
  WEB_ORIGIN,
  type Browser,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';
import { createStaffUser } from '../helpers/fixtures.js';
import { createJersey, seedShop } from '../helpers/shop.js';

interface Wishlist {
  items: {
    productId: string;
    name: string;
    availability: 'IN_STOCK' | 'SOLD_OUT' | 'UNAVAILABLE';
    backInStockSizes: string[];
    product: { id: string; inStock: boolean } | null;
  }[];
  max: number;
}

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
});

const save = (b: Browser, productId: string) =>
  b.agent
    .put(`/account/wishlist/${productId}`)
    .set('x-csrf-token', b.csrfToken)
    .set('origin', WEB_ORIGIN);

const wishlistOf = async (b: Browser) =>
  (await b.get('/account/wishlist').expect(200)).body as Wishlist;

async function restock(variantId: string, qty = 5) {
  const staff = await createStaffUser();
  await prisma.$transaction((tx) =>
    adjustStock(tx, {
      variantId,
      qty,
      reason: 'RESTOCK',
      note: 'New delivery',
      actor: staffActor(staff.id),
    }),
  );
}

describe('wishlist', () => {
  it('saves, lists newest first, ignores a second save and removes', async () => {
    const t = buildAuthApp();
    const b = await signInCustomer(t);
    const a = await createJersey();
    const c = await createJersey();

    const first = await save(b, a.productId).expect(200);
    expect(first.body).toEqual({ productIds: [a.productId] });
    await save(b, c.productId).expect(200);
    const again = await save(b, a.productId).expect(200);
    expect((again.body as { productIds: string[] }).productIds).toHaveLength(2);

    const list = await wishlistOf(b);
    expect(list.max).toBe(MAX_WISHLIST_ITEMS);
    expect(list.items.map((i) => i.productId)).toEqual([c.productId, a.productId]);
    expect(list.items[0]).toMatchObject({
      availability: 'IN_STOCK',
      backInStockSizes: [],
      product: { id: c.productId, inStock: true },
    });

    const ids = await b.get('/account/wishlist/ids').expect(200);
    expect(ids.body).toEqual({ productIds: [c.productId, a.productId] });

    const removed = await b.del(`/account/wishlist/${c.productId}`).expect(200);
    expect(removed.body).toEqual({ productIds: [a.productId] });
    // Removing again is harmless.
    await b.del(`/account/wishlist/${c.productId}`).expect(200);
  });

  it('needs a signed-in customer and keeps each customer’s list apart', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    const guest = await browser(t.app);
    await guest.get('/account/wishlist').expect(401);
    await save(guest, jersey.productId).expect(401);

    const one = await signInCustomer(t, 'one@example.test');
    const two = await signInCustomer(t, 'two@example.test');
    await save(one, jersey.productId).expect(200);
    expect((await wishlistOf(two)).items).toEqual([]);
    await two.del(`/account/wishlist/${jersey.productId}`).expect(200);
    expect((await wishlistOf(one)).items).toHaveLength(1);
  });

  it('only saves published products and caps the list', async () => {
    const t = buildAuthApp();
    const b = await signInCustomer(t);
    const draft = await createJersey();
    await prisma.product.update({ where: { id: draft.productId }, data: { status: 'DRAFT' } });
    await save(b, draft.productId).expect(404);
    await save(b, '0190a000-0000-7000-8000-000000000000').expect(404);

    const user = await prisma.user.findFirstOrThrow({ where: { email: 'shopper@example.test' } });
    const filler = await createJersey();
    const saved = [filler];
    for (let i = 1; i < MAX_WISHLIST_ITEMS; i += 1) saved.push(await createJersey());
    await prisma.wishlistItem.createMany({
      data: saved.map((v) => ({ userId: user.id, productId: v.productId })),
    });
    const one = await createJersey();
    const full = await save(b, one.productId).expect(422);
    expect(full.body).toMatchObject({ error: { code: 'WISHLIST_FULL' } });
    // A product already saved can still be saved again without error.
    await save(b, filler.productId).expect(200);
  });

  it('marks sold-out and unavailable products', async () => {
    const t = buildAuthApp();
    const b = await signInCustomer(t);
    const soldOut = await createJersey({ stockQty: 0 });
    const archived = await createJersey();
    await save(b, soldOut.productId).expect(200);
    await save(b, archived.productId).expect(200);
    await prisma.product.update({
      where: { id: archived.productId },
      data: { status: 'ARCHIVED', archivedAt: new Date() },
    });
    const list = await wishlistOf(b);
    const byId = new Map(list.items.map((i) => [i.productId, i]));
    expect(byId.get(soldOut.productId)).toMatchObject({
      availability: 'SOLD_OUT',
      product: { inStock: false },
    });
    expect(byId.get(archived.productId)).toMatchObject({
      availability: 'UNAVAILABLE',
      product: null,
      backInStockSizes: [],
    });
    // A product taken off the store can still be removed.
    await b.del(`/account/wishlist/${archived.productId}`).expect(200);
  });

  it('shows sizes that came back in stock after saving, for 14 days', async () => {
    const t = buildAuthApp();
    const b = await signInCustomer(t);
    const variant = await createJersey({ stockQty: 0 });
    await save(b, variant.productId).expect(200);
    expect((await wishlistOf(b)).items[0]?.backInStockSizes).toEqual([]);

    await restock(variant.id);
    const item = (await wishlistOf(b)).items[0];
    expect(item).toMatchObject({ availability: 'IN_STOCK', backInStockSizes: ['M'] });

    // A top-up of a size that did not run out does not add it again, and after 14 days it goes.
    await restock(variant.id);
    expect((await wishlistOf(b)).items[0]?.backInStockSizes).toEqual(['M']);
    const user = await prisma.user.findFirstOrThrow({ where: { email: 'shopper@example.test' } });
    const later = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);
    expect((await getWishlist(prisma, user.id, later)).items[0]?.backInStockSizes).toEqual([]);
  });

  it('ignores restocks from before the product was saved, and sizes sold out again', async () => {
    const t = buildAuthApp();
    const b = await signInCustomer(t);
    const variant = await createJersey({ stockQty: 0 });
    await restock(variant.id, 1);
    await save(b, variant.productId).expect(200);
    await prisma.wishlistItem.updateMany({ data: { createdAt: new Date(Date.now() + 1000) } });
    expect((await wishlistOf(b)).items[0]?.backInStockSizes).toEqual([]);

    await prisma.wishlistItem.updateMany({ data: { createdAt: new Date(Date.now() - 60_000) } });
    expect((await wishlistOf(b)).items[0]?.backInStockSizes).toEqual(['M']);
    await prisma.productVariant.update({ where: { id: variant.id }, data: { stockQty: 0 } });
    expect((await wishlistOf(b)).items[0]).toMatchObject({
      availability: 'SOLD_OUT',
      backInStockSizes: [],
    });
  });
});
