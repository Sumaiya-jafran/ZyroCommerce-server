import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { browser, buildAuthApp, signInCustomer, type Browser } from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';
import { addToCart, checkoutBody, createJersey, LOCATIONS, seedShop } from '../helpers/shop.js';

interface Placed {
  orderNumber: string;
  lookupToken: string;
  total: number;
  replayed: boolean;
}

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
});

async function shopperWith(
  app: ReturnType<typeof buildAuthApp>['app'],
  variantId: string,
  qty = 1,
) {
  const b = await browser(app);
  await addToCart(b, variantId, qty).expect(200);
  return b;
}

const place = (b: Browser, overrides: Record<string, unknown> = {}) =>
  b.post('/checkout', checkoutBody(overrides));

describe('guest checkout (Cash on Delivery)', () => {
  it('creates the order with snapshots, reserves stock and empties the cart', async () => {
    const t = buildAuthApp();
    const variant = await createJersey({ stockQty: 5 });
    const b = await shopperWith(t.app, variant.id, 2);

    const res = await place(b, { expectedTotal: 308_000 }).expect(201);
    const placed = res.body as Placed;
    expect(placed.orderNumber).toMatch(/^ZC-[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(placed).toMatchObject({ total: 308_000, replayed: false });

    const order = await prisma.order.findUniqueOrThrow({
      where: { orderNumber: placed.orderNumber },
      include: { items: true, statusEvents: true, paymentEvents: true },
    });
    expect(order).toMatchObject({
      status: 'PENDING',
      paymentStatus: 'UNPAID',
      paymentMethod: 'COD',
      customerName: 'Rahim Uddin',
      customerPhone: '+8801712345678',
      customerEmail: 'rahim@example.test',
      division: 'Dhaka',
      district: 'Dhaka',
      upazila: 'Dhaka North City Corporation',
      districtId: LOCATIONS.dhakaDistrict,
      subtotal: 300_000,
      deliveryFee: 8_000,
      total: 308_000,
      userId: null,
    });
    expect(order.lookupTokenHash).not.toBe(placed.lookupToken);
    expect(order.items).toHaveLength(1);
    expect(order.items[0]).toMatchObject({
      sku: variant.sku,
      qty: 2,
      unitPrice: 150_000,
      lineTotal: 300_000,
    });
    expect(order.statusEvents.map((e) => e.toStatus)).toEqual(['PENDING']);
    expect(order.paymentEvents.map((e) => e.toStatus)).toEqual(['UNPAID']);

    const after = await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(after.stockQty).toBe(3);
    const movement = await prisma.inventoryMovement.findFirstOrThrow({
      where: { orderId: order.id },
    });
    expect(movement).toMatchObject({ reason: 'RESERVED', qtyChange: -2, qtyAfter: 3 });
    expect(
      await prisma.stockReservation.count({ where: { orderId: order.id, status: 'ACTIVE' } }),
    ).toBe(1);
    expect(await prisma.cartItem.count()).toBe(0);
  });

  it('emails a tracking link whose secret works once looked up, and never logs personal data', async () => {
    const t = buildAuthApp();
    const variant = await createJersey();
    const b = await shopperWith(t.app, variant.id);
    const placed = (await place(b).expect(201)).body as Placed;

    expect(t.mailer.last()).toBeUndefined(); // queued with the order, sent by the worker
    expect(await t.worker.runDue()).toBe(1);
    const mail = t.mailer.last();
    expect(mail?.to).toBe('rahim@example.test');
    expect(mail?.subject).toContain(placed.orderNumber);
    expect(mail?.text).toContain(`/orders/track#t=${placed.lookupToken}`);

    const viaLink = await b.post('/orders/lookup', { token: placed.lookupToken }).expect(200);
    expect(viaLink.body).toMatchObject({
      orderNumber: placed.orderNumber,
      status: 'PENDING',
      total: 158_000,
      customer: { phone: '01712-345678' },
    });
    expect(JSON.stringify(viaLink.body)).not.toMatch(/risk/i);

    const viaPhone = await b
      .post('/orders/lookup', {
        orderNumber: placed.orderNumber.toLowerCase(),
        phone: '+880 1712 345678',
      })
      .expect(200);
    expect((viaPhone.body as { orderNumber: string }).orderNumber).toBe(placed.orderNumber);

    const wrong = await b
      .post('/orders/lookup', { orderNumber: placed.orderNumber, phone: '01812345678' })
      .expect(404);
    expect(wrong.body).toMatchObject({ error: { code: 'ORDER_NOT_FOUND' } });

    const logs = t.lines().join('\n');
    expect(logs).not.toContain('1712345678');
    expect(logs).not.toContain('rahim@example.test');
    expect(logs).not.toContain(placed.lookupToken);
  });

  it('is idempotent: resending the same key returns the same order and reserves once', async () => {
    const t = buildAuthApp();
    const variant = await createJersey({ stockQty: 5 });
    const b = await shopperWith(t.app, variant.id);
    const body = checkoutBody();
    const first = (await b.post('/checkout', body).expect(201)).body as Placed;
    const again = (await b.post('/checkout', body).expect(201)).body as Placed;
    expect(again).toEqual({ ...first, replayed: true });
    expect(await prisma.order.count()).toBe(1);
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(4);
  });

  it('creates one order when the same submit arrives twice at once', async () => {
    const t = buildAuthApp();
    const variant = await createJersey({ stockQty: 5 });
    const b = await shopperWith(t.app, variant.id);
    const body = checkoutBody();
    const results = await Promise.all([b.post('/checkout', body), b.post('/checkout', body)]);
    const statuses = results.map((r) => r.status).sort();
    // The loser either replays the order (201) or is told it is still being placed (409).
    expect(statuses[0]).toBe(201);
    expect([201, 409]).toContain(statuses[1]);
    expect(await prisma.order.count()).toBe(1);
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(4);
  });

  it('refuses a reused key with a different request', async () => {
    const t = buildAuthApp();
    const variant = await createJersey();
    const b = await shopperWith(t.app, variant.id);
    const body = checkoutBody();
    await b.post('/checkout', body).expect(201);
    const res = await b
      .post('/checkout', { ...body, addressLine: 'Somewhere else entirely' })
      .expect(422);
    expect(res.body).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REUSED' } });
  });

  it('never sells the last jersey twice', async () => {
    const t = buildAuthApp();
    const variant = await createJersey({ stockQty: 1 });
    const a = await shopperWith(t.app, variant.id);
    const b = await shopperWith(t.app, variant.id);
    const results = await Promise.all([
      place(a, { phone: '01711111111' }),
      place(b, { phone: '01722222222' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    const loser = results.find((r) => r.status === 422);
    expect(loser?.body).toMatchObject({ error: { code: 'OUT_OF_STOCK' } });
    expect(await prisma.order.count()).toBe(1);
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(0);
    // The loser's cart is kept, so they can change it.
    expect(await prisma.cartItem.count()).toBe(1);
  });

  it('stops when the price changed since the shopper saw the total', async () => {
    const t = buildAuthApp();
    const variant = await createJersey();
    const b = await shopperWith(t.app, variant.id);
    await prisma.product.update({
      where: { id: variant.productId },
      data: { originalPrice: 160_000 },
    });
    const res = await place(b).expect(409);
    expect(res.body).toMatchObject({
      error: { code: 'PRICE_CHANGED', details: { total: 168_000 } },
    });
    expect(await prisma.order.count()).toBe(0);
    expect(await prisma.idempotencyKey.count()).toBe(0);
    await place(b, { expectedTotal: 168_000 }).expect(201);
  });

  it('charges the delivery fee of the chosen district', async () => {
    const t = buildAuthApp();
    const variant = await createJersey();
    const b = await shopperWith(t.app, variant.id);
    await place(b, { upazilaId: LOCATIONS.otherUpazila, expectedTotal: 163_000 }).expect(201);
    expect((await prisma.order.findFirstOrThrow()).deliveryFee).toBe(13_000);
  });

  it('ignores any price the client sends', async () => {
    const t = buildAuthApp();
    const variant = await createJersey();
    const b = await shopperWith(t.app, variant.id);
    await place(b, { unitPrice: 1 }).expect(400);
    await place(b, { expectedTotal: 1 }).expect(409);
    expect(await prisma.order.count()).toBe(0);
  });

  it('rejects an invalid phone, unknown location or empty cart', async () => {
    const t = buildAuthApp();
    const variant = await createJersey();
    const b = await shopperWith(t.app, variant.id);
    expect((await place(b, { phone: '02-9123456' }).expect(422)).body).toMatchObject({
      error: { code: 'INVALID_PHONE' },
    });
    expect((await place(b, { upazilaId: 99_999 }).expect(422)).body).toMatchObject({
      error: { code: 'INVALID_LOCATION' },
    });
    const empty = await browser(t.app);
    expect((await place(empty).expect(422)).body).toMatchObject({ error: { code: 'EMPTY_CART' } });
  });

  it('turns away blocked phones and emails with the same message', async () => {
    const t = buildAuthApp();
    const variant = await createJersey();
    const staff = await prisma.user.create({ data: { name: 'Owner', role: 'ADMIN' } });
    await prisma.blockListEntry.create({
      data: { type: 'PHONE', value: '+8801712345678', reason: 'test', createdById: staff.id },
    });
    const b = await shopperWith(t.app, variant.id);
    const byPhone = await place(b).expect(422);
    expect(byPhone.body).toMatchObject({ error: { code: 'ORDER_NOT_ACCEPTED' } });

    await prisma.blockListEntry.create({
      data: { type: 'EMAIL', value: 'bad@example.test', reason: 'test', createdById: staff.id },
    });
    const byEmail = await place(b, { phone: '01812345678', email: 'Bad@Example.test' }).expect(422);
    const errorOf = (body: unknown) => {
      const { code, message } = (body as { error: { code: string; message: string } }).error;
      return { code, message };
    };
    expect(errorOf(byEmail.body)).toEqual(errorOf(byPhone.body));
    expect(await prisma.order.count()).toBe(0);
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(10);
  });

  it('scores risk and queues risky orders for a phone call', async () => {
    const t = buildAuthApp();
    const variant = await createJersey({ stockQty: 50 });
    await prisma.setting.create({
      data: { key: 'risk.highValueThreshold', value: { v: 300_000 } },
    });

    const first = await shopperWith(t.app, variant.id);
    await place(first).expect(201);
    expect(await prisma.order.findFirstOrThrow()).toMatchObject({
      riskScore: 20,
      riskReasons: ['NEW_PHONE'],
      needsPhoneConfirm: false,
    });

    const big = await shopperWith(t.app, variant.id, 2);
    await place(big, { phone: '01999999999', expectedTotal: 308_000 }).expect(201);
    const risky = await prisma.order.findFirstOrThrow({
      where: { customerPhone: '+8801999999999' },
    });
    expect(risky).toMatchObject({ riskScore: 50, needsPhoneConfirm: true });
  });

  it('allows ordering without an email', async () => {
    const t = buildAuthApp();
    const variant = await createJersey();
    const b = await shopperWith(t.app, variant.id);
    await place(b, { email: '' }).expect(201);
    expect((await prisma.order.findFirstOrThrow()).customerEmail).toBeNull();
    expect(t.mailer.sent).toHaveLength(0);
  });

  it('limits order lookups per IP', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    for (let i = 0; i < 20; i += 1) {
      await b
        .post('/orders/lookup', { orderNumber: 'ZC-00000000', phone: '01712345678' })
        .expect(404);
    }
    await b
      .post('/orders/lookup', { orderNumber: 'ZC-00000000', phone: '01712345678' })
      .expect(429);
  });
});

describe('signed-in checkout', () => {
  it('links the order and saved address to the account', async () => {
    const t = buildAuthApp();
    const variant = await createJersey();
    const b = await signInCustomer(t);
    await addToCart(b, variant.id).expect(200);
    const placed = (await place(b, { saveAddress: true }).expect(201)).body as Placed;

    const list = await b.get('/account/orders').expect(200);
    expect(list.body).toMatchObject({
      total: 1,
      items: [{ orderNumber: placed.orderNumber, status: 'PENDING', total: 158_000, itemCount: 1 }],
    });
    const one = await b.get(`/account/orders/${placed.orderNumber}`).expect(200);
    expect(one.body).toMatchObject({ orderNumber: placed.orderNumber });

    const addresses = await b.get('/account/addresses').expect(200);
    expect(addresses.body).toMatchObject({
      addresses: [
        {
          recipientName: 'Rahim Uddin',
          phone: '01712-345678',
          upazilaId: LOCATIONS.dhakaUpazila,
          districtId: LOCATIONS.dhakaDistrict,
          isDefault: true,
        },
      ],
    });

    // Another customer cannot read it.
    const other = await signInCustomer(t, 'other@example.test');
    await other.get(`/account/orders/${placed.orderNumber}`).expect(404);
    expect((await other.get('/account/orders').expect(200)).body).toMatchObject({ total: 0 });
  });

  it('saves, lists and deletes addresses, moving the default', async () => {
    const t = buildAuthApp();
    const b = await signInCustomer(t);
    const address = {
      recipientName: 'Karim',
      phone: '01812345678',
      upazilaId: LOCATIONS.otherUpazila,
      line: 'Village Road, Ward 3',
    };
    const first = await b.post('/account/addresses', address).expect(201);
    const firstId = (first.body as { addresses: { id: string }[] }).addresses[0]?.id ?? '';
    await b.post('/account/addresses', { ...address, line: 'Second place, Road 9' }).expect(201);
    const after = await b.del(`/account/addresses/${firstId}`).expect(200);
    expect(after.body).toMatchObject({
      addresses: [{ line: 'Second place, Road 9', isDefault: true }],
    });
    await b.post('/account/addresses', { ...address, phone: '0291234567' }).expect(422);
    await b.agent.get('/account/addresses').expect(200);
    const guest = await browser(t.app);
    await guest.get('/account/addresses').expect(401);
  });
});

it('a stale idempotency key from a finished order is not mixed up with a new cart', async () => {
  const t = buildAuthApp();
  const variant = await createJersey();
  const b = await shopperWith(t.app, variant.id);
  const key = randomUUID();
  await place(b, { idempotencyKey: key }).expect(201);
  await addToCart(b, variant.id).expect(200);
  // Same key, same details, but a different cart state is still the earlier request: replayed.
  const res = await place(b, { idempotencyKey: key }).expect(201);
  expect((res.body as Placed).replayed).toBe(true);
  expect(await prisma.order.count()).toBe(1);
});
