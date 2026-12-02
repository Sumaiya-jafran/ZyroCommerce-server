# ZyroCommerce API

The Express and TypeScript API for ZyroCommerce, a jersey shop with a storefront and an admin panel. The storefront and admin live in [ZyroCommerce-client](https://github.com/Sumaiya-jafran/ZyroCommerce-client).

Requirements are in [`docs/PRD.md`](docs/PRD.md), which is the source of truth. Assumptions, open questions and deviations are in [`docs/decisions.md`](docs/decisions.md).

> Status: Milestone 9 (hardening). All MVP milestones are built. Done: domain core (M1), sign-in (M2), catalogue and delivery fees (M3), cart and COD checkout (M4), admin products, photos and stock (M5), admin orders, customers, fraud checks and the job worker (M6), courier booking, manual tracking ids and courier webhooks on a test courier (M7), staff accounts, settings, reports with CSV and the audit log viewer (M8), S3-compatible photo storage and security hardening (M9), then Steadfast courier, Cloudinary photo storage and Sentry error tracking (all off until their credentials are set). Open questions for launch are in docs/decisions.md.

## Stack

| Concern | Choice                                                                                          |
| ------- | ----------------------------------------------------------------------------------------------- |
| Runtime | Node.js 22, TypeScript 5.9 in strict mode, ES modules                                           |
| HTTP    | Express 5, helmet, CORS allowlist, zod validation on every route                                |
| Data    | PostgreSQL 16 with Prisma 7 (`@prisma/adapter-pg`); migrations committed in `prisma/migrations` |
| Cache   | Redis for rate limits and short-lived caches only (decisions.md D-05)                           |
| Logs    | pino, JSON, with personal data and secrets redacted before writing                              |
| Tests   | Vitest and Supertest                                                                            |

## Run locally

You need Node.js 22 (see `.nvmrc`) and PostgreSQL 16 installed on your machine. Redis and Mailpit are optional.

### 1. Create the databases

Use lowercase database names. PostgreSQL folds unquoted names to lowercase, so a name such as `zyroCommerce_db` has to be quoted (`"zyroCommerce_db"`) in every `psql` command, which is easy to get wrong.

```bash
createdb zyrocommerce         # the app's database
createdb zyrocommerce_test    # for npm test; the name must end in _test
```

If your PostgreSQL user is not your login name, add `-U <user>` (and `-h localhost`), or run them as `psql -c 'CREATE DATABASE zyrocommerce;'`.

### 2. Configure and start the API

```bash
cp .env.example .env          # set DATABASE_URL and TEST_DATABASE_URL to your user, password and databases
npm install                   # also generates the Prisma client
npm run prisma:deploy         # create the tables; run again after every pull that adds a migration
npm run db:seed               # locations and starting delivery fees (add -- --demo for demo products)
npm run admin:create          # first admin account; needs ADMIN_* variables, see Sign-in and sessions
npm run dev                   # http://localhost:4000 (`/health`, `/ready`), reloads on change
```

`npm run prisma:deploy` reads `DATABASE_URL` from `.env`. The test database needs no manual migrate step: `npm test` applies the migrations to `TEST_DATABASE_URL` itself.

The storefront and admin run from [ZyroCommerce-client](https://github.com/Sumaiya-jafran/ZyroCommerce-client) with `npm run dev` (http://localhost:3000).

### Optional services

| Service | Why                                                                      | Without it                                                                                                                                         |
| ------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Redis   | Rate limits shared between processes (`REDIS_URL`)                       | Leave `REDIS_URL` empty; limits are kept per process                                                                                               |
| Mailpit | Catches every email sent in development (`SMTP_URL`, inbox on port 8025) | Emails are not delivered: password reset links are only logged as failed (sign-up and login need no email), order emails are retried by the worker |

The job worker runs with `npm run dev:worker`, or set `RUN_WORKER_IN_API=true` to run it inside the API process.

## Scripts

| Script                            | What it does                                                                              |
| --------------------------------- | ----------------------------------------------------------------------------------------- |
| `npm run dev`                     | Start the API with reload, reading `.env` if present                                      |
| `npm run build` / `npm start`     | Compile to `dist/` and run it                                                             |
| `npm run lint`                    | ESLint (type-aware, strict), zero warnings allowed                                        |
| `npm run format` / `format:check` | Prettier                                                                                  |
| `npm run typecheck`               | `tsc --noEmit`                                                                            |
| `npm test`                        | All tests: unit, HTTP, and database integration (needs PostgreSQL, see Testing)           |
| `npm run test:unit`               | Tests that need no database                                                               |
| `npm run test:db`                 | Database integration tests only                                                           |
| `npm run check`                   | Lint, typecheck and tests together                                                        |
| `npm run openapi:generate`        | Regenerate `openapi/openapi.json` from the route schemas                                  |
| `npm run prisma:migrate`          | Create and apply a migration in development                                               |
| `npm run prisma:deploy`           | Apply committed migrations (CI, staging, production)                                      |
| `npm run admin:create`            | Create the first admin account (see Sign-in and sessions)                                 |
| `npm run admin:reset-two-factor`  | Clear one account's two-step sign-in when nobody can do it in the admin (`ACCOUNT_EMAIL`) |
| `npm run db:seed`                 | Load Bangladesh locations and starting delivery fees (`-- --demo` adds a demo catalogue)  |

## Environment variables

All variables are validated at start-up by [`src/config/env.ts`](src/config/env.ts); the process exits with the names of the invalid variables (never their values). See [`.env.example`](.env.example) for the full list with comments.

| Variable                                               | Required          | Default                                      | Purpose                                                              |
| ------------------------------------------------------ | ----------------- | -------------------------------------------- | -------------------------------------------------------------------- |
| `DATABASE_URL`                                         | Yes               |                                              | PostgreSQL connection string                                         |
| `REDIS_URL`                                            | No                |                                              | Redis for rate limits; without it limits are per process             |
| `AUTH_SECRET`                                          | Yes               |                                              | Signs access tokens and the Google state cookie; 32+ characters      |
| `ADMIN_TWO_FACTOR`                                     | No                | `required`                                   | `optional` turns off the admin two-step requirement; local work only |
| `WEB_ORIGIN`                                           | No                | `http://localhost:3000`                      | Storefront origin used in email links and redirects                  |
| `API_PUBLIC_URL`                                       | No                | `http://localhost:4000`                      | Public API URL; the Google redirect URI is built from it             |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`            | No                |                                              | Google sign-in for customers; both or neither                        |
| `MAIL_DRIVER`                                          | No                | `smtp`                                       | `smtp` (Mailpit locally) or `resend`                                 |
| `MAIL_FROM`                                            | No                | `ZyroCommerce <no-reply@zyrocommerce.local>` | Sender address                                                       |
| `SMTP_URL`                                             | No                | `smtp://localhost:1025`                      | SMTP server for the `smtp` driver                                    |
| `RESEND_API_KEY`                                       | With `resend`     |                                              | Resend API key                                                       |
| `NODE_ENV`                                             | No                | `development`                                | `development`, `test` or `production`                                |
| `PORT`                                                 | No                | `4000`                                       | HTTP port                                                            |
| `LOG_LEVEL`                                            | No                | `info`                                       | pino level                                                           |
| `CORS_ORIGINS`                                         | No                | `http://localhost:3000`                      | Allowed browser origins, comma-separated; https only in production   |
| `TRUST_PROXY_HOPS`                                     | No                | `0`                                          | Reverse-proxy hops to trust for client IPs                           |
| `JSON_BODY_LIMIT`                                      | No                | `100kb`                                      | Largest accepted JSON body                                           |
| `UPLOAD_DIR`                                           | No                | `uploads`                                    | Folder for product photos (keep it on a persistent disk)             |
| `MEDIA_PUBLIC_URL`                                     | No                | `API_PUBLIC_URL` + `/media`                  | Public URL of that folder, if served from elsewhere (a CDN)          |
| `MEDIA_STORAGE`                                        | No                | `local`                                      | `local` (UPLOAD_DIR), `cloudinary` or `s3` (S3-compatible bucket)    |
| `CLOUDINARY_CLOUD_NAME` / `_API_KEY` / `_API_SECRET`   | With `cloudinary` | folder `zyrocommerce` (`CLOUDINARY_FOLDER`)  | Cloudinary account for product photos (D-09)                         |
| `S3_BUCKET` / `S3_REGION` / `S3_ENDPOINT`              | With `s3`         | region `auto`                                | Bucket, region and endpoint (R2, MinIO); keys via `AWS_*` variables  |
| `RUN_WORKER_IN_API`                                    | No                | `false`                                      | Run the job worker inside the API process                            |
| `COURIER_MOCK`                                         | No                | `true` outside production                    | The test courier; refused in production                              |
| `COURIER_MOCK_WEBHOOK_SECRET`                          | No                | Derived from `AUTH_SECRET`                   | Signs the test courier's webhooks                                    |
| `STEADFAST_API_KEY` / `_SECRET_KEY` / `_WEBHOOK_TOKEN` | All or none       | off                                          | Steadfast courier (D-08); bookings also need courier mode live       |
| `STEADFAST_BASE_URL`                                   | No                | `https://portal.packzy.com/api/v1`           | Steadfast API address                                                |
| `SENTRY_DSN` / `SENTRY_ENVIRONMENT`                    | No                | off / `NODE_ENV`                             | Sentry error tracking (D-10), scrubbed of customer details           |

Secrets live only in the environment. Commit `.env.example`, never `.env`.

## Testing

`npm test` runs two groups:

- **unit**: pure domain logic (state machines, pricing, permissions, redaction) and the HTTP layer with Supertest. No database needed (`npm run test:unit`).
- **db**: integration tests against a real PostgreSQL database, including concurrent checkouts racing for the last item (`npm run test:db`).

The db tests apply migrations to `TEST_DATABASE_URL` and **empty that database between tests**. To protect real data they refuse to run unless the database name ends in `_test`. Create it once with `createdb zyrocommerce_test` (see Run locally) and set `TEST_DATABASE_URL` in `.env` or the environment (the environment wins). Never point it at the database you develop with.

## Sign-in and sessions

| Who             | How                                                  | Session                                              |
| --------------- | ---------------------------------------------------- | ---------------------------------------------------- |
| Customers       | Google, or email and password; reset link 30 minutes | 15-minute access token; idle 30 days; max 90 days    |
| Admin and staff | Email and password (argon2id); reset link 30 minutes | 5-minute access token; idle 30 minutes; max 12 hours |

- Sessions are rows in the `Session` table. Each refresh rotates the refresh token; replaying an old one (more than 20 seconds after it was rotated) signs out that whole sign-in. Customers can list and revoke their devices under `/account/sessions`.
- Tokens travel in httpOnly, SameSite=Strict cookies (`__Host-`/`__Secure-` names in production). Customer and admin cookies are separate, so one never opens the other's routes.
- Every POST, PUT, PATCH and DELETE needs the `x-csrf-token` header from `GET /auth/csrf`, and a browser `Origin` from `CORS_ORIGINS`.
- When a call returns `401 ACCESS_TOKEN_EXPIRED`, the client calls `POST /auth/refresh` (or `/admin/auth/refresh`) and retries once. `409 REFRESH_CONFLICT` means another tab refreshed first: retry.
- Every route declares `access` in `defineRoute`: `public`, `optionalCustomer`, `customer`, or `staff(...permissions)`. The gate checks the session row, the account and the permissions on every request, so revoking a session or a permission takes effect at once. A test fails if any state-changing route skips CSRF or any `/admin` route skips the staff check.
- Five wrong passwords for one account (staff or customer) in 15 minutes lock password sign-in for that account until the window ends. Sign-in, sign-up and reset requests are rate-limited per IP and per address (`src/modules/auth/policy.ts`). Customers who signed up with Google or the old email link have no password: they use Google, or set one with Forgot password or on their account page (A-111).

Create the first admin once per environment. The password is read from the environment, not the command line:

```bash
ADMIN_EMAIL=owner@example.com ADMIN_NAME="Shop Owner" ADMIN_PASSWORD='a long passphrase' npm run admin:create
```

Locally, sign-in and reset emails land in Mailpit at http://localhost:8025.

Two-step sign-in (A-110): the admin account must set up codes from an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password and similar) at its first sign-in; other staff may switch it on under Admin > Security. Each set-up gives ten one-time backup codes. An admin can reset a staff member's two-step sign-in from the Staff page. If the only admin loses their phone and backup codes, run this on the server:

```bash
ACCOUNT_EMAIL=owner@example.com npm run admin:reset-two-factor
```

`ADMIN_TWO_FACTOR=optional` turns the admin requirement off for local work only; production refuses it.

### Google sign-in setup

1. In Google Cloud Console, create an OAuth client of type "Web application".
2. Add `<API_PUBLIC_URL>/auth/google/callback` as an authorised redirect URI (locally `http://localhost:4000/auth/google/callback`).
3. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. Without them the Google button sends shoppers back to the login page with a message.

Only the `openid email profile` scopes are requested. Check the consent screen and quotas before launch (PRD integrations table).

## Seed data, locations and delivery fees

```bash
npm run db:seed            # divisions, districts, upazilas and city corporations; starting delivery fees
npm run db:seed -- --demo  # also a demo catalogue of 12 invented jerseys (refused when NODE_ENV=production)
```

- **Locations:** 8 divisions, 64 districts, 495 upazilas and 12 city corporations, with Bangla names, from the Bangladesh Bureau of Statistics via [nuhil/bangladesh-geocode](https://github.com/nuhil/bangladesh-geocode) (MIT). Source and licence: `prisma/seed-data/README.md`. Served at `GET /locations`. Seeding upserts by id and is safe to rerun.
- **Delivery fees:** the seed creates 80 Taka for Dhaka district and 130 Taka for all other districts, only when no fees exist yet, so it never overwrites the owner's values. Sources: `docs/decisions.md` D-06. Owners change them in Admin > Settings > Delivery fees (`PUT /admin/settings/delivery`, needs `SETTINGS_MANAGE`, audited). Shoppers see them through `GET /shop/info`.

## Cart, checkout and orders

| Route                                                          | Who      | What                                                                             |
| -------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------- |
| `GET /cart?districtId=`                                        | anyone   | The cart with live prices and stock; with a district, the delivery fee and total |
| `POST /cart/items`, `PUT/DELETE /cart/items/:variantId`        | anyone   | Change the cart (CSRF header required)                                           |
| `POST /checkout`                                               | anyone   | Place a Cash on Delivery order from the cart                                     |
| `POST /orders/lookup`                                          | anyone   | Track an order by its link token, or by order number and phone                   |
| `GET /account/orders`, `GET /account/orders/:orderNumber`      | customer | Order history                                                                    |
| `GET/POST /account/addresses`, `DELETE /account/addresses/:id` | customer | Saved addresses                                                                  |

How checkout keeps the rules (`src/modules/checkout/service.ts`), all in one transaction:

1. Claims the request's `idempotencyKey`. A repeated submit returns the first order; the same key with a different request is refused.
2. Locks the cart, then prices it on the server (`src/domain/pricing.ts`). If the total differs from `expectedTotal`, it stops with `409 PRICE_CHANGED`.
3. Rejects blocked phones and emails, and scores risk (`src/domain/risk.ts`).
4. Creates the order with its own copy of the customer, address and items.
5. Reserves stock with one conditional update per variant (an `InventoryMovement` for each), then empties the cart.

Guests track orders with the link in the confirmation email (the secret is in the URL fragment) or with order number plus phone. Phone numbers are stored as `+8801XXXXXXXXX` (`src/domain/phone.ts`).

## Admin catalogue and stock

Admin routes need a staff sign-in and the named permission; every change of price, stock or status is audited.

| Route                                                                                                                                           | Permission      | What                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------- |
| `GET/POST /admin/catalog/products`, `GET/PATCH /admin/catalog/products/:id`                                                                     | Manage products | List, search (name, web address, SKU), create drafts, edit                |
| `POST /admin/catalog/products/:id/status`, `.../duplicate`                                                                                      | Manage products | Publish (needs a photo and an active size), unpublish, archive, duplicate |
| `POST /admin/catalog/products/:id/variants`, `PATCH /admin/catalog/variants/:id`                                                                | Manage products | Add, edit or turn off sizes (opening stock also needs Manage stock)       |
| `POST /admin/catalog/products/:id/images` (multipart `file`, `altText`), `PUT .../images/arrangement`, `PATCH/DELETE /admin/catalog/images/:id` | Manage products | Photos: checked, resized to 1600 px WebP, ordered                         |
| `GET /admin/catalog/products/export.csv`                                                                                                        | Manage products | CSV export, one row per size                                              |
| `GET /admin/catalog/reference`, `POST /admin/catalog/reference/:kind`, `POST /admin/catalog/size-charts`                                        | Manage products | Categories, leagues, teams, brands, size charts                           |
| `GET /admin/inventory/attention`, `POST /admin/inventory/variants/:id/adjust`, `.../inspect-returns`, `GET .../movements`                       | Manage stock    | Low stock, stock changes with a reason and note, returns, history         |
| `GET /catalog/products/:slug/related`                                                                                                           | anyone          | Up to 4 related in-stock products                                         |

Photos are stored by `src/modules/media/storage.ts` (local disk now; an S3-compatible store is planned, see A-56 and Q-27).

## Offers (Release 2)

Admin-created offers with a banner, products and an end time (PRD FR-R2-01 to 05, decisions A-97, A-98). The discount rules are pure functions in `src/domain/offers.ts`; `quote()` applies them at checkout and on manual orders, and the cart view uses the same function, so the cart and the order always agree.

| Route                                                                | Permission                | What it does                                                                               |
| -------------------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /offers`                                                        | Public                    | Live offers, ending soonest first (announcement bar and homepage)                          |
| `GET /offers/:slug`                                                  | Public                    | One published offer: state (upcoming, live, ended) and, while live, its products           |
| `GET/POST /admin/offers`, `GET/PUT /admin/offers/:id`                | Manage offers and coupons | List, create (as a draft), edit                                                            |
| `POST /admin/offers/:id/status`                                      | Manage offers and coupons | Publish (`ACTIVE`), back to draft, or archive; overlapping offers on a product are refused |
| `POST/DELETE /admin/offers/:id/banner` (multipart `file`, `altText`) | Manage offers and coupons | Banner: checked, resized to 1600 px WebP                                                   |

Types: `PERCENT_OFF` (`percentOff` 1 to 90), `BOGO` (`buyQty`, `getQty` 1 to 5, `getPercentOff` 1 to 100) and `BUNDLE` (`bundleSize` 2 or 3, `bundlePrice` in paisa). Product cards, product pages and cart lines carry the live `offer` so the storefront can show badges and countdowns.

## Product CSV import (Release 2)

`POST /admin/catalog/products/import` (Manage products; multipart `file`, `apply=false|true`) reads the export's columns (decision A-103, code in `src/modules/admin-catalog/import.ts`, parser in `src/lib/csv-parse.ts`). `apply=false` returns every row with its changes or problems and writes nothing; `apply=true` writes all rows in one transaction, or nothing if any row has a problem. New products are drafts; opening stock (`stock`) applies to new sizes only and needs Manage stock.

## Coupons (Release 2)

Coupon codes (PRD FR-R2-06 to 08, decision A-102). The discount is a pure function in `src/domain/coupons.ts`; who may use a code is checked in `src/modules/coupons/rules.ts`, in the cart and again at checkout under a per-coupon lock.

| Route                                                   | Permission                   | What it does                                                           |
| ------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------- |
| `PUT /cart/coupon` (`code`), `DELETE /cart/coupon`      | Shopper (guest or signed in) | Puts a code on the cart or takes it off; tries are rate limited per IP |
| `GET/POST /admin/coupons`, `GET/PUT /admin/coupons/:id` | Manage offers and coupons    | List with uses, create, edit (a used code cannot be renamed)           |
| `POST /admin/coupons/:id/status`                        | Manage offers and coupons    | Switch on (`ACTIVE`) or off (`DISABLED`)                               |

Types: `PERCENT` (`percentOff` 1 to 90, optional `maxDiscount`) and `FIXED` (`amountOff`), with `minOrder`, `startsAt`, optional `endsAt`, `usageLimit` and `perCustomerLimit` (1 when left out, `null` for no limit). The cart view returns `coupon` with its discount or the problem (`MIN_ORDER` with `shortBy`, `EXPIRED`, …); orders keep `couponCode` and `couponDiscount`.

## Admin orders, customers and the job worker

| Route                                                                                              | Permission                                      | What                                                                                               |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `GET /admin/orders` (`q`, `status`, `queue=phone-confirm`), `GET /admin/orders/:id`                | View orders                                     | List, search, phone-check queue, details with history. Phone and address need full customer access |
| `POST /admin/orders/:id/status`, `POST /admin/orders/bulk-status`                                  | Update orders                                   | One or many status changes (cancelling needs a reason)                                             |
| `POST /admin/orders/:id/phone-check`                                                               | Update orders + full customer access            | Result of calling a risky order's customer                                                         |
| `POST /admin/orders/:id/cash-received`                                                             | Update orders                                   | COD cash for a delivered order                                                                     |
| `POST /admin/orders/:id/refunds`                                                                   | Record refunds                                  | Partial or full refunds                                                                            |
| `GET /admin/orders/variant-search`, `POST /admin/orders/manual/quote`, `POST /admin/orders/manual` | Create manual orders                            | Phone and walk-in orders                                                                           |
| `GET /admin/customers`, `GET /admin/customers/:id`                                                 | View customers (limited or full)                | Customers with orders and notes                                                                    |
| `POST /admin/customers/:id/notes`, `.../block`, `.../unblock`                                      | Full customer access (+ Update orders to block) | Notes and the block list                                                                           |

The job worker (`src/worker.ts`, `npm run worker`; or `RUN_WORKER_IN_API=true`) sends queued order emails with retries, cancels COD orders not confirmed within 48 hours, and cleans up expired carts, keys and old jobs. Several workers can run at once (jobs are claimed with `FOR UPDATE SKIP LOCKED`).

## Domain rules and where they live

| Rule                                                                                   | Code                                   | Database backstop                                                       |
| -------------------------------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------- |
| Order and payment status are separate state machines; allowed moves live in one module | `src/domain/status-machines.ts`        | Compare-and-set update on the current status                            |
| Status changes write a timeline event, an audit entry (staff) and stock side effects   | `src/modules/orders/status-service.ts` | `OrderStatusEvent`, `PaymentStatusEvent` are append-only (trigger)      |
| The server calculates every price, discount and delivery fee                           | `src/domain/pricing.ts`                | `Order` and `OrderItem` CHECK constraints on totals                     |
| Stock per variant, never below zero, atomic reservation, released on cancel or expiry  | `src/modules/inventory/service.ts`     | `CHECK (stockQty >= 0)`; conditional `UPDATE ... WHERE stockQty >= qty` |
| Every stock change writes an `InventoryMovement`; manual ones need a note              | `src/modules/inventory/service.ts`     | Append-only trigger; CHECK on note for manual reasons                   |
| Admin changes write an `AuditLog` entry, with personal data redacted                   | `src/modules/audit/service.ts`         | Append-only trigger                                                     |
| Staff permissions: presets, per-account toggles, admin has all                         | `src/domain/permissions.ts`            |                                                                         |

## How the code is organised

```text
src/
  server.ts            start-up and graceful shutdown
  app.ts               middleware order and router mounting
  config/env.ts        validated environment
  http/route.ts        defineRoute(): the only way to add a route (validates input, filters output)
  http/openapi.ts      OpenAPI 3.1 document built from the same zod schemas
  domain/              pure business rules: state machines, pricing, permissions
  lib/                 logger, redaction, errors, Prisma client
  middleware/          request logging, error handling
  modules/<name>/      one folder per business module (routes, schemas, service)
tests/
  unit/  integration/  db/   (db = real PostgreSQL)
```

### Adding a route

Every route goes through `defineRoute`, which:

1. Parses `body`, `query` and `params` with the zod schemas you give it. A part you leave out must be empty, so an unexpected field is a 400, not a silent pass.
2. Parses the handler's return value through the `response` schema, which removes any field the schema does not list. This stops internal or personal fields leaking by accident.
3. Records the route for `openapi/openapi.json`. A test fails if that file is out of date, and the client generates its TypeScript types from it.

### Error responses

Every error has the same shape:

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "The request is not valid",
    "requestId": "…",
    "details": {}
  }
}
```

Unexpected errors return `INTERNAL` with a generic message; the detail goes only to the (redacted) log. Validation errors list field paths, never the submitted values.

### Logging and personal data

Logs never contain phone numbers, addresses, emails or tokens (`src/lib/redact.ts`). Keys such as `phone`, `email`, `address*`, `district`, `*token*` and `password*` are replaced with `[REDACTED]`, and free text is scrubbed of anything shaped like an email address or a Bangladeshi mobile number. Request logs record method, path without the query string, status and duration only. `console.*` is banned by lint.

## Staff, settings, reports and audit

| Route                                       | Permission                               | What                                                                                |
| ------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------- |
| `/admin/staff`                              | Manage staff                             | Create (emailed invitation), permissions, switch off or on, activity                |
| `GET/PATCH /admin/settings/general`         | Manage settings                          | Shop profile, Cash on Delivery switch, notifications, order rules, courier mode     |
| `GET /admin/reports/kpis`, `/stock`         | Reports (limited)                        | Counts and the stock-out report; money only with full reports                       |
| `GET /admin/reports/sales`, `/top-products` | Reports (full)                           | Sales by Bangladesh day and best sellers                                            |
| `GET /admin/reports/*.csv`                  | As above (`orders.csv` also View orders) | CSV downloads; the orders file has phone and address only with full customer access |
| `GET /admin/audit`                          | Manage staff                             | Audit log search by area, record, person and dates                                  |

Report dates are Bangladesh days; `placedAt` is stored in UTC and converted in SQL (`src/modules/reports/service.ts`).

## Courier adapter

No real courier is connected yet (Q-03), so no live courier API is ever called. Couriers sit behind one interface, `CourierAdapter` in [`src/modules/courier/adapter.ts`](src/modules/courier/adapter.ts): `book`, `verifyWebhook`, `parseWebhook` and `trackingUrl`, with our own tracking statuses (`BOOKED` … `RETURNED`). The test courier ([`mock.ts`](src/modules/courier/mock.ts)) books parcels inside the app and signs its webhooks with HMAC-SHA256 like a real courier.

| Route                                     | Permission                      | What                                                                                  |
| ----------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------- |
| `GET /admin/couriers`                     | View orders                     | Couriers that can be booked                                                           |
| `POST /admin/orders/:id/shipments`        | Update orders + Manage couriers | Book; queued and retried by the worker if the courier is down (`courier.book` job)    |
| `POST /admin/orders/:id/shipments/manual` | Update orders + Manage couriers | Tracking id typed by hand; marks the order shipped by default                         |
| `POST /admin/shipments/:id/mock-event`    | Update orders + Manage couriers | Test courier only, never in production: act out a courier status update               |
| `POST /webhooks/courier/:provider`        | Signature or bearer token       | Courier status updates (`mock`, `steadfast`), stored once per event in `WebhookEvent` |

Courier statuses move the order with actor `COURIER` along the status machine (A-74); orders on hold or cancelled are left to staff. The webhook signature is checked against the raw request bytes ([`src/http/raw-body.ts`](src/http/raw-body.ts)).

To add a real courier: write an adapter for it, register it in `createCouriers` ([`src/bootstrap.ts`](src/bootstrap.ts)) only when its credentials are set, and add its credentials to `src/config/env.ts` and `.env.example`.
