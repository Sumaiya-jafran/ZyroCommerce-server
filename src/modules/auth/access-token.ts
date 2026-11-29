import { deriveKey, hmacBase64Url, safeEqual } from '../../lib/crypto.js';
import type { SessionKind } from '../../generated/prisma/enums.js';

/**
 * Short-lived access tokens: "v1.<payload>.<signature>", HMAC-SHA256 over the payload.
 * They name a Session row; the gate still checks that row on every request, so revoking a
 * session takes effect at once.
 */
export interface AccessClaims {
  sessionId: string;
  userId: string;
  kind: SessionKind;
  /** Expiry, seconds since the epoch. */
  exp: number;
}

export type VerifyResult =
  | { ok: true; claims: AccessClaims }
  | { ok: false; reason: 'invalid' | 'expired' };

const VERSION = 'v1';
const KINDS: Record<string, SessionKind> = { C: 'CUSTOMER', A: 'ADMIN' };

export class AccessTokenCodec {
  readonly #key: Buffer;

  constructor(secret: string) {
    this.#key = deriveKey(secret, 'access-token:v1');
  }

  sign(claims: AccessClaims): string {
    const payload = Buffer.from(
      JSON.stringify({
        sid: claims.sessionId,
        uid: claims.userId,
        k: claims.kind === 'ADMIN' ? 'A' : 'C',
        exp: claims.exp,
      }),
      'utf8',
    ).toString('base64url');
    const signed = `${VERSION}.${payload}`;
    return `${signed}.${hmacBase64Url(this.#key, signed)}`;
  }

  verify(token: string, nowSeconds: number): VerifyResult {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== VERSION) return { ok: false, reason: 'invalid' };
    const [version, payload, signature] = parts as [string, string, string];
    if (!safeEqual(signature, hmacBase64Url(this.#key, `${version}.${payload}`))) {
      return { ok: false, reason: 'invalid' };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return { ok: false, reason: 'invalid' };
    }
    const claims = parseClaims(raw);
    if (!claims) return { ok: false, reason: 'invalid' };
    if (claims.exp <= nowSeconds) return { ok: false, reason: 'expired' };
    return { ok: true, claims };
  }
}

function parseClaims(raw: unknown): AccessClaims | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const value = raw as Record<string, unknown>;
  const kind = typeof value.k === 'string' ? KINDS[value.k] : undefined;
  if (
    typeof value.sid !== 'string' ||
    typeof value.uid !== 'string' ||
    typeof value.exp !== 'number' ||
    kind === undefined
  ) {
    return undefined;
  }
  return { sessionId: value.sid, userId: value.uid, kind, exp: value.exp };
}
