import { beforeEach, describe, expect, it } from 'vitest';

import { browser, buildAuthApp, signInCustomer } from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';
import { addToCart, createJersey, LOCATIONS, seedShop } from '../helpers/shop.js';

interface Cart {
  lines: { variantId: string; qty: number; unitPrice: number; issue: string | null }[];
  itemCount: number;
  subtotal: number;
  deliveryFee: number | null;
  total: number | null;
  canCheckout: boolean;
}

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
});

const cartOf = async (b: Awaited<ReturnType<typeof browser>>, query = '') =>
  (await b.get(`/cart${query}`).expect(200)).body as Cart;

describe('guest cart', () => {
  it('creates a cart on the first add and sets an httpOnly cookie holding only a token', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    const variant = await createJersey();
    const res = await addToCart(b, variant.id, 2).expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[]).find((c) =>
      c.startsWith('zc_cart='),
    );
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    const cart = await cartOf(b);
    expect(cart.lines).toHaveLength(1);
    expect(cart).toMatchObject({ itemCount: 2, subtotal: 300_000, canCheckout: true });
    // Only the hash of the token is stored.
    const stored = await prisma.cart.findFirstOrThrow();
    expect(cookie).not.toContain(stored.guestTokenHash ?? '');
  });

  it('works out delivery the same way checkout will', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    const variant = await createJersey();
    await addToCart(b, variant.id).expect(200);
    expect(await cartOf(b, `?districtId=${String(LOCATIONS.dhakaDistrict)}`)).toMatchObject({
      deliveryFee: 8_000,
      total: 158_000,
    });
    expect(await cartOf(b, `?districtId=${String(LOCATIONS.otherDistrict)}`)).toMatchObject({
      deliveryFee: 13_000,
      total: 163_000,
    });
  });

  it('refuses more than the stock, the per-variant limit, or an unavailable item', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    const few = await createJersey({ stockQty: 2 });
    await addToCart(b, few.id, 2).expect(200);
    const tooMany = await addToCart(b, few.id, 1).expect(422);
    expect(tooMany.body).toMatchObject({ error: { code: 'NOT_ENOUGH_STOCK' } });
    // The error never reveals the stock count.
    expect(JSON.stringify(tooMany.body)).not.toMatch(/\b2\b/);

    const plenty = await createJersey({ stockQty: 50 });
    const overLimit = await addToCart(b, plenty.id, 6).expect(422);
    expect(overLimit.body).toMatchObject({ error: { code: 'QUANTITY_LIMIT_EXCEEDED' } });

    const gone = await createJersey();
    await prisma.productVariant.update({ where: { id: gone.id }, data: { isActive: false } });
    await addToCart(b, gone.id).expect(422);

    const soldOut = await createJersey({ stockQty: 0 });
    expect((await addToCart(b, soldOut.id).expect(422)).body).toMatchObject({
      error: { code: 'OUT_OF_STOCK' },
    });
  });

  it('changes and removes lines', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    const variant = await createJersey();
    await addToCart(b, variant.id).expect(200);
    const updated = await b.put(`/cart/items/${variant.id}`, { qty: 3 }).expect(200);
    expect((updated.body as Cart).itemCount).toBe(3);
    const removed = await b.del(`/cart/items/${variant.id}`).expect(200);
    expect((removed.body as Cart).lines).toEqual([]);
    expect((removed.body as Cart).canCheckout).toBe(false);
  });

  it('flags a line when stock drops after it was added, and blocks checkout', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    const variant = await createJersey({ stockQty: 5 });
    await addToCart(b, variant.id, 3).expect(200);
    await prisma.productVariant.update({ where: { id: variant.id }, data: { stockQty: 1 } });
    const cart = await cartOf(b, `?districtId=${String(LOCATIONS.dhakaDistrict)}`);
    expect(cart.lines[0]?.issue).toBe('NOT_ENOUGH_STOCK');
    expect(cart).toMatchObject({ canCheckout: false, deliveryFee: null, subtotal: 0 });
    // Lowering the quantity is always allowed.
    await b.put(`/cart/items/${variant.id}`, { qty: 1 }).expect(200);
    expect((await cartOf(b)).canCheckout).toBe(true);
  });

  it('uses the live price, not the price when the item was added', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    const variant = await createJersey();
    await addToCart(b, variant.id).expect(200);
    await prisma.product.update({ where: { id: variant.productId }, data: { salePrice: 120_000 } });
    expect((await cartOf(b)).lines[0]?.unitPrice).toBe(120_000);
  });

  it('needs the CSRF header to change the cart', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    const variant = await createJersey();
    await b.agent.post('/cart/items').send({ variantId: variant.id, qty: 1 }).expect(403);
  });
});

describe('signing in with a guest cart', () => {
  it('merges the guest items into the account cart, capped at the per-variant limit', async () => {
    const t = buildAuthApp();
    const first = await signInCustomer(t);
    const a = await createJersey();
    await addToCart(first, a.id, 4).expect(200);

    // Same shopper on a new device: adds as a guest, then signs in there.
    const second = await browser(t.app);
    const b = await createJersey();
    await addToCart(second, a.id, 3).expect(200);
    await addToCart(second, b.id, 1).expect(200);
    await second.post('/auth/email/start', { email: 'shopper@example.test' }).expect(202);
    const text = t.mailer.last()?.text ?? '';
    const token = /token=([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? '';
    await second.post('/auth/email/verify', { token }).expect(200);

    const merged = await second.get('/cart').expect(200);
    const cookies = (merged.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
    expect(cookies.some((c) => c.startsWith('zc_cart=;'))).toBe(true);
    const lines = (merged.body as Cart).lines;
    expect(lines.find((l) => l.variantId === a.id)?.qty).toBe(5);
    expect(lines.find((l) => l.variantId === b.id)?.qty).toBe(1);
    expect(await prisma.cart.count()).toBe(1);
  });
});
