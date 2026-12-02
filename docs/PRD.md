Jersey Shop Platform: Product Requirements Document (PRD)
Nov 29, 2026 · @Sumaiya Ahmed
A production e-commerce store for a jersey shop, with a full admin panel, delivered as a real ZeroBoolean client project.
Overview and goals
A production online store for a jersey shop. It has a public storefront and an admin panel that lets the shop owner run the business without a developer. The project is also a flagship showcase for ZeroBoolean, so code quality, security, and documentation are held to production standard.
• Goal 1: Customers can find the right jersey by team, league, size, and print option, and check out with a payment method they trust.
• Goal 2: The shop owner manages products, sizes, stock, orders, couriers, and promotions from one panel.
• Goal 3: The store is secure, fast on mobile networks, and ready to be cloned for the next client.
Users and roles
Role
Who
Access
Visitor
Anyone browsing without an account
Browse, search, view products, cart, guest checkout
Customer
Registered shopper (Google, or email and password login)
Everything a visitor can do, plus order history, addresses, wishlist, reviews
Admin
Shop owner
Full access, including staff accounts, settings, and payment configuration
Staff
Shop employee, created by the admin
Access set by the permission matrix below
Staff permissions use predefined roles with fixed permissions for the MVP. The admin can switch each permission on or off per staff account; there is no custom role builder in the MVP.
Permission
Admin
Order staff
Inventory staff
Manage products
Yes
No
Yes
Manage stock
Yes
No
Yes
View orders
Yes
Yes
Yes
Update orders
Yes
Yes
No
Create manual orders
Yes
Yes
No
View customer details
Yes
Yes
Limited
Manage couriers
Yes
Yes
No
Reports
Yes
Limited
Limited
Manage staff
Yes
No
No
Settings and payment configuration
Yes
No
No
Manage offers and coupons (Release 2)
Yes
No
No
Moderate reviews (Release 2)
Yes
No
No
Every permission is checked on the server for each API route, not only hidden in the interface.
Scope and phases
The MVP covers what a shop needs to take real orders safely. Features that depend on third-party access or add polish move to later releases.
Phase
Contents
Exit condition
MVP
Storefront with search, filters, sorting, and out-of-stock handling; size and colour variants with per-variant stock; guest checkout and customer login with Google or email and password; Cash on Delivery; order and payment lifecycle; stock reservation; admin products, orders, manual orders, customers, staff permissions, settings, basic reports, CSV export, and audit log; one courier integration plus manual tracking-ID entry; WhatsApp click-to-chat button; basic fraud control (phone confirmation and block list)
Test orders pass end to end on staging, and the client signs off
Release 2
Additional courier providers, custom name and number printing, coupons, admin-created offers (bundles, buy X get Y, percent off) with banners and an end countdown, product reviews with moderation, wishlist, bulk order actions, CSV product import
Client uses the admin for two weeks without support
Release 3
Email and SMS campaigns, multi-branch inventory, advanced analytics
Client requests it and the scope is signed
Later
Bangladeshi online payment gateway (provider chosen later)
Client chooses a provider and the merchant account is approved
Online payment is not in the launch scope. It is added in a later release, once the client chooses a Bangladeshi gateway and its merchant account is approved. The launch runs on Cash on Delivery only.
Out of scope for all phases unless signed separately: a multi-vendor marketplace, native mobile apps, and a warehouse management system.
Functional requirements (MVP)
ID
Area
Requirement
Priority
FR-01
Catalogue
Products by category, league, and brand; search with autocomplete; sort by newest, price low to high, price high to low, and popularity
P0
FR-02
Catalogue
Filters by team, league, size, colour, category, price, and availability; paginated listing
P0
FR-03
Catalogue
Product page with ordered image gallery, size chart, variant selector, stock status, sale and original price, and related products
P0
FR-04
Catalogue
Out-of-stock variants are shown as unavailable, with a WhatsApp enquiry option; they are not hidden
P0
FR-05
Cart
Cart kept for guests and customers; prices and stock re-checked at checkout
P0
FR-06
Checkout
Guest checkout without an account; collects name, phone, optional email, division, district, upazila or thana, address, and optional delivery instructions
P0
FR-07
Checkout
Server validates stock, prices, delivery fee, and coupons before creating the order; a repeated submit creates one order (idempotency key)
P0
FR-08
Payment
Cash on Delivery at launch; when online payment is added later, an order is marked paid only after a verified server webhook, never from the return URL
P0
FR-09
Account
Google, or email and password login (decision D-18): signing up and logging in send no email, and a forgotten password is reset with an emailed link; order history with live status; saved addresses; sessions can be revoked
P0
FR-10
Admin orders
Order list with search by order number, phone, and name; status changes; bulk status updates; printable invoices
P0
FR-11
Admin orders
Manual orders for phone and walk-in customers
P0
FR-12
Couriers
One courier at launch behind a shared interface: book shipment, save consignment ID, receive status updates; manual tracking-ID entry as fallback; a courier outage never blocks order processing
P0
FR-13
Admin products
Create, edit, duplicate, publish, unpublish, and archive (no hard delete); images with sort order and primary image; variants with SKU, price, and stock; CSV export
P0
FR-14
Inventory
Stock per variant with an inventory movement for every change; low-stock threshold; adjustments need a reason
P0
FR-15
Customers
Customer list with order history and notes; block and unblock; phone confirmation queue for risky orders
P0
FR-16
Settings
Shop profile; delivery charges by district and order value; free-delivery threshold; payment methods on or off; notification preferences; staff accounts
P0
FR-17
Reports
KPI cards (orders, revenue, pending orders, low stock); sales, top products, and stock-out reports for a date range; CSV export
P0
FR-18
Audit
Changes to price, stock, order status, refunds, discounts, and permissions are logged with actor and time; staff activity history
P0
FR-19
Storefront
WhatsApp click-to-chat button on product pages and the order confirmation page (plain wa.me link)
P0
FR-20
Storefront
Delivery, return, privacy, and terms pages
P0
P0 means required for the MVP.
Functional requirements (Release 2): offers
Added 2026-11-29 at the client's request (decisions.md D-12).
ID
Area
Requirement
Priority
FR-R2-01
Admin
Staff with the "Manage offers and coupons" permission create, edit, publish, unpublish and archive offers from the admin panel. Each offer has a title, an optional description, an optional image banner, its products, a start time and an end time
R2
FR-R2-02
Pricing
Offer types: percent off (for example 50% off, or a year-end sale), buy X get Y at a percentage off (100% = free, for example buy one get one), and bundles of 2 or 3 different listed products for a fixed price. The server applies live offers automatically in the cart, at checkout and on manual orders, and copies each line's discount and offer name into the order
R2
FR-R2-03
Storefront
Live offers show an end countdown in the announcement bar and on the homepage (each can be switched off per offer), on their own offer page with the banner and products, and as a badge on product cards and product pages
R2
FR-R2-04
Admin
A product can be in only one published offer at a time; publishing an overlapping offer on the same product is refused. Ended offers stop applying at their end time
R2
FR-R2-05
Admin
Every offer change (create, edit, publish, unpublish, archive, banner) is written to the audit log
R2
Functional requirements (Release 2): coupons
Added 2026-11-30 from the approved Release 2 defaults (decisions.md Q-16, A-102).
ID
Area
Requirement
Priority
FR-R2-06
Admin
Staff with the "Manage offers and coupons" permission create, edit and switch off coupon codes. A coupon takes a percentage (with an optional maximum) or a fixed amount off, and has a start time, an optional end time, an optional minimum order, an optional total usage limit and a per-customer limit
R2
FR-R2-07
Pricing
One coupon per order. It applies to the amount left after offers and never to the delivery fee. The server checks the code in the cart and again at checkout (dates, limits, minimum order) and copies the code and its discount into the order
R2
FR-R2-08
Admin
Per-customer limits count orders by phone number and by account; cancelled orders do not count. Every coupon change is written to the audit log
R2
Functional requirements (Release 2): CSV product import
Added 2026-11-30 (decisions.md A-103).
ID
Area
Requirement
Priority
FR-R2-09
Admin
Staff with the "Manage products" permission import products and sizes from a CSV file with the same columns as the CSV export. Products are matched by web address (slug) and sizes by SKU; new products are created as drafts
R2
FR-R2-10
Admin
An import first shows what each row would change, with every problem listed by row; it is applied only when the person confirms, and then all rows are saved or none. Imports never change the stock of existing sizes, and price changes are written to the audit log
R2
Functional requirements (Release 2): name and number printing
Added 2026-12-01 from the approved Release 2 defaults (decisions.md A-105).
ID
Area
Requirement
Priority
FR-R2-11
Admin
Staff with the "Manage products" permission switch name and number printing on or off per product and set its price per item (the same for a name, a number or both), the longest name (1 to 20 characters, default 12) and the highest number (0 to 99, default 99). Printing setting changes are written to the audit log
R2
FR-R2-12
Storefront
On a product with printing, the shopper may add a name, a number or both to the chosen size, with a live preview. Each print is its own cart line; the server checks the print against the product's limits when it is added and again at checkout, and adds the printing price per item. Offers never discount the printing price; a coupon applies to the amount after offers, printing included
R2
FR-R2-13
Orders
The order copies the print and its price into the line. The print shows on the cart, checkout, order confirmation, tracking, account orders, the confirmation email, the admin order (with a "print before packing" list) and the invoice. Staff can add prints to manual orders. Printed items can be returned only when faulty: staff must mark the return as faulty and say what is wrong
R2
Functional requirements (Release 2): wishlist
Added 2026-12-01 from the Release 2 plan (decisions.md A-106).
ID
Area
Requirement
Priority
FR-R2-14
Storefront
Signed-in customers save a product to their wishlist, or remove it, with a heart on product cards and the product page. Signed-out shoppers who tap a heart are asked to log in and come back to the same page. A customer can keep up to 100 saved products; only published products can be saved
R2
FR-R2-15
Account
The wishlist page lists saved products, newest first, with the current price, offer and stock of each. Sold-out products stay on the list with the WhatsApp restock question; products the shop takes off the store stay until the customer removes them, marked as no longer sold
R2
FR-R2-16
Account
Each saved product shows "Back in stock" with the sizes that went from sold out to in stock after it was saved, for 14 days and while the size can still be bought. This is shown on the page only; no email or SMS is sent
R2
Functional requirements (Release 2): reviews
Added 2026-12-02 from the Release 2 plan and Sumaiya's decision on homepage reviews (decisions.md A-107, D-16).
ID
Area
Requirement
Priority
FR-R2-17
Storefront
A signed-in customer with a delivered order containing a product may write one review of it: 1 to 5 stars and 10 to 1,000 characters of text. They may change or delete it; a changed review waits for approval again
R2
FR-R2-18
Admin
No review is public until staff with the "Moderate reviews" permission approve it. Staff can approve, reject (with an optional staff-only note) or unpublish a review, and every change is written to the audit log
R2
FR-R2-19
Storefront
The product page shows the average rating and number of approved reviews near the name, and a reviews section with the count for each star and the approved reviews, newest first, a few at a time
R2
FR-R2-20
Storefront
A review shows the reviewer's first name and last initial, taken from the name on their delivered order, a "Verified buyer" label and the date. Email addresses and phone numbers are never shown
R2
FR-R2-21
Storefront
Staff can feature approved reviews on the homepage. The homepage shows up to six featured reviews, newest pick first, each linking to its jersey; the section is hidden when none are featured. Rejecting or unpublishing a review takes it off the homepage
R2
Functional requirements (Release 2): bulk order actions
Added 2026-12-02 from the Release 2 plan (decisions.md A-108). Bulk status changes already exist (FR-10).
ID
Area
Requirement
Priority
FR-R2-22
Admin
Staff who can view orders can select orders on the order list (one at a time or all on the page, up to 100) and open one printable page with an invoice for each, every invoice starting on a new sheet
R2
FR-R2-23
Admin
Staff who can change orders and manage couriers can book the selected orders (up to 50) with one courier in one step. Each order is booked on its own; the result names every order that was not booked and why, and orders the courier did not answer for are queued for retry as with a single booking
R2
FR-R2-24
Admin
Staff who can view orders can download the selected orders (up to 100) as a CSV file that opens in Excel with Bangla intact. Phone, email and address columns are empty for staff without full customer access, and each download is written to the audit log
R2
Functional requirements (Release 2): more couriers and two-step sign-in
Added 2026-12-02 from the Release 2 plan (default 7: required for the admin, optional for staff) and Sumaiya's courier decision (decisions.md A-109, A-110, D-12, D-17).
ID
Area
Requirement
Priority
FR-R2-25
Admin
Pathao, Steadfast and RedX are listed in the admin with their connection state. A courier can be booked only once its API keys are set on the server; until then it shows as "Not connected yet". Pathao and RedX API connections are added at go-live
R2
FR-R2-26
Admin
Staff can turn on two-step sign-in with an authenticator app: scan a QR code (or type the key), confirm with the first code, and get ten one-time backup codes shown once. After that, sign-in asks for the 6-digit code or a backup code after the password; a code cannot be used twice
R2
FR-R2-27
Admin
Two-step sign-in is required for the admin account: until it is set up, the admin can only reach the set-up page. Staff may switch it on or off themselves; the admin cannot switch it off. Turning it on signs the account out of its other devices
R2
FR-R2-28
Admin
Staff can make new backup codes with an app code (the old ones stop working). An admin can reset another person's two-step sign-in after a lost phone, which signs them out everywhere; nobody can reset their own in the admin, and a server command covers an admin who lost both phone and backup codes
R2
FR-R2-29
Admin
Turning two-step sign-in on or off, new backup codes, resets and sign-ins (with whether an app or backup code was used) are written to the audit log. Secrets are stored encrypted and backup codes only as keyed hashes
R2
Order and payment lifecycle
Order status and payment status are two independent state machines. Neither field is derived from the other.
• Order status: PENDING → CONFIRMED → PROCESSING → SHIPPED → DELIVERED. Exception states: CANCELLED, RETURNED, FAILED, ON_HOLD.
• Payment status: UNPAID → PAID. Other states: PENDING, FAILED, REFUNDED, PARTIALLY_REFUNDED.
• A COD order can be confirmed while its payment is UNPAID. It becomes PAID when delivery is confirmed and cash is received, which records a PaymentTransaction.
• An online order stays unpaid until a verified webhook arrives. A customer returning from the gateway does not mark the order paid.
• An order can have several payment attempts. Each attempt is its own PaymentTransaction; a failed attempt never overwrites a successful one.
• Cancelling an order and refunding a payment are separate operations. A refund is a Refund record linked to a PaymentTransaction.
Inventory rules
• Stock is tracked per variant (SKU), for example Argentina Home, size M, blue.
• Stock can never go below zero. The database enforces this, not only the application.
• Checkout validates stock on the server.
• Reservation is atomic (a single conditional update), so two simultaneous checkouts cannot sell the last jersey twice.
• Online orders hold a reservation for a configured window (for example 15 minutes) and release it if payment is not completed.
• COD stock is reserved when the order is confirmed, or at creation if the shop chooses that policy (open question).
• Cancelled or expired orders release their reserved stock.
• Returned stock is not sellable until an admin confirms its condition.
• Every change creates an InventoryMovement with quantity, reason, and actor.
Guest checkout
• A guest can order without an account.
• Phone number is the primary contact for Bangladesh orders. Email is optional for guests.
• The order stores its own customer snapshot (name, phone, email, address). It never depends on live User or Address rows, because guests have no account and customers may edit addresses later.
• Guests look up an order with the order number and phone number, or with a secure link sent in the confirmation message. Order IDs are never predictable.
Integrations
System
Purpose
Status
Cash on Delivery
Launch payment method
Built in-house; no provider
Bangladeshi online gateway (later)
Card and mobile wallet payments
Not in launch scope. Provider chosen later. The payment interface is designed now so a gateway can be added without changing order code.
Courier (one at launch)
Booking, consignment ID, and status updates
First of Pathao, Steadfast, or RedX with verified API access and a sandbox. Others follow in Release 2 behind the same interface. Manual tracking-ID entry is the fallback.
Google login
Customer and admin login
OAuth 2.0; consent screen and quotas to be checked before launch
Resend
Order confirmations and password reset links
Free plan allows 100 emails a day; a paid plan is likely at launch volume
WhatsApp
Click-to-chat order button
Plain wa.me link; no WhatsApp Business API in the MVP
Every integration has a sandbox switch in the admin settings. Every webhook is verified by signature, stored as a WebhookEvent, and processed idempotently, so a retried callback never changes an order twice. A payment or courier outage queues the work and never stops the shop from taking orders.
Technical stack and architecture
• Front end: Next.js with React, Tailwind CSS, shadcn/ui components, and Framer Motion for transitions.
• API: Node.js with Express, TypeScript, and input validation on every route.
• Data: PostgreSQL for orders, products, and users, with Prisma as the ORM; Redis for carts, sessions, and rate limits.
• Auth: Google OAuth or email and password for customers (D-18); a separate admin login with shorter sessions.
• Email and jobs: Resend for transactional email; a background worker for courier sync and webhook retries.
• Hosting: deployed with Coolify (decision D-13), without Docker files in the repositories; the machine it runs on is still to be chosen.
The front end never touches the database directly. Every change goes through the API, so the rules live in one place.
Non-functional requirements
• Authentication and sessions: short-lived access tokens with rotating refresh tokens stored as records, so sessions can be revoked. Sessions expire after inactivity. Admin sessions expire sooner.
• CSRF protection on every cookie-authenticated request; SameSite cookies; HTTPS only.
• Passwords and reset tokens: passwords are hashed with a modern algorithm; reset tokens are single-use and expire within 30 minutes.
• Authorisation: the server checks permissions on every route. Refunds, discounts, price changes, and stock adjustments require the matching permission and are audit-logged.
• Pricing: the server calculates all prices, discounts, and delivery fees. The client never sends a trusted price.
• Uploads: images are checked for type and size, re-encoded, and resized. Maximum file size is set in settings.
• Privacy: logs never contain phone numbers, addresses, or payment data. Data deletion and export requests are handled by a documented manual process in the MVP.
• Admin 2FA is recommended for Release 2; it is not required for the MVP. Built in Release 2 (FR-R2-26 to 29): required for the admin, optional for staff.
• Rate limits on login, sign-up, password reset requests, two-step codes, checkout, and lead forms.
• Secrets in environment variables; dependency audit in CI.
• Performance: Lighthouse performance score of 85 or higher on mobile for home, category, and product pages, measured on staging before launch. Product images served in modern formats at the right size.
• Reliability: daily database backups kept 14 days, with a restore test each quarter. Order creation and webhook handling are idempotent.
• SEO: server-rendered product pages, unique titles and descriptions, product structured data, sitemap, and clean product URLs.
• Accessibility: WCAG 2.1 AA for contrast, keyboard use, and form labels, including the size selector.
• Observability: error tracking, request logs without personal data, and an uptime check.
• Maintainability: TypeScript throughout; automated tests for checkout, price calculation, stock reservation, and order and payment status changes; a README and environment template so the project can be cloned for the next client.
Data model
Entity
Key fields
Relations and notes
User
id, name, email, google_id, role, created_at
Customers and staff; has many Sessions, Addresses, Orders
Session
id, user_id, refresh_token_hash, expires_at, revoked_at
Enables revocation
PasswordReset
id, user_id, token_hash, expires_at, used_at
Single-use tokens
TwoFactorRecoveryCode
id, user_id, code_hash, used_at
Release 2 (FR-R2-26 to 29): one-time backup codes; User also gains an encrypted TOTP secret, enabled_at and last_step
StaffLoginChallenge
id, user_id, token_hash, attempts, expires_at, used_at
Release 2: the single-use step between password and code
StaffPermission
id, user_id, permission, granted_by, granted_at
One row per permission per staff account
Address
id, user_id, division, district, upazila, line, phone
Copied into the order at checkout
Category
id, name, slug, parent_id
Hierarchy allowed for reuse
Product
id, name, slug, description, category_id, league, brand, status (draft, published, archived), sale_price, original_price
Archived, never hard-deleted
ProductImage
id, product_id, url, alt_text, sort_order, is_primary
Ordered gallery
ProductVariant
id, product_id, size, colour, sku (unique), price, stock_qty (never below zero)
Stock is per variant
Cart and CartItem
cart id, user_id or guest_token, updated_at; variant_id, qty
Kept for guests and customers
StockReservation
id, variant_id, order_id, qty, expires_at, status
Atomic; released on cancel or expiry
InventoryMovement
id, variant_id, qty_change, reason, actor_id, order_id, created_at
Every stock change, including returns and damage
Order
id, order_number, user_id (nullable), customer snapshot (name, phone, email, address fields, delivery instructions), order_status, subtotal, delivery_fee, discount, total, placed_at
Snapshot never depends on live User or Address rows
OrderItem
id, order_id, variant_id, product_name, sku, size, colour, unit_price, discount, qty, print_text (nullable), print_name (nullable), print_number (nullable), print_fee, line_total
Copies purchase-time data
OrderStatusEvent
id, order_id, from_status, to_status, actor_id, created_at
Append-only timeline
PaymentTransaction
id, order_id, method, gateway_reference, amount, status, created_at
One order can have several attempts
WebhookEvent
id, provider, external_event_id (unique), payload_hash, processed_at
Idempotency for gateway and courier callbacks
Refund
id, payment_transaction_id, amount, reason, gateway_reference, actor_id
Separate from cancellation
Shipment
id, order_id, courier, consignment_id, booking_status, tracking_status, booked_at
Manual entry allowed as fallback
Coupon and CouponUsage
coupon: code, percent_off or amount_off, max_discount, min_order, starts_at, ends_at, limits; usage: coupon_id, order_id, user_id or guest snapshot
Usage limits enforced per customer
Offer and OfferProduct (Release 2)
offer: title, slug, type, rule numbers, starts_at, ends_at, status, banner, display flags; offer_product: offer_id, product_id
Discounts and the offer name are copied into OrderItem
AuditLog
id, actor_id, entity, entity_id, change, created_at
Append-only; written on every admin change
Review (Release 2)
id, product_id, user_id, rating, body, author_name, status, featured, staff_note, moderated_at, moderated_by
Moderated before publishing; one per customer and product; only approved reviews can be featured
Money is stored as integers in the smallest unit (paisa). Prices and discounts are copied into OrderItem at purchase time, so later changes never alter past orders. Deleting a product is an archive, so order history stays complete.
Milestones
Each gate is a written sign-off. Calendar dates are set once the scope is signed and the client confirms its content deadline.
Risks and mitigations
Risk
Likelihood
Impact
Mitigation
Client content (photos, sizes, prices) arrives late
High
High
Content deadline in the signed scope; launch with a sample catalogue of 30 products if needed
Client expects online payment at launch
High
High
Confirm the COD-only launch in the signed scope; the gateway is added in a later release
Courier API access or sandbox unavailable
Medium
Medium
Launch with one courier or manual booking and tracking-ID entry; the shared interface keeps the next courier small
Fake or repeated orders
Medium
Medium
Risk score per order, phone confirmation queue, block list in the admin panel
Stock out of sync between admin and store
Medium
High
Atomic reservations with database limits; inventory movements for every change; nightly reconciliation report
Duplicate orders from double submit or webhook retry
Medium
High
Idempotency keys on checkout; WebhookEvent deduplication
Google login or email delivery fails at launch
Low
High
Monitor sign-in errors; email and password login as fallback; watch the Resend daily limit
Scope creep from custom print requests
High
Medium
Release 2 scope signed separately; change requests need a written estimate
Budget pressure on a larger MVP
Medium
High
Reduced MVP scope above; each Release 2 item is priced separately
