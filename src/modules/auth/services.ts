import type { Logger } from '../../lib/logger.js';
import type { PrismaClient } from '../../lib/prisma.js';
import type { RateLimiter } from '../../lib/rate-limit.js';
import type { Mailer } from '../mail/mailer.js';
import { AccessTokenCodec } from './access-token.js';
import { CustomerAuthService } from './customer-service.js';
import { AuthGate } from './gate.js';
import type { GoogleOAuth } from './google.js';
import { OAuthStateCodec } from './oauth-state.js';
import { SessionService } from './session-service.js';
import { StaffAuthService } from './staff-service.js';
import { TwoFactorService } from './two-factor-service.js';

export interface AuthConfig {
  secret: string;
  /** Storefront origin, e.g. https://zyrocommerce.com */
  webOrigin: string;
  /** This API's public URL, e.g. https://api.zyrocommerce.com */
  apiPublicUrl: string;
  /** Secure cookies with __Host-/__Secure- names. True in production. */
  secureCookies: boolean;
  /** Admin accounts must use two-step sign-in (A-110). Always true in production. */
  adminTwoFactorRequired: boolean;
}

export interface AuthDeps {
  prisma: PrismaClient;
  mailer: Mailer;
  limiter: RateLimiter;
  logger: Logger;
  /** Null when Google sign-in is not configured. */
  google: GoogleOAuth | null;
  config: AuthConfig;
  now?: () => Date;
}

export interface AuthServices {
  config: AuthConfig;
  gate: AuthGate;
  sessions: SessionService;
  customers: CustomerAuthService;
  staff: StaffAuthService;
  twoFactor: TwoFactorService;
  google: GoogleOAuth | null;
  oauthState: OAuthStateCodec;
  limiter: RateLimiter;
  /** Shared with other modules that send email (order confirmations). */
  mailer: Mailer;
  logger: Logger;
  now: () => Date;
}

export function createAuthServices(deps: AuthDeps): AuthServices {
  const now = deps.now ?? (() => new Date());
  const codec = new AccessTokenCodec(deps.config.secret);
  const sessions = new SessionService(deps.prisma, codec, now);
  const twoFactor = new TwoFactorService({
    prisma: deps.prisma,
    sessions,
    limiter: deps.limiter,
    secret: deps.config.secret,
    adminRequired: deps.config.adminTwoFactorRequired,
    now,
  });
  const common = {
    prisma: deps.prisma,
    mailer: deps.mailer,
    limiter: deps.limiter,
    logger: deps.logger,
    webOrigin: deps.config.webOrigin,
    now,
  };
  return {
    config: deps.config,
    gate: new AuthGate({
      prisma: deps.prisma,
      codec,
      secureCookies: deps.config.secureCookies,
      adminTwoFactorRequired: deps.config.adminTwoFactorRequired,
      now,
    }),
    sessions,
    customers: new CustomerAuthService({ ...common, sessions }),
    staff: new StaffAuthService({ ...common, sessions, twoFactor }),
    twoFactor,
    google: deps.google,
    oauthState: new OAuthStateCodec(deps.config.secret),
    limiter: deps.limiter,
    mailer: deps.mailer,
    logger: deps.logger,
    now,
  };
}
