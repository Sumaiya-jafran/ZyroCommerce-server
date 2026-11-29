import { describe, expect, it } from 'vitest';

import { isSensitiveKey, redact, REDACTED, scrubText } from '../../src/lib/redact.js';
import { captureLogger } from '../helpers/log-capture.js';

describe('isSensitiveKey', () => {
  it.each([
    'phone',
    'customerPhone',
    'customer_phone',
    'email',
    'customerEmail',
    'addressLine',
    'upazila',
    'district',
    'division',
    'password',
    'passwordHash',
    'refreshToken',
    'authorization',
    'set-cookie',
    'apiKey',
    'X-Signature',
    'deliveryInstructions',
    'customerName',
  ])('treats %s as sensitive', (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each(['orderNumber', 'status', 'sku', 'productName', 'qty', 'total', 'requestId'])(
    'leaves %s readable',
    (key) => {
      expect(isSensitiveKey(key)).toBe(false);
    },
  );
});

describe('scrubText', () => {
  it.each([
    ['Call 01712345678 now', `Call ${REDACTED} now`],
    ['Call +8801712345678 now', `Call ${REDACTED} now`],
    ['Call 8801712-345678 now', `Call ${REDACTED} now`],
    ['Call 017 1234 5678 now', `Call ${REDACTED} now`],
    ['Mail rahim@example.com', `Mail ${REDACTED}`],
    ['Authorization: Bearer abc.def.ghi', `Authorization: Bearer ${REDACTED}`],
  ])('scrubs %j', (input, expected) => {
    expect(scrubText(input)).toBe(expected);
  });

  it('keeps order numbers and amounts', () => {
    expect(scrubText('Order ZC-7K3F9QX2 total 125000 paisa')).toBe(
      'Order ZC-7K3F9QX2 total 125000 paisa',
    );
  });
});

describe('redact', () => {
  it('replaces sensitive keys at any depth and scrubs free text', () => {
    const input = {
      orderNumber: 'ZC-ABCDEFGH',
      customer: { phone: '01712345678', address: { line: 'House 1, Road 2', district: 'Dhaka' } },
      note: 'customer said call 01812345678',
      items: [{ sku: 'ARG-H-M-BLU', email: 'a@b.co' }],
    };
    expect(redact(input)).toEqual({
      orderNumber: 'ZC-ABCDEFGH',
      customer: { phone: REDACTED, address: REDACTED },
      note: `customer said call ${REDACTED}`,
      items: [{ sku: 'ARG-H-M-BLU', email: REDACTED }],
    });
  });

  it('serialises errors without leaking personal data in the message', () => {
    const error = new Error('Duplicate key for rahim@example.com');
    const output = redact({ err: error }) as { err: { type: string; message: string } };
    expect(output.err.type).toBe('Error');
    expect(output.err.message).toBe(`Duplicate key for ${REDACTED}`);
  });

  it('survives circular references', () => {
    const node: Record<string, unknown> = { name: 'root' };
    node.self = node;
    expect(redact(node)).toEqual({ name: 'root', self: '[Circular]' });
  });

  it('does not change the input object', () => {
    const input = { phone: '01712345678' };
    redact(input);
    expect(input.phone).toBe('01712345678');
  });
});

describe('createLogger', () => {
  it('never writes phone numbers, emails or tokens', () => {
    const { logger, lines } = captureLogger();
    logger.info(
      { phone: '01712345678', nested: { refreshToken: 'secret-token-value' }, note: 'x@y.com' },
      'Order placed by 01912345678',
    );
    const output = lines().join('\n');
    expect(output).not.toContain('01712345678');
    expect(output).not.toContain('01912345678');
    expect(output).not.toContain('secret-token-value');
    expect(output).not.toContain('x@y.com');
    expect(output).toContain('Order placed by');
  });
});
