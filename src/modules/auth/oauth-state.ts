import { deriveKey, hmacBase64Url, safeEqual } from '../../lib/crypto.js';

/** What the Google round trip must carry: state, PKCE verifier, nonce and where to return. */
export interface OAuthState {
  state: string;
  verifier: string;
  nonce: string;
  returnTo: string;
  /** Expiry, ms since the epoch. */
  exp: number;
}

/** Signed (not encrypted) cookie value. It holds only random values and a storefront path. */
export class OAuthStateCodec {
  readonly #key: Buffer;

  constructor(secret: string) {
    this.#key = deriveKey(secret, 'oauth-state:v1');
  }

  encode(value: OAuthState): string {
    const payload = Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
    return `${payload}.${hmacBase64Url(this.#key, payload)}`;
  }

  decode(raw: string, nowMs: number): OAuthState | undefined {
    const [payload, signature, extra] = raw.split('.');
    if (payload === undefined || signature === undefined || extra !== undefined) return undefined;
    if (!safeEqual(signature, hmacBase64Url(this.#key, payload))) return undefined;
    try {
      const value = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      ) as Partial<OAuthState>;
      if (
        typeof value.state !== 'string' ||
        typeof value.verifier !== 'string' ||
        typeof value.nonce !== 'string' ||
        typeof value.returnTo !== 'string' ||
        typeof value.exp !== 'number' ||
        value.exp <= nowMs
      ) {
        return undefined;
      }
      return value as OAuthState;
    } catch {
      return undefined;
    }
  }
}
