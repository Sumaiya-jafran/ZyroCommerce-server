# ZyroCommerce API

The Express and TypeScript API for ZyroCommerce, a jersey shop with a storefront and an admin panel. The storefront and admin live in [ZyroCommerce-client](https://github.com/Sumaiya-jafran/ZyroCommerce-client).

Requirements are in [`docs/PRD.md`](docs/PRD.md), which is the source of truth. Assumptions, open questions and deviations are in [`docs/decisions.md`](docs/decisions.md).

> Status: Milestone 1 (domain core: schema, state machines, pricing, inventory, audit, permissions). HTTP routes for these arrive from Milestone 2.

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

### One command (Docker)

Check out both repositories side by side:

```text
projects/
  ZyroCommerce-server/
  ZyroCommerce-client/
```

Then, in `ZyroCommerce-server`:

```bash
docker compose up --build
```

| Service                   | URL                                                                       |
| ------------------------- | ------------------------------------------------------------------------- |
| Storefront and admin      | http://localhost:3000                                                     |
| API                       | http://localhost:4000 (`/health`, `/ready`)                               |
| Mailpit (dev email inbox) | http://localhost:8025                                                     |
| PostgreSQL                | localhost:5432 (user `zyro`, local-only password in `docker-compose.yml`) |
| Redis                     | localhost:6379                                                            |

The API container applies committed migrations (`prisma migrate deploy`) before it starts.

### Without Docker for the API

```bash
cp .env.example .env          # then adjust values
docker compose up -d postgres redis mailpit
npm install                   # also generates the Prisma client
npm run dev                   # http://localhost:4000, reloads on change
```

## Scripts

| Script                            | What it does                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------- |
| `npm run dev`                     | Start the API with reload, reading `.env` if present                            |
| `npm run build` / `npm start`     | Compile to `dist/` and run it                                                   |
| `npm run lint`                    | ESLint (type-aware, strict), zero warnings allowed                              |
| `npm run format` / `format:check` | Prettier                                                                        |
| `npm run typecheck`               | `tsc --noEmit`                                                                  |
| `npm test`                        | All tests: unit, HTTP, and database integration (needs PostgreSQL, see Testing) |
| `npm run test:unit`               | Tests that need no database                                                     |
| `npm run test:db`                 | Database integration tests only                                                 |
| `npm run check`                   | Lint, typecheck and tests together                                              |
| `npm run openapi:generate`        | Regenerate `openapi/openapi.json` from the route schemas                        |
| `npm run prisma:migrate`          | Create and apply a migration in development                                     |
| `npm run prisma:deploy`           | Apply committed migrations (CI, staging, production)                            |

## Environment variables

All variables are validated at start-up by [`src/config/env.ts`](src/config/env.ts); the process exits with the names of the invalid variables (never their values). See [`.env.example`](.env.example) for the full list with comments.

| Variable           | Required      | Default                 | Purpose                                                            |
| ------------------ | ------------- | ----------------------- | ------------------------------------------------------------------ |
| `DATABASE_URL`     | Yes           |                         | PostgreSQL connection string                                       |
| `REDIS_URL`        | No (until M2) |                         | Redis for rate limits and caches                                   |
| `NODE_ENV`         | No            | `development`           | `development`, `test` or `production`                              |
| `PORT`             | No            | `4000`                  | HTTP port                                                          |
| `LOG_LEVEL`        | No            | `info`                  | pino level                                                         |
| `CORS_ORIGINS`     | No            | `http://localhost:3000` | Allowed browser origins, comma-separated; https only in production |
| `TRUST_PROXY_HOPS` | No            | `0`                     | Reverse-proxy hops to trust for client IPs                         |
| `JSON_BODY_LIMIT`  | No            | `100kb`                 | Largest accepted JSON body                                         |

Secrets live only in the environment. Commit `.env.example`, never `.env`.

## Testing

`npm test` runs two groups:

- **unit**: pure domain logic (state machines, pricing, permissions, redaction) and the HTTP layer with Supertest. No database needed (`npm run test:unit`).
- **db**: integration tests against a real PostgreSQL database, including concurrent checkouts racing for the last item (`npm run test:db`).

The db tests apply migrations to `TEST_DATABASE_URL` and **empty that database between tests**. To protect real data they refuse to run unless the database name ends in `_test`. `docker compose up -d postgres` creates `zyrocommerce_test` on first start; the default URL matches it.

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

## Courier adapter

Couriers are added in Milestone 7. Until credentials are supplied, only a mock adapter exists and no live courier API is ever called. This section will describe how to switch adapters.
