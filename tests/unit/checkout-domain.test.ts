import { describe, expect, it } from 'vitest';

import { formatBdMobile, normaliseBdMobile } from '../../src/domain/phone.js';
import { assessRisk, PHONE_CONFIRM_THRESHOLD } from '../../src/domain/risk.js';
import {
  newOrderNumber,
  normaliseOrderNumber,
  ORDER_NUMBER_PATTERN,
  OrderLinkCodec,
} from '../../src/modules/orders/identifiers.js';

describe('normaliseBdMobile', () => {
  it.each([
    '01712345678',
    '01712-345678',
    '+8801712345678',
    '+880 1712 345678',
    '8801712345678',
    '(017) 1234-5678',
  ])('accepts %s', (input) => {
    expect(normaliseBdMobile(input)).toBe('+8801712345678');
  });

  it.each(['0171234567', '011712345678', '01212345678', '0291234567', '+447700900123', 'abc'])(
    'rejects %s',
    (input) => {
      expect(normaliseBdMobile(input)).toBeNull();
    },
  );

  it('formats for display', () => {
    expect(formatBdMobile('+8801712345678')).toBe('01712-345678');
  });
});

describe('order numbers', () => {
  it('are ZC- plus 8 Crockford characters and differ each time', () => {
    const numbers = new Set(Array.from({ length: 200 }, newOrderNumber));
    expect(numbers.size).toBe(200);
    for (const n of numbers) expect(n).toMatch(ORDER_NUMBER_PATTERN);
  });

  it('accept what shoppers type', () => {
    expect(normaliseOrderNumber(' zc-7k3f9qx2 ')).toBe('ZC-7K3F9QX2');
    expect(normaliseOrderNumber('ZC7K3F9QX2')).toBe('ZC-7K3F9QX2');
    expect(normaliseOrderNumber('7K3F9QX2')).toBe('ZC-7K3F9QX2');
    expect(normaliseOrderNumber('ZC-7K3F9OXL')).toBe('ZC-7K3F90X1');
    expect(normaliseOrderNumber('ZC-123')).toBeNull();
    expect(normaliseOrderNumber('ZC-UUUUUUUU')).toBeNull();
  });

  it('tracking tokens depend on the secret and are stored only as hashes', () => {
    const a = new OrderLinkCodec('a'.repeat(32));
    const b = new OrderLinkCodec('b'.repeat(32));
    const token = a.token('ZC-7K3F9QX2');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.token('ZC-7K3F9QX2')).toBe(token);
    expect(b.token('ZC-7K3F9QX2')).not.toBe(token);
    expect(a.hash(token)).not.toContain(token);
  });
});

describe('assessRisk', () => {
  const base = {
    previousOrders: 3,
    previousOrdersLast24h: 0,
    total: 150_000,
    highValueThreshold: 1_000_000,
    nameMismatch: false,
    districtMismatch: false,
  };

  it('is zero for a returning customer with matching details', () => {
    expect(assessRisk(base)).toEqual({ score: 0, reasons: [], needsPhoneConfirm: false });
  });

  it('adds points per rule', () => {
    expect(assessRisk({ ...base, previousOrders: 0 }).reasons).toEqual(['NEW_PHONE']);
    expect(assessRisk({ ...base, total: 1_000_000 }).reasons).toEqual(['HIGH_VALUE']);
    expect(assessRisk({ ...base, previousOrdersLast24h: 2 })).toMatchObject({
      reasons: ['VELOCITY'],
      needsPhoneConfirm: true,
    });
    expect(assessRisk({ ...base, nameMismatch: true }).reasons).toEqual(['DETAILS_MISMATCH']);
  });

  it('never flags a mismatch for a first order', () => {
    expect(assessRisk({ ...base, previousOrders: 0, nameMismatch: true }).reasons).toEqual([
      'NEW_PHONE',
    ]);
  });

  it('queues a first high-value order for a phone call', () => {
    const result = assessRisk({ ...base, previousOrders: 0, total: 2_000_000 });
    expect(result.score).toBeGreaterThanOrEqual(PHONE_CONFIRM_THRESHOLD);
    expect(result.needsPhoneConfirm).toBe(true);
  });

  it('ignores the high-value rule when it is switched off', () => {
    expect(assessRisk({ ...base, total: 99_999_999, highValueThreshold: null }).score).toBe(0);
  });
});
