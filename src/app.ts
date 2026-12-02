import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';

import type { Env } from './config/env.js';
import { keepRawBody } from './http/raw-body.js';
import { RouteRegistry } from './http/route.js';
import type { Logger } from './lib/logger.js';
import type { PrismaClient } from './lib/prisma.js';
import { createErrorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createRequestLogger, REQUEST_ID_HEADER } from './middleware/request-logger.js';
import { CSRF_HEADER } from './modules/auth/csrf.js';
import { mountAuthRoutes } from './modules/auth/routes.js';
import type { AuthServices } from './modules/auth/services.js';
import { addressesRouter } from './modules/account/addresses.js';
import { wishlistRouter } from './modules/account/wishlist.js';
import {
  accountReviewsRouter,
  adminReviewsRouter,
  publicReviewsRouter,
} from './modules/reviews/routes.js';
import { adminCatalogRouter, adminInventoryRouter } from './modules/admin-catalog/routes.js';
import { adminCouponsRouter } from './modules/coupons/routes.js';
import { adminOffersRouter, offersRouter } from './modules/offers/routes.js';
import { adminCustomersRouter } from './modules/admin-customers/routes.js';
import { adminOrdersRouter } from './modules/admin-orders/routes.js';
import { adminStaffRouter } from './modules/admin-staff/routes.js';
import { auditRouter } from './modules/audit/routes.js';
import { reportsRouter } from './modules/reports/routes.js';
import { cartRouter } from './modules/cart/routes.js';
import { catalogRouter } from './modules/catalog/routes.js';
import type { CourierRegistry } from './modules/courier/adapter.js';
import { adminCourierRouter, courierWebhookRouter } from './modules/courier/routes.js';
import { checkoutRouter } from './modules/checkout/routes.js';
import { CheckoutService } from './modules/checkout/service.js';
import { OrderLinkCodec } from './modules/orders/identifiers.js';
import { accountOrdersRouter, orderLookupRouter } from './modules/orders/routes.js';
import { healthRouter, type HealthDeps } from './modules/health/routes.js';
import { locationsRouter } from './modules/locations/routes.js';
import type { ImageStorage } from './modules/media/storage.js';
import { settingsRouters } from './modules/settings/routes.js';

export interface AppDeps {
  env: Pick<Env, 'CORS_ORIGINS' | 'TRUST_PROXY_HOPS' | 'JSON_BODY_LIMIT'>;
  logger: Logger;
  health: HealthDeps;
  /** Sign-in, sessions and the permission gate. Without it only public routes can be defined. */
  auth?: AuthServices;
  /** Database for the catalogue, locations and settings routes. Admin routes also need `auth`. */
  prisma?: PrismaClient;
  /** Where uploaded product images go. Without it, image upload routes are not mounted. */
  media?: ImageStorage;
  /** Couriers for booking and webhooks. Without it, no courier routes are mounted. */
  couriers?: CourierRegistry;
  /** Mounts extra routers before the 404 handler. Used by tests; production passes nothing. */
  extraRoutes?: (app: Express, registry: RouteRegistry) => void;
}

export interface App {
  app: Express;
  registry: RouteRegistry;
}

export function createApp(deps: AppDeps): App {
  const app = express();
  const registry = new RouteRegistry({
    gate: deps.auth?.gate,
    csrf: {
      secure: deps.auth?.config.secureCookies ?? false,
      allowedOrigins: deps.env.CORS_ORIGINS,
    },
  });

  app.disable('x-powered-by');
  app.set('trust proxy', deps.env.TRUST_PROXY_HOPS);

  app.use(createRequestLogger(deps.logger));
  app.use(helmet());
  app.use(
    cors({
      origin: deps.env.CORS_ORIGINS,
      credentials: true,
      allowedHeaders: ['Content-Type', CSRF_HEADER, REQUEST_ID_HEADER],
      // Content-Disposition lets the admin keep the server's file name on CSV downloads (A-108).
      exposedHeaders: [REQUEST_ID_HEADER, 'Content-Disposition'],
      maxAge: 600,
    }),
  );
  app.use(express.json({ limit: deps.env.JSON_BODY_LIMIT, strict: true, verify: keepRawBody }));
  app.use(cookieParser());

  app.use(healthRouter(registry, '/', deps.health));
  if (deps.media?.localDir) {
    // Uploaded product photos. File names are random and never reused, so they cache forever.
    app.use(
      '/media',
      (_req, res, next) => {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        next();
      },
      express.static(deps.media.localDir, {
        immutable: true,
        maxAge: '365d',
        index: false,
        dotfiles: 'deny',
        redirect: false,
      }),
    );
  }
  if (deps.auth) mountAuthRoutes(app, registry, deps.auth);
  if (deps.prisma) {
    app.use('/catalog', catalogRouter(registry, deps.prisma, deps.auth?.now));
    app.use('/locations', locationsRouter(registry, deps.prisma));
    app.use('/reviews', publicReviewsRouter(registry, deps.prisma));
    const settings = settingsRouters(registry, deps.prisma);
    app.use('/shop', settings.shop);
    if (deps.couriers) {
      app.use('/webhooks', courierWebhookRouter(registry, deps.prisma, deps.couriers, deps.logger));
    }
    if (deps.auth) {
      const { auth, prisma } = deps;
      const links = new OrderLinkCodec(auth.config.secret);
      const checkout = new CheckoutService({
        prisma,
        limiter: auth.limiter,
        links,
        now: auth.now,
      });
      app.use('/admin/settings', settings.admin);
      app.use('/cart', cartRouter(registry, prisma, auth));
      app.use('/checkout', checkoutRouter(registry, prisma, auth, checkout));
      app.use('/orders', orderLookupRouter(registry, prisma, auth, links));
      app.use('/account', accountOrdersRouter(registry, prisma));
      app.use('/account', addressesRouter(registry, prisma));
      app.use('/account', wishlistRouter(registry, prisma, auth.now));
      app.use('/account', accountReviewsRouter(registry, prisma));
      app.use('/admin/reviews', adminReviewsRouter(registry, prisma, auth.now));
      app.use('/offers', offersRouter(registry, prisma, auth.now));
      if (deps.media) {
        app.use('/admin/catalog', adminCatalogRouter(registry, prisma, auth, deps.media));
        app.use('/admin/offers', adminOffersRouter(registry, prisma, auth, deps.media));
      }
      app.use('/admin/coupons', adminCouponsRouter(registry, prisma, auth));
      app.use('/admin/inventory', adminInventoryRouter(registry, prisma));
      app.use('/admin/orders', adminOrdersRouter(registry, prisma, auth, links));
      app.use('/admin/customers', adminCustomersRouter(registry, prisma, auth));
      app.use('/admin/staff', adminStaffRouter(registry, prisma, auth));
      app.use('/admin/reports', reportsRouter(registry, prisma, auth.now));
      app.use('/admin/audit', auditRouter(registry, prisma));
      if (deps.couriers) {
        app.use('/admin', adminCourierRouter(registry, prisma, deps.couriers, deps.logger));
      }
    }
  }
  deps.extraRoutes?.(app, registry);

  app.use(notFoundHandler);
  app.use(createErrorHandler(deps.logger));

  return { app, registry };
}
