/**
 * Google sign-in (OpenID Connect authorization code flow with PKCE and a nonce).
 * Endpoints are Google's published OAuth 2.0 endpoints for web server apps.
 */
export interface GoogleProfile {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  nonce: string | null;
}

export interface GoogleOAuth {
  authorizationUrl(input: {
    state: string;
    nonce: string;
    codeChallenge: string;
    redirectUri: string;
  }): string;
  /** Exchanges the code at the token endpoint and returns the checked ID-token claims. */
  exchangeCode(input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<GoogleProfile>;
}

const AUTHORIZE_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

export class GoogleOAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleOAuthError';
  }
}

export class GoogleOAuthClient implements GoogleOAuth {
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;

  constructor(options: {
    clientId: string;
    clientSecret: string;
    fetchImpl?: typeof fetch;
    now?: () => Date;
  }) {
    this.#clientId = options.clientId;
    this.#clientSecret = options.clientSecret;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#now = options.now ?? (() => new Date());
  }

  authorizationUrl(input: {
    state: string;
    nonce: string;
    codeChallenge: string;
    redirectUri: string;
  }): string {
    const url = new URL(AUTHORIZE_ENDPOINT);
    url.search = new URLSearchParams({
      client_id: this.#clientId,
      redirect_uri: input.redirectUri,
      response_type: 'code',
      // Basic scopes only: no Google API access and no Google refresh token is requested.
      scope: 'openid email profile',
      state: input.state,
      nonce: input.nonce,
      code_challenge: input.codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    return url.toString();
  }

  async exchangeCode(input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<GoogleProfile> {
    const response = await this.#fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: input.code,
        client_id: this.#clientId,
        client_secret: this.#clientSecret,
        redirect_uri: input.redirectUri,
        grant_type: 'authorization_code',
        code_verifier: input.codeVerifier,
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new GoogleOAuthError(`Token exchange failed with status ${String(response.status)}`);
    }
    const body = (await response.json()) as { id_token?: unknown };
    if (typeof body.id_token !== 'string')
      throw new GoogleOAuthError('No ID token in the response');
    return this.#checkIdToken(body.id_token);
  }

  /**
   * The ID token comes straight from Google's token endpoint over TLS, authenticated with the
   * client secret, so its signature check may be replaced by TLS server validation (OpenID
   * Connect Core 1.0, section 3.1.3.7). The claims are still checked here.
   */
  #checkIdToken(idToken: string): GoogleProfile {
    const payload = idToken.split('.')[1];
    if (payload === undefined) throw new GoogleOAuthError('Malformed ID token');
    let claims: Record<string, unknown>;
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
    } catch {
      throw new GoogleOAuthError('Malformed ID token');
    }
    if (typeof claims.iss !== 'string' || !ISSUERS.has(claims.iss)) {
      throw new GoogleOAuthError('Unexpected ID token issuer');
    }
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audience.includes(this.#clientId))
      throw new GoogleOAuthError('ID token audience mismatch');
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= this.#now().getTime()) {
      throw new GoogleOAuthError('ID token expired');
    }
    if (typeof claims.sub !== 'string' || claims.sub.length === 0) {
      throw new GoogleOAuthError('ID token has no subject');
    }
    return {
      sub: claims.sub,
      email: typeof claims.email === 'string' ? claims.email : null,
      emailVerified: claims.email_verified === true,
      name: typeof claims.name === 'string' ? claims.name : null,
      nonce: typeof claims.nonce === 'string' ? claims.nonce : null,
    };
  }
}
