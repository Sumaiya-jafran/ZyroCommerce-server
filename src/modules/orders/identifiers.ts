import { randomInt } from 'node:crypto';

import { deriveKey, hmacBase64Url, sha256Hex } from '../../lib/crypto.js';

/** Crockford base32: no I, L, O or U, so numbers read aloud over the phone are not confused. */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Public order number, e.g. ZC-7K3F9QX2 (Q-18). 40 random bits, so numbers cannot be guessed. */
export function newOrderNumber(): string {
  let out = 'ZC-';
  for (let i = 0; i < 8; i += 1) out += CROCKFORD.charAt(randomInt(CROCKFORD.length));
  return out;
}

export const ORDER_NUMBER_PATTERN = /^ZC-[0-9A-HJKMNP-TV-Z]{8}$/;

/** Accepts lower case and the look-alikes O->0, I/L->1 that shoppers type. */
export function normaliseOrderNumber(input: string): string | null {
  const compact = input.trim().toUpperCase().replace(/\s/g, '');
  const body = compact.startsWith('ZC-')
    ? compact.slice(3)
    : compact.length === 10 && compact.startsWith('ZC')
      ? compact.slice(2)
      : compact;
  const fixed = `ZC-${body.replace(/O/g, '0').replace(/[IL]/g, '1')}`;
  return ORDER_NUMBER_PATTERN.test(fixed) ? fixed : null;
}

/**
 * The secret in an order's tracking link (PRD guest checkout). It is an HMAC of the order number
 * under a key derived from AUTH_SECRET, so it can be rebuilt for a repeated checkout request
 * without ever being stored; the database keeps only its SHA-256 hash.
 */
export class OrderLinkCodec {
  readonly #key: Buffer;

  constructor(secret: string) {
    this.#key = deriveKey(secret, 'order-lookup-link');
  }

  token(orderNumber: string): string {
    return hmacBase64Url(this.#key, orderNumber);
  }

  hash(token: string): string {
    return sha256Hex(token);
  }
}
