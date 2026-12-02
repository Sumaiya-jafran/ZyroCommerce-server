import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { signBody } from '../../src/modules/courier/adapter.js';
import { MOCK_SIGNATURE_HEADER } from '../../src/modules/courier/mock.js';
import { pathTo } from '../../src/modules/courier/service.js';
import { SteadfastCourier } from '../../src/modules/courier/steadfast.js';
import {
  browser,
  buildAuthApp,
  createStaff,
  MOCK_COURIER_SECRET,
  signInStaff,
  type AuthTestApp,
  type Browser,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';
import { addToCart, checkoutBody, createJersey, seedShop } from '../helpers/shop.js';

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
});

const errorCode = (body: unknown) => (body as { error: { code: string } }).error.code;

interface Shipment {
  id: string;
  courier: string;
  carrier: string;
  bookingStatus: string;
  consignmentId: string | null;
  trackingCode: string | null;
  trackingStatus: string | null;
  codAmount: number;
}

async function placeOrder(t: AuthTestApp, variantId: string) {
  const b = await browser(t.app);
  await addToCart(b, variantId, 1).expect(200);
  const res = await b.post('/checkout', checkoutBody()).expect(201);
  const placed = res.body as { orderNumber: string; lookupToken: string };
  const order = await prisma.order.findUniqueOrThrow({
    where: { orderNumber: placed.orderNumber },
  });
  return { ...order, lookupToken: placed.lookupToken };
}

async function shipper(t: AuthTestApp) {
  const user = await createStaff({
    permissions: ['ORDERS_VIEW', 'ORDERS_UPDATE', 'COURIERS_MANAGE', 'CUSTOMERS_VIEW_FULL'],
  });
  return signInStaff(t.app, user.email ?? '');
}

async function confirmed(t: AuthTestApp, b: Browser) {
  const variant = await createJersey({ stockQty: 5 });
  const order = await placeOrder(t, variant.id);
  await b.post(`/admin/orders/${order.id}/status`, { to: 'CONFIRMED' }).expect(200);
  return { order, variant };
}

const shipmentsOf = async (b: Browser, orderId: string) =>
  ((await b.get(`/admin/orders/${orderId}`).expect(200)).body as { shipments: Shipment[] })
    .shipments;

function sendWebhook(t: AuthTestApp, event: object, secret = MOCK_COURIER_SECRET) {
  const raw = JSON.stringify(event);
  return request(t.app)
    .post('/webhooks/courier/mock')
    .set('content-type', 'application/json')
    .set(MOCK_SIGNATURE_HEADER, signBody(raw, secret))
    .send(raw);
}

describe('booking', () => {
  it('books a confirmed order with the courier and refuses a second booking', async () => {
    const t = buildAuthApp();
    const b = await shipper(t);
    const { order } = await confirmed(t, b);

    const res = await b
      .post(`/admin/orders/${order.id}/shipments`, { courier: 'MOCK' })
      .expect(201);
    expect(res.body).toEqual({ queued: false, failed: false });
    const [shipment] = await shipmentsOf(b, order.id);
    expect(shipment?.bookingStatus).toBe('BOOKED');
    expect(shipment?.consignmentId).toMatch(/^MOCK-[0-9A-F]{10}$/);
    expect(shipment?.codAmount).toBe(order.total);
    expect(t.courier.booked[0]?.recipientPhone).toMatch(/^01\d{9}$/);
    expect(t.courier.booked[0]?.orderNumber).toBe(order.orderNumber);

    const again = await b.post(`/admin/orders/${order.id}/shipments`, { courier: 'MOCK' });
    expect(again.status).toBe(409);
    expect(errorCode(again.body)).toBe('SHIPMENT_EXISTS');
    const audit = await prisma.auditLog.count({
      where: { action: 'shipment.book', entityId: order.id },
    });
    expect(audit).toBe(1);
  });

  it('needs Manage couriers, a confirmed order and a courier that exists', async () => {
    const t = buildAuthApp();
    const b = await shipper(t);
    const variant = await createJersey();
    const pending = await placeOrder(t, variant.id);
    expect(
      errorCode((await b.post(`/admin/orders/${pending.id}/shipments`, { courier: 'MOCK' })).body),
    ).toBe('ORDER_NOT_SHIPPABLE');
    expect(
      errorCode(
        (await b.post(`/admin/orders/${pending.id}/shipments`, { courier: 'PATHAO' })).body,
      ),
    ).toBe('COURIER_NOT_AVAILABLE');

    const support = await createStaff({ permissions: ['ORDERS_VIEW', 'ORDERS_UPDATE'] });
    const sb = await signInStaff(t.app, support.email ?? '');
    await sb.post(`/admin/orders/${pending.id}/shipments`, { courier: 'MOCK' }).expect(403);
    await sb
      .post(`/admin/orders/${pending.id}/shipments/manual`, {
        carrierName: 'Sundarban',
        trackingCode: 'SB123',
      })
      .expect(403);
  });

  it('lists Pathao, Steadfast and RedX as not connected until their keys are set', async () => {
    const t = buildAuthApp();
    const b = await shipper(t);
    const res = await b.get('/admin/couriers').expect(200);
    expect(res.body).toEqual({
      items: [
        { provider: 'MOCK', label: 'Test courier (mock)', canSimulate: true, connected: true },
        { provider: 'PATHAO', label: 'Pathao', canSimulate: false, connected: false },
        { provider: 'STEADFAST', label: 'Steadfast', canSimulate: false, connected: false },
        { provider: 'REDX', label: 'RedX', canSimulate: false, connected: false },
      ],
    });
  });

  it('queues the booking when the courier is down, and the worker books it later', async () => {
    const t = buildAuthApp();
    const b = await shipper(t);
    const { order } = await confirmed(t, b);
    t.courier.down = true;

    const res = await b
      .post(`/admin/orders/${order.id}/shipments`, { courier: 'MOCK' })
      .expect(201);
    expect(res.body).toEqual({ queued: true, failed: false });
    expect((await shipmentsOf(b, order.id))[0]?.bookingStatus).toBe('QUEUED');
    // The order can still move on while the courier is away.
    await b.post(`/admin/orders/${order.id}/status`, { to: 'PROCESSING' }).expect(200);

    const job = await prisma.job.findFirstOrThrow({ where: { type: 'courier.book' } });
    expect(JSON.stringify(job.payload)).not.toContain(order.customerPhone);
    await prisma.job.update({ where: { id: job.id }, data: { runAt: new Date(0) } });
    await t.worker.runDue(); // still down: retried later
    expect((await prisma.job.findUniqueOrThrow({ where: { id: job.id } })).completedAt).toBeNull();

    t.courier.down = false;
    await prisma.job.update({ where: { id: job.id }, data: { runAt: new Date(0) } });
    await t.worker.runDue();
    const [shipment] = await shipmentsOf(b, order.id);
    expect(shipment?.bookingStatus).toBe('BOOKED');
    expect(shipment?.consignmentId).toMatch(/^MOCK-/);
  });

  it('marks the booking failed after the last try so staff can step in', async () => {
    const t = buildAuthApp();
    const b = await shipper(t);
    const { order } = await confirmed(t, b);
    t.courier.down = true;
    await b.post(`/admin/orders/${order.id}/shipments`, { courier: 'MOCK' }).expect(201);
    await prisma.job.updateMany({
      where: { type: 'courier.book' },
      data: { runAt: new Date(0), maxAttempts: 1 },
    });
    await t.worker.runDue();
    expect((await shipmentsOf(b, order.id))[0]?.bookingStatus).toBe('FAILED');

    // A failed booking can be booked again.
    t.courier.down = false;
    await b.post(`/admin/orders/${order.id}/shipments`, { courier: 'MOCK' }).expect(201);
    expect((await shipmentsOf(b, order.id)).map((s) => s.bookingStatus)).toEqual([
      'BOOKED',
      'FAILED',
    ]);
  });
});

describe('manual tracking id', () => {
  it('saves the tracking id, cancels a queued booking, ships the order and shows it to the customer', async () => {
    const t = buildAuthApp();
    const b = await shipper(t);
    const { order, variant } = await confirmed(t, b);
    t.courier.down = true;
    await b.post(`/admin/orders/${order.id}/shipments`, { courier: 'MOCK' }).expect(201);

    await b
      .post(`/admin/orders/${order.id}/shipments/manual`, {
        carrierName: ' Sundarban Courier ',
        trackingCode: 'SCS-889911',
      })
      .expect(201);
    const shipments = await shipmentsOf(b, order.id);
    expect(shipments.map((s) => [s.courier, s.bookingStatus])).toEqual([
      ['MANUAL', 'BOOKED'],
      ['MOCK', 'CANCELLED'],
    ]);
    expect(shipments[0]?.carrier).toBe('Sundarban Courier');
    const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(after.status).toBe('SHIPPED');
    const stock = await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(stock.stockQty).toBe(4);

    // The queued job finds nothing left to do.
    t.courier.down = false;
    await prisma.job.updateMany({ where: { type: 'courier.book' }, data: { runAt: new Date(0) } });
    await t.worker.runDue();
    expect(t.courier.booked).toHaveLength(0);

    const view = (
      await (await browser(t.app)).post('/orders/lookup', { token: order.lookupToken }).expect(200)
    ).body as { shipment: unknown; status: string };
    expect(view.status).toBe('SHIPPED');
    expect(view.shipment).toEqual({
      carrier: 'Sundarban Courier',
      trackingCode: 'SCS-889911',
      trackingStatus: 'BOOKED',
    });
  });

  it('can save the id without marking the order shipped', async () => {
    const t = buildAuthApp();
    const b = await shipper(t);
    const { order } = await confirmed(t, b);
    await b
      .post(`/admin/orders/${order.id}/shipments/manual`, {
        carrierName: 'eCourier',
        trackingCode: 'EC-1',
        markShipped: false,
      })
      .expect(201);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'CONFIRMED',
    );
  });
});

describe('courier status updates', () => {
  async function booked(t: AuthTestApp) {
    const b = await shipper(t);
    const { order, variant } = await confirmed(t, b);
    await b.post(`/admin/orders/${order.id}/shipments`, { courier: 'MOCK' }).expect(201);
    const [shipment] = await shipmentsOf(b, order.id);
    return { b, order, variant, consignmentId: shipment?.consignmentId ?? '' };
  }

  it('moves the order along, once per event, as the courier reports', async () => {
    const t = buildAuthApp();
    const { order, variant, consignmentId } = await booked(t);

    const picked = { eventId: 'ev-1', consignmentId, status: 'PICKED_UP' };
    expect((await sendWebhook(t, picked).expect(200)).body).toEqual({ outcome: 'processed' });
    let row = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.status).toBe('SHIPPED');
    const statuses = await prisma.orderStatusEvent.findMany({
      where: { orderId: order.id, actorType: 'COURIER' },
      orderBy: { createdAt: 'asc' },
    });
    expect(statuses.map((s) => s.toStatus)).toEqual(['PROCESSING', 'SHIPPED']);
    const stock = await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(stock.stockQty).toBe(4);

    // The courier sends it again: nothing changes.
    expect((await sendWebhook(t, picked).expect(200)).body).toEqual({ outcome: 'duplicate' });
    expect(
      await prisma.orderStatusEvent.count({ where: { orderId: order.id, actorType: 'COURIER' } }),
    ).toBe(2);

    await sendWebhook(t, { eventId: 'ev-2', consignmentId, status: 'DELIVERED' }).expect(200);
    row = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.status).toBe('DELIVERED');
    // Delivered is not paid: COD cash is recorded by staff (A-62).
    expect(row.paymentStatus).toBe('UNPAID');
    const shipment = await prisma.shipment.findFirstOrThrow({ where: { orderId: order.id } });
    expect(shipment.trackingStatus).toBe('DELIVERED');
    expect(await prisma.webhookEvent.count({ where: { processedAt: { not: null } } })).toBe(2);
  });

  it('refuses a bad signature and stores nothing', async () => {
    const t = buildAuthApp();
    const { consignmentId } = await booked(t);
    const res = await sendWebhook(
      t,
      { eventId: 'ev-x', consignmentId, status: 'DELIVERED' },
      'not-the-right-secret-at-all-0000000000',
    );
    expect(res.status).toBe(401);
    expect(errorCode(res.body)).toBe('INVALID_SIGNATURE');
    const unsigned = await request(t.app)
      .post('/webhooks/courier/mock')
      .send({ eventId: 'ev-y', consignmentId, status: 'DELIVERED' });
    expect(unsigned.status).toBe(401);
    expect(await prisma.webhookEvent.count()).toBe(0);
    await request(t.app).post('/webhooks/courier/pathao').send({}).expect(404);
  });

  it('keeps the news on the parcel but leaves an order on hold for staff', async () => {
    const t = buildAuthApp();
    const { b, order, consignmentId } = await booked(t);
    await b.post(`/admin/orders/${order.id}/status`, { to: 'ON_HOLD', note: 'Wait' }).expect(200);
    await sendWebhook(t, { eventId: 'ev-h', consignmentId, status: 'IN_TRANSIT' }).expect(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'ON_HOLD',
    );
    expect((await shipmentsOf(b, order.id))[0]?.trackingStatus).toBe('IN_TRANSIT');
  });

  it('records an update for a parcel it does not know without failing', async () => {
    const t = buildAuthApp();
    await sendWebhook(t, {
      eventId: 'ev-u',
      consignmentId: 'MOCK-NOPE',
      status: 'DELIVERED',
    }).expect(200);
    const event = await prisma.webhookEvent.findFirstOrThrow();
    expect(event.processedAt).not.toBeNull();
    expect(event.lastError).toBe('Unknown consignment');
  });

  it('a failed delivery and a return bring the units back to quarantine', async () => {
    const t = buildAuthApp();
    const { b, order, variant, consignmentId } = await booked(t);
    const shipment = await prisma.shipment.findFirstOrThrow({ where: { orderId: order.id } });
    const sim = (status: string) =>
      b.post(`/admin/shipments/${shipment.id}/mock-event`, { status });
    expect((await sim('OUT_FOR_DELIVERY').expect(200)).body).toEqual({ outcome: 'processed' });
    await sim('DELIVERY_FAILED').expect(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'FAILED',
    );
    await sendWebhook(t, { eventId: 'ev-r', consignmentId, status: 'RETURNED' }).expect(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'RETURNED',
    );
    const stock = await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(stock.stockQty).toBe(4);
    expect(stock.quarantineQty).toBe(1);
  });
});

describe('pathTo', () => {
  it('finds the shortest allowed chain and never goes through hold or cancel', () => {
    expect(pathTo('CONFIRMED', 'SHIPPED')).toEqual(['PROCESSING', 'SHIPPED']);
    expect(pathTo('CONFIRMED', 'DELIVERED')).toEqual(['PROCESSING', 'SHIPPED', 'DELIVERED']);
    expect(pathTo('SHIPPED', 'SHIPPED')).toEqual([]);
    expect(pathTo('ON_HOLD', 'SHIPPED')).toEqual([]);
    expect(pathTo('DELIVERED', 'SHIPPED')).toEqual([]);
    expect(pathTo('FAILED', 'RETURNED')).toEqual(['RETURNED']);
  });
});

describe('Steadfast', () => {
  const TOKEN = 'steadfast-webhook-token-0123456789abcdef';
  const answers: Response[] = [];
  const fakeFetch = (() => {
    const next = answers.shift();
    return next ? Promise.resolve(next) : Promise.reject(new Error('no answer queued'));
  }) as unknown as typeof fetch;
  const make = () =>
    buildAuthApp({
      steadfast: new SteadfastCourier({
        apiKey: 'api-key-123',
        secretKey: 'secret-key-123',
        webhookToken: TOKEN,
        fetch: fakeFetch,
      }),
    });
  const goLive = () =>
    prisma.setting.upsert({
      where: { key: 'courier.mode' },
      create: { key: 'courier.mode', value: { v: 'live' } },
      update: { value: { v: 'live' } },
    });
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  it('refuses real bookings while courier mode is sandbox', async () => {
    const t = make();
    const b = await shipper(t);
    const { order } = await confirmed(t, b);
    const res = await b
      .post(`/admin/orders/${order.id}/shipments`, { courier: 'STEADFAST' })
      .expect(409);
    expect(errorCode(res.body)).toBe('COURIER_SANDBOX');
    expect(await shipmentsOf(b, order.id)).toEqual([]);
  });

  it('books in live mode and applies a delivered webhook', async () => {
    const t = make();
    const b = await shipper(t);
    const { order } = await confirmed(t, b);
    await goLive();
    answers.push(
      reply(200, { status: 200, consignment: { consignment_id: 777, tracking_code: 'SF777' } }),
    );
    const res = await b
      .post(`/admin/orders/${order.id}/shipments`, { courier: 'STEADFAST' })
      .expect(201);
    expect(res.body).toEqual({ queued: false, failed: false });
    const [shipment] = await shipmentsOf(b, order.id);
    expect(shipment).toMatchObject({
      carrier: 'Steadfast',
      consignmentId: '777',
      trackingCode: 'SF777',
    });

    const event = {
      consignment_id: 777,
      invoice: order.orderNumber,
      status: 'delivered',
      cod_amount: 0,
      updated_at: '2026-11-29 10:00:00',
    };
    await request(t.app).post('/webhooks/courier/steadfast').send(event).expect(401);
    for (let i = 0; i < 2; i++) {
      await request(t.app)
        .post('/webhooks/courier/steadfast')
        .set('authorization', `Bearer ${TOKEN}`)
        .send(event)
        .expect(200);
    }
    const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(after.status).toBe('DELIVERED');
    expect(await prisma.webhookEvent.count({ where: { provider: 'STEADFAST' } })).toBe(1);
  });

  it('marks a refused booking failed straight away instead of retrying', async () => {
    const t = make();
    const b = await shipper(t);
    const { order } = await confirmed(t, b);
    await goLive();
    answers.push(reply(422, { errors: { recipient_phone: ['bad'] } }));
    const res = await b
      .post(`/admin/orders/${order.id}/shipments`, { courier: 'STEADFAST' })
      .expect(201);
    expect(res.body).toEqual({ queued: false, failed: true });
    const [shipment] = await shipmentsOf(b, order.id);
    expect(shipment?.bookingStatus).toBe('FAILED');
    expect(await prisma.job.count({ where: { type: 'courier.book' } })).toBe(0);
  });
});
