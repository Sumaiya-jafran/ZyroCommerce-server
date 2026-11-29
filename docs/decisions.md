# Decisions, assumptions, and open questions

This log sits next to `docs/PRD.md`. The repo copy of `docs/PRD.md` is the source of truth for requirements. An identical copy of this file lives in both ZyroCommerce repositories (client and server).

## Working rules

- Any change to requirements updates `docs/PRD.md` and this file in the same commit as the code that depends on it.
- If a requirement and the code disagree, work stops and the question goes to Sumaiya Ahmed before anything changes.
- Each entry has an ID, a date, and a status (Open, Assumed, Decided, Superseded).
- "Assumed (default)" means the default proposed in the Step 1 plan, accepted when Sumaiya said to continue with the plan on 2026-11-29. Any of them can still be changed; each is reversible.

## Deviations from the PRD

| ID | Date | Deviation | Status |
|----|------|-----------|--------|
| DEV-01 | 2026-11-29 | `docs/PRD.md` was created from a copy of the PRD pasted into chat, not from an export of the source doc. No file was attached. It matches the pasted text exactly, but it cannot be confirmed byte-for-byte against the source doc. | Open: needs a source doc export to verify |
| DEV-02 | 2026-11-29 | Every table in the PRD (roles, permission matrix, phases, functional requirements, integrations, data model, risks) lost its formatting in the paste. Each cell appears on its own line. The text was kept as is, with no reformatting, to honour the "no edits" rule. | Open: replace with a clean export when available |
| DEV-03 | 2026-11-29 | The Milestones section has its intro paragraph but no milestone table. The table was not in the pasted text. | Open: needs the milestone table |
| DEV-04 | 2026-11-29 | The architecture and milestone diagrams were not in the pasted text and could not be exported. `docs/diagrams/README.md` lists them instead. | Open: needs SVG or PNG exports |
| DEV-05 | 2026-11-29 | A single trailing newline was added at the end of `docs/PRD.md` so the file ends cleanly for git. No other bytes were added or changed. | Assumed |
| DEV-06 | 2026-11-29 | League, Team and Brand are lookup tables instead of text fields on Product, so catalogue filters cannot split one team into two spellings. | Assumed (default) |
| DEV-07 | 2026-11-29 | The PRD and the build brief list Redis for carts, sessions, rate limits and reservation timers. Carts, sessions, reservation expiry and the job queue live in PostgreSQL instead; Redis holds rate limits and short-lived caches only. Reason: the Upstash Redis free tier allows 500K commands a month (upstash.com/pricing/redis, read 2026-11-29). See D-05. | Decided |
| DEV-08 | 2026-11-29 | The PRD gives a price on both Product (`sale_price`, `original_price`) and ProductVariant (`price`). Product holds the original and sale price; a variant price, when set, overrides both for that variant. See D-04. | Decided |

## Open questions

| ID | Question | PRD reference | Status |
|----|----------|---------------|--------|
| Q-01 | Is COD stock reserved when the order is confirmed or when it is created? | Inventory rules | Decided: at creation (D-03) |
| Q-02 | Hosting: VPS or a managed platform? | Technical stack | Open; needed before M9 |
| Q-03 | Which courier ships first: Pathao, Steadfast, or RedX? | Integrations, FR-12 | Open; mock adapter until chosen (A-20) |
| Q-04 | Customer email login: magic link, one-time code, or password? | Scope, NFR, Data model, Risks | Assumed (default): magic link only (A-08) |
| Q-05 | How do admin and staff log in? | Technical stack, Integrations | Assumed (default): email and password (A-09) |
| Q-06 | What does "Limited" mean in the permission matrix? | Permission matrix | Assumed (default) (A-11) |
| Q-07 | Are staff presets templates that set default toggles? | Users and roles | Assumed (default): yes (A-12) |
| Q-08 | Is coupon validation in the MVP? | Scope, FR-07 | Assumed (default): no (A-07) |
| Q-09 | Is bulk status update in the MVP? | Scope, FR-10 | Assumed (default): bulk status change only (A-18) |
| Q-10 | Are wishlist and reviews in the MVP? | Users and roles, Scope | Assumed: Release 2 |
| Q-11 | Is `print_text` only a placeholder in the MVP? | Goals, Scope, Data model | Assumed (default): placeholder fields, no UI |
| Q-12 | Where is an order's payment status stored? | Order and payment lifecycle | Assumed (default): `paymentStatus` column on Order, changed only by the payment state machine |
| Q-13 | May missing fields and entities be added? | FR-07, FR-15, FR-16, FR-14 | Assumed (default): yes, per the Step 1 schema draft |
| Q-14 | Is phone stored on the user? | Data model | Assumed: optional `phone` on User |
| Q-15 | Which store is authoritative for session revocation? | NFR, Technical stack | Decided: PostgreSQL `Session` table (D-05) |
| Q-16 | Are fixed-amount coupons needed? | Data model | Open; Release 2 |
| Q-17 | Allowed order and payment transitions; meaning of `FAILED` | Order and payment lifecycle | Assumed (default): Step 1 transition tables; `FAILED` = delivery attempt failed (A-13) |
| Q-18 | Public order number format | Guest checkout | Assumed (default): `ZC-` plus 8 random Crockford base32 characters |
| Q-19 | Link to the source doc; milestone table and diagram exports | Milestones, diagrams | Open |
| Q-20 | Session lengths, inactivity timeouts, upload size default | NFR | Assumed (default) (A-10) |
| Q-21 | Who can record refunds? The matrix has no row for it. | NFR Authorisation | Assumed (default): `REFUNDS_MANAGE`, admin only by default |
| Q-22 | Product price or variant price? | Data model | Decided (D-04) |
| Q-23 | Carts, sessions, timers and jobs in Postgres instead of Redis? | Technical stack | Decided (D-05) |
| Q-24 | Delivery fee rules and amounts | FR-16 | Decided: 80 Taka Dhaka district, 130 Taka elsewhere, editable in admin (D-06) |
| Q-25 | Minimum and maximum order quantities | PRD silent | Assumed (default) (A-16) |
| Q-26 | Return window | FR-20 | Assumed (default): 7 days after delivery, a setting; policy text needed from the client |
| Q-27 | Production image storage | NFR Uploads | Assumed (default): S3-compatible bucket behind an interface; local disk in dev |
| Q-28 | Source for the division, district and upazila list | FR-06 | Decided: BBS data via nuhil/bangladesh-geocode (D-07) |
| Q-29 | Is `docker compose up` in the server repo the one command? | Build brief | Assumed (default): yes |
| Q-30 | Is email required for guest checkout? | FR-06, Guest checkout | Assumed (default): optional (A-14) |
| Q-31 | Risk score rules and queue threshold | FR-15, Risks | Assumed (default) (A-17) |
| Q-32 | When does an unconfirmed COD order release its stock? | Inventory rules | Assumed (default): auto-cancel after 48 hours, configurable (A-19) |
| Q-33 | Storefront language | PRD silent | Assumed (default): English only for MVP |
| Q-34 | Error tracking and uptime vendor | NFR Observability | Open; interface with a no-op adapter until chosen |
| Q-35 | Which permission covers customer notes and blocking? The matrix only has "View customer details". | FR-15, permission matrix | Assumed (default): notes need full customer access; block and unblock need full customer access and Update orders (A-64) |
| Q-36 | Do walk-in orders need delivery, or are they collected in the shop? | FR-11 | Assumed (default): manual orders (phone and walk-in) are delivered and pay the normal delivery fee; in-shop pickup is not in the MVP (A-66) |

## Assumptions

These hold until Sumaiya confirms or changes them. Each one is recorded here so it can be reversed.

| ID | Date | Assumption | Status |
|----|------|------------|--------|
| A-01 | 2026-11-29 | The MVP launches with Cash on Delivery only. The payment interface is built so a gateway can be added later, but no gateway code is written. | Assumed (stated in PRD) |
| A-02 | 2026-11-29 | Only P0 functional requirements (FR-01 to FR-20) are built for the MVP. Release 2 and later items are not built until their scope is signed. | Assumed (stated in PRD) |
| A-03 | 2026-11-29 | Where the PRD lists a feature in both the MVP and Release 2 (Q-08 to Q-11), no work starts on it until the question is answered. | Superseded by A-07, A-18 and Q-10, Q-11 defaults |
| A-04 | 2026-11-29 | Money is stored as integers in paisa throughout the API and database, and the client never sends a trusted price. | Assumed (stated in PRD) |
| A-05 | 2026-11-29 | The client repo is the Next.js front end and the server repo is the Express API with Prisma, as the PRD's stack section describes. | Assumed |
| A-06 | 2026-11-29 | Missing schema fields from Q-13 are not added until each is confirmed. | Superseded: Q-13 default accepted |
| A-07 | 2026-11-29 | No coupons in the MVP. The pricing engine has a discount step that returns 0; `discountTotal` and `discount` fields exist as placeholders. No Coupon tables yet. | Assumed (default) |
| A-08 | 2026-11-29 | Customers log in with Google or a single-use email magic link valid for 15 minutes. Customers have no passwords. | Assumed (default) |
| A-09 | 2026-11-29 | Admin and staff log in with email and password (argon2id). Reset tokens are single-use and expire in 30 minutes. Google is not used for admin login. | Assumed (default) |
| A-10 | 2026-11-29 | Customer sessions: 15-minute access token, refresh idle timeout 30 days, absolute 90 days. Admin sessions: 5-minute access token, idle 30 minutes, absolute 12 hours. Default upload limit 5 MB, a setting. | Assumed (default) |
| A-11 | 2026-11-29 | "Limited" customer details = name and order history, no phone or address. "Limited" reports = KPI cards and stock reports, no revenue figures. | Assumed (default) |
| A-12 | 2026-11-29 | Staff presets (order staff, inventory staff) fill the permission toggles; the admin can switch any toggle per account. | Assumed (default) |
| A-13 | 2026-11-29 | Order and payment transitions follow the tables in the Step 1 plan. Order `FAILED` means a delivery attempt failed; it can go back to `SHIPPED` or on to `RETURNED`. | Assumed (default) |
| A-14 | 2026-11-29 | Email is optional for guest checkout. Without one, the secure lookup link is shown on the confirmation page only. | Assumed (default) |
| A-15 | 2026-11-29 | Delivery fees: one rule per district plus a default rule, each with an optional minimum order value, and a free-delivery threshold. Amounts come from the client. | Assumed (default) |
| A-16 | 2026-11-29 | Order quantity: minimum 1; maximum 5 per variant and 20 items per order, both settings. | Assumed (default) |
| A-17 | 2026-11-29 | Risk score adds points for a first order from a phone, a total above a set value, 3 or more orders from one phone in 24 hours, and a name or address mismatch with earlier orders. A blocked phone or email is rejected at checkout. A score of 50 or more goes to the phone-confirmation queue. | Assumed (default) |
| A-18 | 2026-11-29 | Bulk order status change is in the MVP (FR-10); other bulk order actions wait for Release 2. | Assumed (default) |
| A-19 | 2026-11-29 | PENDING or ON_HOLD COD orders not confirmed within 48 hours are cancelled automatically and release their stock. The window is a setting. | Assumed (default) |
| A-20 | 2026-11-29 | Couriers run on a mock adapter until a provider is chosen and credentials are supplied. No live courier API is called without them. | Assumed (stated in build brief) |
| A-21 | 2026-11-29 | Tooling versions (both repos): Node 22, TypeScript 5.9.3 (openapi-typescript 7.13 requires TypeScript 5, and typescript-eslint 8.74 supports below 6.1), ESLint 9.39, Express 5.3, zod 4.6, Prisma 7.10.1 with `@prisma/adapter-pg` (Prisma 8 is still a release candidate), Next.js 16.4, React 19.3, Tailwind CSS 4.3, Vitest 5.1. Exact versions are pinned in each `package.json`. | Assumed |
| A-22 | 2026-11-29 | The Prisma CLI depends on `effect` 3.20.0, which `npm audit` flags as high severity (GHSA-7589-6fvf-x4pw). The server `package.json` overrides it to 3.22.5 (same major version) so the audit passes. Remove the override when Prisma ships a fixed version. | Assumed |
| A-23 | 2026-11-29 | shadcn/ui is configured by hand (`components.json`, theme tokens, `cn`, Button copied from the official registry) because the `shadcn init` command could not reach ui.shadcn.com from the build environment. Later components can be added with `npx shadcn add`. | Assumed |
| A-24 | 2026-11-29 | Fonts are Geist, served from the `geist` npm package (local files), so builds do not download fonts from Google at build time. | Assumed |
| A-25 | 2026-11-29 | Record IDs are UUIDv7 (generated by the database), so they cannot be guessed from order counts. The public order number is separate (Q-18). | Assumed |
| A-26 | 2026-11-29 | A product's sale price can never exceed its original price; the database rejects it. | Assumed |
| A-27 | 2026-11-29 | Cash-on-delivery payments never use the `PENDING` or `FAILED` payment statuses; those are for the later online gateway. A COD order becomes `PAID` only when its status is `DELIVERED` and cash receipt is recorded. | Assumed |
| A-28 | 2026-11-29 | A parcel that comes back after a failed delivery (`FAILED` to `RETURNED`) is not a customer return, so the return window does not apply to it. Returned units always go to a quarantine count first and are sellable only after an admin restocks them. | Assumed |
| A-29 | 2026-11-29 | Status changes made by staff write an `AuditLog` entry. Changes made by the system (for example, automatic cancellation) are recorded in the order's status timeline but not in the audit log, which is reserved for people's actions. | Assumed |
| A-30 | 2026-11-29 | Full access implies the limited form: `CUSTOMERS_VIEW_FULL` includes `CUSTOMERS_VIEW_LIMITED`, and `REPORTS_FULL` includes `REPORTS_LIMITED`. A deactivated account, including an admin, has no permissions. | Assumed |
| A-31 | 2026-11-29 | Access tokens are short HMAC-SHA256-signed tokens naming a `Session` row, not third-party JWTs. The server checks that row, the account and its permissions on every request, so signing out, revoking a device, deactivating staff or removing a permission takes effect on the next request. The access cookie lives as long as the session so an expired token returns `401 ACCESS_TOKEN_EXPIRED` and the client refreshes. | Assumed |
| A-32 | 2026-11-29 | Refresh tokens rotate on every use. A token rotated less than 20 seconds ago returns `409 REFRESH_CONFLICT` (two tabs refreshing together); an older one is treated as stolen and the whole sign-in is revoked. | Assumed |
| A-33 | 2026-11-29 | CSRF: every POST, PUT, PATCH and DELETE needs the `x-csrf-token` header matching an httpOnly cookie (token from `GET /auth/csrf`), and a browser `Origin` must be in `CORS_ORIGINS`. Session cookies are httpOnly and SameSite=Strict, with `__Host-`/`__Secure-` names in production. This needs the storefront and API on the same site, for example `shop.com` and `api.shop.com` (affects Q-02). | Assumed |
| A-34 | 2026-11-29 | Sign-in and reset tokens travel in the link's URL fragment, which browsers never send to servers or logs, and the page asks the person to press a button before the token is used, so email link scanners cannot use it up. Staff and admin addresses cannot sign in to the storefront. Google sign-in links to an existing customer with the same verified email. A first email sign-in uses the part before @ as the name until the customer changes it. | Assumed |
| A-35 | 2026-11-29 | Rate limits: link requests 5 per address and 20 per IP an hour; staff sign-in 20 per IP per 15 minutes; 5 wrong passwords for one staff account lock password sign-in for 15 minutes; reset requests 3 per address and 10 per IP an hour; refresh 120 per IP a minute. If Redis is unreachable, requests are allowed and a warning is logged, so an outage never blocks sign-in. Values live in `src/modules/auth/policy.ts`. | Assumed |
| A-36 | 2026-11-29 | Google sign-in uses the authorisation code flow with PKCE, state and nonce, and requests only `openid email profile`; no Google refresh token is stored. The ID token comes straight from Google's token endpoint over TLS, so its claims (issuer, audience, expiry, nonce) are checked and the signature check is replaced by TLS, as OpenID Connect Core 1.0 section 3.1.3.7 allows. | Assumed |
| A-37 | 2026-11-29 | Staff passwords are 12 to 128 characters (argon2id, m=19 MiB, t=2, p=1). A reset signs the account out everywhere; a change signs out its other sessions. Staff sign-ins, resets and password changes are written to the audit log as staff activity history. The first admin is created with `npm run admin:create`. | Assumed |
| A-38 | 2026-11-29 | Sign-in and reset emails are sent in the background with no retry in M2. The request still answers 202 if sending fails, and the failure is logged without the address. Retries move to the Postgres job queue when it lands. | Assumed |
| A-39 | 2026-11-29 | Storefront pages that need sign-in (account, admin) load the session in the browser, not during server rendering, because the API's cookies belong to the API host. | Assumed |
| A-40 | 2026-11-29 | City corporations (12) are stored as upazila rows flagged `isCityCorporation`, with ids 10001 to 10012, so a city address picks "Dhaka North City Corporation" (or similar) where a rural one picks an upazila. Division, district and upazila rows also keep the Bangla name (`bnName`). | Assumed |
| A-41 | 2026-11-29 | The demo catalogue (`npm run db:seed -- --demo`, refused in production) uses invented teams ("Green Delta XI", "Northern Stars" and others), the invented brand "Zyro Sport" and drawn SVG jerseys, so no real club names, crests or kits are used. | Assumed |
| A-42 | 2026-11-29 | Shop listings show in-stock products before sold-out ones for every sort order. Shoppers see "In stock", "Only a few left" (3 or fewer) or "Sold out", never a stock count. | Assumed |
| A-43 | 2026-11-29 | Search matches product, team, league and brand names: a plain substring match plus a trigram similarity match (pg_trgm, threshold 0.4) so small typos still find results. Bangla search is not included (Q-33). | Assumed |
| A-44 | 2026-11-29 | The storefront needs `NEXT_PUBLIC_SITE_URL` (its public https origin) for canonical links, the sitemap and product structured data. Catalogue pages are cached for about a minute, so admin price or stock changes can take up to a minute to appear on the storefront; checkout (M4) always re-reads prices and stock. | Assumed |
| A-45 | 2026-11-29 | When a product page is opened for a slug that does not exist, the page shows "Page not found" and tells search engines not to index it, but the HTTP status is 200 rather than 404, because the page streams. This is how Next.js handles streamed pages; revisit in M9 if search console reports soft 404s. | Assumed |
| A-46 | 2026-11-29 | Carts: a guest cart is found by a random token in an httpOnly, SameSite=Strict cookie, stored only as a hash. Carts expire 30 days after the last change. When a customer signs in with a guest cart, its items are merged into the account cart, each capped at the per-variant limit. The cart always shows live prices and stock; adding more than the stock is refused without saying how many are left. | Assumed |
| A-47 | 2026-11-29 | Checkout sends the total the shopper saw. If the server's total is different (a price or delivery fee changed), no order is created and the shopper sees the new total first (409 `PRICE_CHANGED`). | Assumed |
| A-48 | 2026-11-29 | The checkout idempotency key is a UUID in the request body, kept for 24 hours. The same key and request return the first order; the same key with a different request is refused. The order tracking secret is an HMAC of the order number, so it is never stored (only its hash) and can be rebuilt for a repeated request. The link carries it in the URL fragment, and the confirmation page keeps it for that browser tab only. | Assumed |
| A-49 | 2026-11-29 | Checkout accepts Bangladeshi mobile numbers only (01, then 3 to 9, then 8 digits; with or without +880), stored as +8801XXXXXXXXX so the same phone always matches the block list, earlier orders and lookups. | Assumed |
| A-50 | 2026-11-29 | Risk points for A-17: first order from the phone 20, total at or above the high-value setting 30 (default 10,000 Taka), third order from the phone within 24 hours 50, a name or district different from all earlier orders 20. 50 or more needs a phone confirmation. A blocked phone or email gets the same message as any other refusal. | Assumed |
| A-51 | 2026-11-29 | Account order history shows orders placed while signed in. Guest orders with the same phone are not linked automatically, because a phone number alone does not prove who is signed in. | Assumed |
| A-52 | 2026-11-29 | Customers can keep up to 10 saved addresses; each stores its upazila id plus the names. At checkout, "Save this address" is ticked by default for signed-in customers. | Assumed |
| A-53 | 2026-11-29 | Rate limits: checkout 10 per IP per 10 minutes and 5 per phone per hour; order lookup 20 per IP per 15 minutes; cart changes 120 per IP per minute. | Assumed |
| A-54 | 2026-11-29 | Not in M4: the 48-hour auto-cancel of unconfirmed COD orders (A-19), email retries, and clean-up of expired carts and idempotency keys. They run on the Postgres job worker, which lands with admin orders (M6). Until then, reserved stock stays held until staff confirm or cancel the order. | Assumed |
| A-55 | 2026-11-29 | Product photos: JPEG, PNG, WebP or AVIF up to 5 MB (setting `uploads.maxImageBytes`; the server never buffers more than 10 MB). Each is checked by decoding it, turned upright, resized to fit 1600 px without enlarging and saved as WebP (quality 82) under a random name, so the original file and its metadata (such as GPS) are never stored. Up to 12 photos per product; the first uploaded is the main one. Photo uploads are refused before the file is read unless an admin session cookie and the CSRF header are present. | Assumed |
| A-56 | 2026-11-29 | Image storage sits behind an `ImageStorage` interface. M5 ships the local-disk version (`UPLOAD_DIR`, served at `/media` with long caching; a Docker volume in compose). The S3-compatible version from Q-27's default is not built yet; it is needed before running more than one API server or on hosts without a persistent disk, and is planned for M9 unless Q-27 is answered sooner. | Assumed |
| A-57 | 2026-11-29 | A product can be published only when it has at least one photo and one active size. Products and sizes are never deleted: products are archived, sizes are turned off. Changing a published product's web address breaks old links (no redirects in the MVP). | Assumed |
| A-58 | 2026-11-29 | Duplicating a product makes a draft named "… (copy)" with the same details, photos and sizes, SKUs ending in `-COPY`, and no stock. A photo file shared by copies is deleted only when no product photo and no order snapshot still uses it. | Assumed |
| A-59 | 2026-11-29 | SKUs are upper-case letters, numbers and hyphens (2 to 64), unique across the shop. The admin form suggests one from the web address, size and colour. A size without its own low-stock level uses 3. Opening stock on a new size needs the Manage stock permission and is recorded as an `INITIAL_STOCK` movement. | Assumed |
| A-60 | 2026-11-29 | The product CSV export (FR-13) has one row per size, prices in taka, a UTF-8 byte order mark so Excel shows Bangla correctly, and cells starting with `=`, `+`, `-`, `@`, tab or carriage return prefixed with `'` so spreadsheet formulas cannot run. CSV import is not part of M5. | Assumed |
| A-61 | 2026-11-29 | Related products (FR-03): up to 4 published, in-stock products, closest first (same team, then same league, then same category, then most popular). The product page loads them after the product, and hides the section if none are found. | Assumed |
| A-62 | 2026-11-29 | The storefront optimises product photos from the API's `/media` folder and from `NEXT_PUBLIC_MEDIA_URL`. Photos served from localhost (local development and docker compose) skip the optimiser, because Next.js refuses local addresses unless `dangerouslyAllowLocalIP` is on, which we keep off. | Assumed |
| A-63 | 2026-11-29 | Staff with "View orders" but only limited customer access (inventory staff) see orders without the phone number, email, street address or upazila, and cannot search orders by phone (extends A-11). The phone check needs full customer access, because the staff member has to call. | Assumed |
| A-64 | 2026-11-29 | Customer notes need full customer access. Blocking and unblocking need full customer access and Update orders, are audited, write block-list entries for the phone (and the email if chosen), and leave open orders unchanged (Q-35). | Assumed |
| A-65 | 2026-11-29 | Phone check results: "Confirmed" records who confirmed and confirms the order; "No answer" is noted on the order and it stays in the queue (the 48-hour auto-cancel still applies); "They did not order" cancels it and releases stock. Each result is in the audit log and the order history. | Assumed |
| A-66 | 2026-11-29 | Manual orders (FR-11) are priced on the server like checkout, use an idempotency key, reserve stock at creation, skip the phone check (staff spoke to the customer) but still record the risk score, and are refused for blocked phones or emails until the customer is unblocked. Walk-in orders are delivered like phone orders (Q-36). | Assumed |
| A-67 | 2026-11-29 | Bulk status changes accept up to 100 orders; each order is checked and changed on its own, and the result lists the ones that could not move and why. | Assumed |
| A-68 | 2026-11-29 | COD cash is recorded with "Cash received" only for a delivered order; it creates the payment record for the order total and marks it paid. Refunds (Record refunds permission, Q-21) can be partial, never exceed what was paid, and record the method (cash, bKash, Nagad or bank) and a reason. Marking an order returned puts its units into the returned-stock count for inspection. | Assumed |
| A-69 | 2026-11-29 | Background work runs on the Postgres job queue (D-05): order confirmation emails are queued in the same transaction as the order and retried with growing delays (1 minute up to 6 hours, 8 tries). Stored job errors have email addresses and phone numbers removed. The worker also cancels unconfirmed COD orders after the `orders.autoCancelHours` setting (48), and deletes expired carts, idempotency keys and jobs finished more than 14 days ago. It runs as `npm run worker`, or inside the API with `RUN_WORKER_IN_API=true`. Sign-in and password emails still send directly (A-38) because their links hold secrets that must not be stored in the queue. | Assumed |
| A-70 | 2026-11-29 | The return window is the `orders.returnWindowDays` setting (default 7 days after delivery, Q-26). An order delivered longer ago cannot be marked returned. | Assumed |
| A-71 | 2026-11-29 | Booking a courier and entering a tracking id need both Update orders and Manage couriers (the PRD matrix gives Manage couriers to Owner and Manager, not Support). | Assumed |
| A-72 | 2026-11-29 | A courier can be booked for confirmed or packing orders, one live booking at a time. The cash to collect is the order total while it is unpaid. If the courier cannot be reached, the booking is queued and the worker retries it (1, 2, 4… minutes, 8 tries); after the last try it is marked failed and staff book again or enter a tracking id. | Assumed |
| A-73 | 2026-11-29 | A tracking id typed by hand (any courier) cancels queued or failed bookings and, by default, marks the order shipped. It is allowed while nothing is booked, also for shipped or failed orders. | Assumed |
| A-74 | 2026-11-29 | Courier statuses move the order with actor Courier: picked up, on the way and out for delivery bring it to Shipped; delivered to Delivered; delivery failed to Failed; returned to Returned. Missing steps are taken in order (for example Confirmed, Packing, Shipped). Orders on hold, cancelled or already further on are left for staff; the parcel still keeps the news. Delivered never marks COD paid (A-62). | Assumed |
| A-75 | 2026-11-29 | Courier webhooks (`POST /webhooks/courier/:provider`) are checked against the exact request bytes. A bad signature gets 401 and is not stored. Each event id is stored once in WebhookEvent; a repeat gets 200 and changes nothing. A processing error is recorded on the event and answered 500 so the courier retries. | Assumed |
| A-76 | 2026-11-29 | The test courier (A-20) is on outside production by default (`COURIER_MOCK`) and refuses to start in production. Staff can act out its status updates from the order page in development. The admin sandbox switch for real couriers comes with the settings work in M8. | Assumed |
| A-77 | 2026-11-29 | Customers see the courier name, tracking id and latest parcel status on their order page. A link to the courier's own tracking page is added with the real courier's adapter. | Assumed |

## Decisions

| ID | Date | Decision | Made by |
|----|------|----------|---------|
| D-01 | 2026-11-29 | `docs/PRD.md` in the repo is the source of truth for requirements. Requirement changes update `docs/PRD.md` and `docs/decisions.md` in the same commit as dependent code. | Sumaiya Ahmed |
| D-02 | 2026-11-29 | The product is named **ZyroCommerce**. It is used in code, package names, the README, UI copy and the order-number prefix (`ZC-`). `docs/PRD.md` keeps its original title, "Jersey Shop Platform", unchanged, because it must stay byte-for-byte with the source doc. Read "Jersey Shop Platform" in the PRD as ZyroCommerce. | Sumaiya Ahmed |
| D-03 | 2026-11-29 | COD stock is reserved when the order is created (answers Q-01). The policy is stored as a setting so it can be switched to "at confirmation" later. | Sumaiya Ahmed |
| D-04 | 2026-11-29 | A variant price, when set, overrides the product's original and sale price for that variant (answers Q-22). | Sumaiya Ahmed |
| D-05 | 2026-11-29 | Carts, sessions, reservation expiry and the job queue live in PostgreSQL; Redis (Upstash) is used only for rate limits and short-lived caches (answers Q-23 and Q-15). | Sumaiya Ahmed |
| D-06 | 2026-11-29 | Delivery fees start at 80 Taka for Dhaka district and 130 Taka for every other district, with no free-delivery threshold (answers Q-24; Sumaiya asked for Bangladesh rates and for the recommended option). Source: eCourier's published pricing page (https://ecourier.com.bd/pricing-information, read 2026-11-29) lists 80 Taka for inside-Dhaka standard delivery and 130 Taka for outside-Dhaka metro delivery. Pathao (a 2023 help page said 70 and 120 Taka) and Paperfly (page not reachable) could not be verified, so they were not used. Courier rates change and depend on the merchant's contract, so these are starting values only: the shop owner edits them, adds district or minimum-order rules and sets a free-delivery amount in Admin > Settings > Delivery fees, and each change is audited. | Sumaiya Ahmed (asked for the recommendation) |
| D-07 | 2026-11-29 | Bangladesh locations come from nuhil/bangladesh-geocode (commit c4b950b5, MIT licence): 8 divisions, 64 districts, 495 upazilas and 12 city corporations with Bangla names (answers Q-28). That dataset takes its names from the Bangladesh Bureau of Statistics via UN OCHA's Humanitarian Data Exchange (CC BY-IGO); attribution and licence are in `prisma/seed-data/` on the server. | Sumaiya Ahmed (asked for the recommendation) |
