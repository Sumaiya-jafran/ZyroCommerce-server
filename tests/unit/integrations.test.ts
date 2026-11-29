import { describe, expect, it } from 'vitest';

import { createCouriers, createMediaStorage } from '../../src/bootstrap.js';
import { loadEnv } from '../../src/config/env.js';
import { scrubEvent } from '../../src/lib/error-tracking.js';
import {
  CourierRejectedError,
  CourierUnavailableError,
  type BookingRequest,
} from '../../src/modules/courier/adapter.js';
import { SteadfastCourier } from '../../src/modules/courier/steadfast.js';
import { CloudinaryStorage, type CloudinaryLike } from '../../src/modules/media/cloudinary.js';

const base = { DATABASE_URL: 'postgresql://u:p@localhost:5432/db', AUTH_SECRET: 'x'.repeat(40) };
const TOKEN = 'steadfast-webhook-token-0123456789abcdef';

const parcel: BookingRequest = {
  orderNumber: 'ZC-2611-0001',
  recipientName: 'Test Customer',
  recipientPhone: '01712345678',
  address: 'House 1, Road 2',
  district: 'Dhaka',
  upazila: 'Dhanmondi',
  codAmount: 125_050,
  itemCount: 2,
  note: 'Call first',
};

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(answer());
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function steadfast(fetchFn: typeof fetch) {
  return new SteadfastCourier({
    apiKey: 'api-key-123',
    secretKey: 'secret-key-123',
    webhookToken: TOKEN,
    fetch: fetchFn,
  });
}

describe('Steadfast adapter', () => {
  it('sends create_order with the documented headers and fields, in taka', async () => {
    const fake = fakeFetch(() =>
      json(200, {
        status: 200,
        consignment: { consignment_id: 1424107, tracking_code: '15BAEB8A', status: 'in_review' },
      }),
    );
    const result = await steadfast(fake.fn).book(parcel);
    expect(result).toEqual({ consignmentId: '1424107', trackingCode: '15BAEB8A' });
    const call = fake.calls[0];
    expect(call?.url).toBe('https://portal.packzy.com/api/v1/create_order');
    expect(call?.init.method).toBe('POST');
    expect(call?.init.headers).toMatchObject({
      'Api-Key': 'api-key-123',
      'Secret-Key': 'secret-key-123',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(call?.init.body as string)).toEqual({
      invoice: 'ZC-2611-0001',
      recipient_name: 'Test Customer',
      recipient_phone: '01712345678',
      recipient_address: 'House 1, Road 2, Dhanmondi, Dhaka',
      cod_amount: 1250.5,
      item_description: '2 items',
      note: 'Call first',
    });
  });

  it('cuts fields to Steadfast limits and leaves out an empty note', () => {
    const body = SteadfastCourier.orderBody({
      ...parcel,
      recipientName: 'n'.repeat(150),
      address: 'a'.repeat(600),
      note: null,
      itemCount: 1,
    });
    expect(String(body.recipient_name)).toHaveLength(100);
    expect(String(body.recipient_address)).toHaveLength(490);
    expect(body).not.toHaveProperty('note');
    expect(body.item_description).toBe('1 item');
  });

  it('treats network errors, 429 and 5xx as outages (retried)', async () => {
    const down = fakeFetch(() => Promise.reject(new Error('ECONNRESET')));
    await expect(steadfast(down.fn).book(parcel)).rejects.toBeInstanceOf(CourierUnavailableError);
    for (const status of [429, 500, 503]) {
      const f = fakeFetch(() => json(status, {}));
      await expect(steadfast(f.fn).book(parcel)).rejects.toBeInstanceOf(CourierUnavailableError);
    }
  });

  it('treats other refusals as final, naming fields but never their values', async () => {
    const f = fakeFetch(() =>
      json(422, { errors: { recipient_phone: ['01712345678 is not valid'] } }),
    );
    const error = await steadfast(f.fn)
      .book(parcel)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CourierRejectedError);
    expect((error as Error).message).toBe('Steadfast refused the parcel (422: recipient_phone)');
    const odd = fakeFetch(() => json(200, { status: 200 }));
    await expect(steadfast(odd.fn).book(parcel)).rejects.toBeInstanceOf(CourierRejectedError);
  });

  it('accepts only the exact bearer token', () => {
    const s = steadfast(fakeFetch(() => json(200, {})).fn);
    const raw = Buffer.from('{}');
    expect(s.verifyWebhook(raw, { authorization: `Bearer ${TOKEN}` })).toBe(true);
    expect(s.verifyWebhook(raw, { authorization: `Bearer ${TOKEN}x` })).toBe(false);
    expect(s.verifyWebhook(raw, { authorization: TOKEN })).toBe(false);
    expect(s.verifyWebhook(raw, {})).toBe(false);
  });

  it('maps statuses conservatively and builds a repeat-proof event id', () => {
    const s = steadfast(fakeFetch(() => json(200, {})).fn);
    const update = (status: string) =>
      s.parseWebhook({
        consignment_id: 1424107,
        invoice: 'ZC-2611-0001',
        status,
        cod_amount: 1250,
        updated_at: '2026-11-29 10:00:00',
      });
    expect(update('delivered')).toEqual({
      eventId: '1424107:delivered:2026-11-29 10:00:00',
      consignmentId: '1424107',
      status: 'DELIVERED',
      rawStatus: 'delivered',
    });
    expect(update('pending')?.status).toBe('BOOKED');
    expect(update('delivered_approval_pending')?.status).toBe('OUT_FOR_DELIVERY');
    expect(update('cancelled')?.status).toBe('DELIVERY_FAILED');
    expect(update('cancelled_return_received')?.status).toBe('RETURNED');
    expect(update('partial_delivered')?.status).toBe('NEEDS_ATTENTION');
    expect(update('hold')?.status).toBe('NEEDS_ATTENTION');
    expect(update('something_new')?.status).toBe('NEEDS_ATTENTION');
    // Payout and return-list notices carry no parcel status.
    expect(s.parseWebhook({ notification_type: 'payout', amount: 500 })).toBeNull();
  });

  it('is registered only when all three credentials are set', () => {
    const none = createCouriers(loadEnv({ ...base }));
    expect(none.has('STEADFAST')).toBe(false);
    const all = createCouriers(
      loadEnv({
        ...base,
        STEADFAST_API_KEY: 'api-key-123',
        STEADFAST_SECRET_KEY: 'secret-key-123',
        STEADFAST_WEBHOOK_TOKEN: TOKEN,
      }),
    );
    expect(all.get('STEADFAST')?.label).toBe('Steadfast');
    expect(() => loadEnv({ ...base, STEADFAST_API_KEY: 'api-key-123' })).toThrow(
      /STEADFAST_SECRET_KEY/,
    );
  });
});

class FakeCloudinary implements CloudinaryLike {
  readonly uploads: string[] = [];
  readonly destroyed: string[] = [];
  constructor(private readonly cloud = 'zyro') {}
  upload(_bytes: Buffer, { public_id }: { public_id: string }) {
    this.uploads.push(public_id);
    return Promise.resolve({
      public_id,
      secure_url: `https://res.cloudinary.com/${this.cloud}/image/upload/v1764400000/${public_id}.webp`,
    });
  }
  destroy(publicId: string) {
    this.destroyed.push(publicId);
    return Promise.resolve({ result: 'ok' });
  }
}

describe('Cloudinary storage', () => {
  const make = (client = new FakeCloudinary()) => ({
    client,
    storage: new CloudinaryStorage({ client, cloudName: 'zyro', folder: 'zyrocommerce' }),
  });

  it('uploads into the shop folder and returns the CDN address', async () => {
    const { client, storage } = make();
    const url = await storage.put('products/abc/1-1600.webp', Buffer.from('img'));
    expect(client.uploads).toEqual(['zyrocommerce/products/abc/1-1600']);
    expect(url).toBe(
      'https://res.cloudinary.com/zyro/image/upload/v1764400000/zyrocommerce/products/abc/1-1600.webp',
    );
    await storage.remove(url);
    expect(client.destroyed).toEqual(['zyrocommerce/products/abc/1-1600']);
  });

  it('refuses odd keys, other accounts and other folders', async () => {
    const { client, storage } = make();
    await expect(storage.put('../x.webp', Buffer.from('i'))).rejects.toThrow('Invalid storage key');
    await expect(storage.put('a/b.png', Buffer.from('i'))).rejects.toThrow('Invalid storage key');
    await storage.remove('https://res.cloudinary.com/other/image/upload/zyrocommerce/a.webp');
    await storage.remove('https://res.cloudinary.com/zyro/image/upload/v1/elsewhere/a.webp');
    await storage.remove('http://localhost:4000/media/products/a.webp');
    expect(client.destroyed).toEqual([]);
    const wrong = make(new FakeCloudinary('other'));
    await expect(wrong.storage.put('a/b.webp', Buffer.from('i'))).rejects.toThrow(
      'unexpected address',
    );
  });

  it('needs all Cloudinary credentials when selected', () => {
    expect(() => loadEnv({ ...base, MEDIA_STORAGE: 'cloudinary' })).toThrow(
      /CLOUDINARY_CLOUD_NAME/,
    );
    const storage = createMediaStorage(
      loadEnv({
        ...base,
        MEDIA_STORAGE: 'cloudinary',
        CLOUDINARY_CLOUD_NAME: 'zyro',
        CLOUDINARY_API_KEY: '123456789',
        CLOUDINARY_API_SECRET: 'abcdefghijklmnop',
      }),
    );
    expect(storage).toBeInstanceOf(CloudinaryStorage);
    expect(storage.localDir).toBeNull();
  });
});

describe('error tracking scrubber', () => {
  it('drops request data and customer details before anything is sent', () => {
    const event = scrubEvent({
      type: undefined,
      message: 'Failed for shopper@example.test on 01712345678',
      user: { email: 'shopper@example.test', ip_address: '1.2.3.4' },
      request: {
        method: 'POST',
        url: 'https://api.shop.test/orders/lookup/AbCdEfGhIjKlMnOpQrStUvWx?phone=01712345678',
        headers: { cookie: 'zc_session=secret' },
        data: { phone: '01712345678' },
        cookies: { zc_session: 'secret' },
      },
      breadcrumbs: [{ message: 'GET /orders?phone=01712345678' }],
      exception: {
        values: [
          {
            type: 'Error',
            value: 'Bearer abc.def leaked',
            stacktrace: { frames: [{ filename: 'x.js', vars: { phone: '01712345678' } }] },
          },
        ],
      },
      extra: { customerPhone: '01712345678', orderNumber: 'ZC-1' },
    });
    expect(event.user).toBeUndefined();
    expect(event.breadcrumbs).toBeUndefined();
    expect(event.request).toEqual({
      method: 'POST',
      url: 'https://api.shop.test/orders/lookup/:token',
    });
    expect(event.message).not.toContain('01712345678');
    expect(event.message).not.toContain('shopper@example.test');
    const exception = event.exception?.values?.[0];
    expect(exception?.value).not.toContain('abc.def');
    expect(exception?.stacktrace?.frames?.[0]?.vars).toBeUndefined();
    expect(JSON.stringify(event.extra)).not.toContain('01712345678');
    expect(event.extra?.orderNumber).toBe('ZC-1');
  });
});
