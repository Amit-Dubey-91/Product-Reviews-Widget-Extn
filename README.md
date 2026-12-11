# Product Reviews Widget (Shopify React Router + Theme App Extension)

A complete, secure, and maintainable Shopify Product Reviews application built with **React Router v7**, **Prisma (SQLite)**, **Shopify App Proxy**, **Admin GraphQL Metafields**, and a **Theme App Extension** app block.

---

## Feature Overview

- **Storefront Product Reviews App Block** (`extensions/product-reviews-theme/blocks/product-reviews.liquid`):
  - Renders initial star rating and review count from Shopify product metafields (`reviews.rating`, `reviews.rating_count`) for fast first paint.
  - Fetches approved reviews asynchronously via same-origin Shopify App Proxy (`/apps/product-reviews`) with bounded pagination ("Load more").
  - Accessible, keyboard-navigable review submission form with interactive 1–5 star picker, client/server validation, honeypot spam protection, and safe DOM rendering (`textContent`, zero `innerHTML`).
  - Theme Editor settings for heading, colors, reviews per page, empty state message, and configurable proxy path.
- **Verified App Proxy Backend** (`app/routes/proxy.reviews.jsx`):
  - Authenticates every `GET` and `POST` request using `authenticate.public.appProxy(request)` (HMAC verification + offline session check).
  - Verifies product existence in the authenticated shop via Admin GraphQL before accepting submissions.
  - Persists new reviews in SQLite with `PENDING` status (never auto-published).
  - Persistent SQLite-backed rate limiting (5 submissions per 15 minutes per shop + client identifier).
- **Embedded Admin Moderation Dashboard** (`app/routes/app.reviews.jsx`):
  - Summary metrics (Total, Pending, Approved, Rejected).
  - Status filtering and pagination.
  - Approve / Reject actions with strict shop-level isolation.
  - Automatic synchronization of `reviews.rating` and `reviews.rating_count` product metafields via Admin GraphQL, plus failed-sync tracking and one-click retry.

---

## Architecture Flow

```text
Shopify Product Page
        |
Theme App Extension
        |
Shopify App Proxy
        |
Verified React Router Backend
        |
Prisma / SQLite Database
        |
Shopify Admin Moderation
        |
Admin GraphQL API
        |
Product Rating Metafields
        |
Updated Product Page
```

---

## Project Structure

```text
product-reviews-widget/
├── app/
│   ├── routes/
│   │   ├── app.jsx                    # Embedded app shell & navigation
│   │   ├── app.reviews.jsx            # Admin Review Moderation dashboard
│   │   └── proxy.reviews.jsx          # Authenticated App Proxy GET/POST API
│   ├── services/
│   │   ├── metafields.server.js       # Metafield definitions, sync & retry queue
│   │   ├── rate-limit.server.js       # Persistent SQLite rate limiter
│   │   ├── reviews.server.js          # Review queries, creation & moderation
│   │   └── validation.server.js       # Input normalization & validation
│   ├── db.server.js
│   └── shopify.server.js
├── prisma/
│   ├── schema.prisma
│   └── migrations/
├── extensions/
│   └── product-reviews-theme/
│       ├── blocks/
│       │   └── product-reviews.liquid # Storefront app block
│       ├── assets/
│       │   ├── product-reviews.css    # Scoped widget styles
│       │   └── product-reviews.js     # Vanilla JS widget & App Proxy client
│       └── shopify.extension.toml
├── tests/
│   ├── reviews.test.js                # Functional, rating, metafield & rate-limit tests
│   └── security.test.js               # Signature, XSS & proxy safety tests
├── shopify.app.toml
└── README.md
```

---

## APIs & Technologies Used

- **Framework**: React Router v7 (`@react-router/fs-routes`, `@shopify/shopify-app-react-router`)
- **Database**: SQLite + Prisma ORM (`@prisma/client` v6)
- **Shopify API**: Admin GraphQL API (`ApiVersion.July26`)
- **Admin UI**: Shopify App Bridge React + Polaris Web Components (`<s-page>`, `<s-section>`, `<s-button>`, `<s-badge>`, `<s-banner>`)
- **Storefront**: Online Store 2.0 Theme App Extension (Liquid, scoped CSS, vanilla ES6+)

---

## App Proxy & Signature Verification

### Configuration (`shopify.app.toml`)

```toml
[access_scopes]
scopes = "read_products,write_products,write_app_proxy,write_metaobjects,write_metaobject_definitions"

[app_proxy]
url = "/proxy/reviews"
prefix = "apps"
subpath = "product-reviews"
```

- **Storefront Endpoint**: `https://<store>.myshopify.com/apps/product-reviews` (or localized e.g. `/fr/apps/product-reviews`).
- **Backend Route**: `/proxy/reviews` (`app/routes/proxy.reviews.jsx`).
- **Development Tunnel vs. Storefront Proxy**: Shopify CLI (`shopify app dev`) automatically updates the app's proxy target URL to the active development tunnel because `automatically_update_urls_on_dev = true` is set. Storefront JavaScript always calls the same-origin `/apps/product-reviews` path and never calls the tunnel URL directly.

### Signature Verification

Every `GET` and `POST` request to `/proxy/reviews` calls `authenticate.public.appProxy(request)`:
1. Validates the Shopify HMAC `signature` query parameter against `SHOPIFY_API_SECRET`.
2. Rejects missing, invalid, or tampered signatures with HTTP `400`.
3. Loads the shop's offline session via `ensureValidOfflineSession`. If missing, rejects with HTTP `401`.
4. Derives `shop` exclusively from `session.shop` (never from request body or unverified headers).

---

## Database Schema

- **`Session`**: Preserved Shopify session storage model.
- **`Review`**:
  - `id` (cuid), `shop`, `productId` (normalized numeric string), `name`, `rating` (Int 1–5), `text`, `status` (`ReviewStatus`: `PENDING` | `APPROVED` | `REJECTED`, default `PENDING`), `createdAt`, `updatedAt`, `moderatedAt`.
  - Indexed on `(shop, productId, status, createdAt)`, `(shop, status, createdAt)`, `(shop, createdAt)`.
- **`RateLimitEntry`**:
  - Persistent fixed-window counter keyed by `(shop, identifier, action)`.
- **`ProductRatingSync`**:
  - Tracks per-product `(shop, productId)` aggregate (`averageRating`, `reviewCount`), `synced` boolean, `lastError`, and `lastSyncedAt` for reliable retry/resynchronization.

---

## Review Submission & Moderation Flow

1. **Submission (`POST /apps/product-reviews`)**:
   - Validates JSON content-type, payload size (≤ 16 KB), and fields (`productId`, `name` 2–80 chars, `rating` integer 1–5, `text` 10–1000 chars, empty `website` honeypot).
   - Enforces rate limit (5 attempts / 15 min).
   - Verifies `productId` exists in the authenticated shop via Admin GraphQL.
   - Saves review with `status = PENDING`. Approved count and average rating are unchanged.
2. **Moderation (`app/routes/app.reviews.jsx`)**:
   - Authenticated via `authenticate.admin(request)`.
   - Scopes all queries and mutations to `session.shop`.
   - Approving/rejecting updates `status` + `moderatedAt` in SQLite and triggers `syncProductRatingMetafields`.
3. **Metafield Synchronization (`app/services/metafields.server.js`)**:
   - Inspects existing `reviews` metafield definitions (`reviews.rating` as `rating`, `reviews.rating_count` as `number_integer`) and creates them if missing without overwriting conflicting definitions.
   - Serializes syncs per `(shop, productId)` to prevent concurrent moderation race conditions.
   - When approved count > 0: sets `reviews.rating` (`{"value":"4.5","scale_min":"1.0","scale_max":"5.0"}`) and `reviews.rating_count`.
   - When approved count = 0: sets `reviews.rating_count` to `"0"` and deletes `reviews.rating` via `metafieldsDelete`.
   - If Shopify GraphQL fails, `ProductRatingSync.synced` remains `false` and the Admin UI surfaces a **Retry sync** action.

---

## Validation & Spam Protection

- **Server-side & Client-side validation**:
  - `name`: required, 2–80 characters.
  - `rating`: required integer 1–5.
  - `text`: required, 10–1000 characters.
  - `productId`: normalized positive numeric Shopify ID.
- **Honeypot**: Hidden `website` input (`tabindex="-1"`, `aria-hidden="true"`, offscreen CSS). Non-empty values are rejected.
- **Rate Limiting**: Persistent SQLite-backed limit (5 attempts per 15 minutes per shop + identifier).
  - Prefers Shopify-signed `logged_in_customer_id`.
  - Uses forwarded IP headers (hashed with SHA-256) only when `TRUST_PROXY=true`.
  - Falls back to a conservative per-product anonymous bucket (`anon:<productId>`).
- **XSS Prevention**: Storefront JS renders all user-supplied text via `textContent` and never uses `innerHTML`.

### Known Rate-Limiting Limitations

- When `TRUST_PROXY` is not `"true"` and a shopper is not logged in (`logged_in_customer_id` absent), all anonymous submissions for the same product share a conservative `anon:<productId>` bucket. In production behind a verified reverse proxy, set `TRUST_PROXY=true` so hashed client IPs are used for per-visitor isolation.

---

## Development Setup & Installation

1. **Install dependencies & run migrations**:
   ```bash
   npm install
   npx prisma migrate deploy
   npx prisma generate
   ```
2. **Start / Restart Shopify CLI dev server** (required after updating scopes/App Proxy in `shopify.app.toml`):
   ```bash
   npm run dev
   ```
3. **Approve updated scopes**: When prompted in Shopify Admin on your development store (`plus-store-123476.myshopify.com`), approve the updated app permissions (`read_products`, `write_products`, `write_app_proxy`).
4. **Add the App Block in Theme Editor**:
   - Go to **Online Store > Themes > Customize**.
   - Navigate to a **Product** template.
   - Click **Add section** or **Add block** in a product section and select **Product Reviews** (under Apps).
   - Customize heading, colors, and reviews per page, then click **Save**.

---

## Manual Testing & Verification

1. Visit a product page on `plus-store-123476.myshopify.com` — confirm empty state `"No reviews yet. Be the first to write a review."`.
2. Click **Write a review**, fill in name, 5-star rating, review text, and submit — confirm `"Thank you for your review! It will be published after approval."` and that the review does **not** appear yet.
3. Open **Shopify Admin > Apps > product-reviews-widget > Product Reviews** — confirm the review appears as `PENDING`.
4. Click **Approve** — confirm status changes to `APPROVED` and metafields sync.
5. Reload the product page — confirm the approved review appears and average rating / count reflect `5.0 / 5 (1 review)`.
6. Run automated tests:
   ```bash
   npm test
   ```

---

## Acceptance Criteria Checklist

- [x] Prisma `Review`, `RateLimitEntry`, and `ProductRatingSync` models migrated non-destructively
- [x] `shopify.app.toml` configured with `[app_proxy]` and required scopes
- [x] Authenticated App Proxy `GET` and `POST` handlers with HMAC verification
- [x] Server-side validation, honeypot, and persistent rate limiting
- [x] Embedded Admin Review Moderation page with counts, filtering, pagination, and sync retry
- [x] Admin GraphQL product rating metafields (`reviews.rating`, `reviews.rating_count`) sync & delete on zero
- [x] Theme App Extension `product-reviews` app block with accessible UI and Theme Editor settings
- [x] Automated tests and architecture documentation
