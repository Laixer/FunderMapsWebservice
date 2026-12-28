# CLAUDE.md

## Project Overview

FunderMaps Webservice is a standalone, mission-critical product API serving analysis and statistics data for Dutch buildings. It replaces the C# `FunderMaps.Webservice` with a minimal Bun + Hono app.

Every request is a billable product call. Uptime and correctness are paramount.

## Common Commands

```bash
bun install          # install dependencies
bun run src/index.ts # start the server (port 8080)
bun test             # run unit tests (src/*.test.ts)
bun run typecheck    # tsc --noEmit
```

## Architecture

3 dependencies: `hono`, `postgres`, `zod`. No ORM — raw SQL via postgres.js tagged templates. Object storage goes through Bun's built-in `S3Client` (presign only, no SDK).

### Request Flow

```
Request → Extract API key (2 methods) → Validate key in DB (60s cache) → Resolve geocoder ID → Query product data → Track usage → Respond
```

### Endpoints

- `GET /v4/product/analysis/:id` — building risk analysis
- `GET /v4/product/risk/:id` — subset of `analysis` for valuation chains and dashboards (issue #985)
- `GET /v4/product/light/:id` — minimal output with a derived `overallRisk`; see `src/risk.ts` for the priority rules and the recovery-type override (issue #985)
- `GET /v4/product/facade_scan/:id` / `GET /v4/product/foundation-research/:id` — latest research outcome within 3 y / 5 y (issue Laixer/FunderMaps#1003), plus an optional `resource` (signed 1 h link to the source PDF; issue Laixer/FunderMapsApi#140 — see "Source document link")
- `GET /v4/product/statistics/:id` — neighborhood statistics (9 parallel queries)
- `GET /v4/usage` — per-tenant request count stats (daily/monthly/total)
- `DELETE /v4/watch/:id` — an organization ends the change notices for one address early (issue Laixer/FunderMapsStudio#30; API.md §9). The ONE write besides the usage record, and it goes through one database function, `application.close_watch(organization, identifier, building)` (SECURITY DEFINER, FunderMapsWorker migration `20261210_004`): this service's role may execute it and has no right on the watch tables. Never billed (no `trackerMiddleware`), no rate limit, idempotent. While the function is missing it answers 503 `watch_unavailable`. See `src/routes/watch.ts`
- `GET /v4/health` — public readiness check (issue Laixer/FunderMaps#1014): `SELECT 1` through the pool, 2 s timeout, verdict cached 5 s; 200 `{ status: "ok" }` or 503 `service_unavailable`; unauthenticated, never tracked. See `src/health.ts`
- `GET /health` — liveness for the deployment's own probes only (container-direct; the front only routes `/v4`). Dependency-free on purpose: must not fail on a DB blip

Each `/v4/product/*` route is wrapped in a `rateLimit(<trackerName>)` middleware that enforces a per-(organization, product) calendar-window limit from `application.organization_rate_limit`, shared by all of the organization's keys, counted from `application.product_tracker_count` (kept per UTC day by a trigger on `product_tracker`, so a check reads at most 31 rows). The unit is **billable events** (post-dedup `product_tracker` rows), not raw requests — same unit we bill on. Absent config row = unlimited. Overage returns 429 + `Retry-After` and emits a one-line JSON `rate_limit_exceeded` log for monitoring. See `src/rate-limit.ts` and issue #8.

### Source document link (`resource`)

The two research endpoints attach `resource: { url, expiresAt, mediaType }` — a presigned GET on `inquiry-report/<report.inquiry.document_file>` in the private bucket, valid for `DOCUMENT_LINK_TTL_SECONDS` (1 h). `src/document.ts` owns it. Rules, decided in Laixer/FunderMapsApi#140 (Yorick, 2026-09-04, "option A"):

- **Freshness = the data window.** Record served ⇒ link included. No separate document-age rule (the issue's "max 2 years" clause was overruled); never add a date filter here.
- **Omit, never null.** No document on file ⇒ the `resource` key is absent. "No document" = `document_file` NULL/empty or not a `<uuid>.<ext>` storage name — prod carries the literal placeholder `file` on ~110 legacy foundation-research rows whose upload never happened.
- Signing is local (Bun `S3Client.presign`, SigV4) — no object-storage round trip on the billable path, and existence is not verified per request.
- Config: `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` — identical names/values to FunderMapsApi. **All optional on purpose:** unset ⇒ the service boots and serves everything as before, `resource` is omitted and one `source_document_storage_not_configured` JSON line is logged per process. So a deploy without the env can never 500 a product call — but it silently under-delivers the NWWI contract; set the env before shipping.

### Authentication

API-key only. Single delivery method: `Authorization: Bearer fmsk.xxx`. Legacy `Authorization: authkey` and `?authkey=` were removed in `9485134`; `X-API-Key` in `257d98e` (see API.md).

No role checks. Key existence in either api-key table = authorized.

Auth is **dual-stack** as of `72a11e3` (Phase B.2 of the apiKey migration):
- `application.auth_key` — legacy keys hashed as SHA-256 hex.
- `auth.apikey` — Better Auth `@better-auth/api-key` plugin keys hashed as SHA-256 base64url (no padding). New keys created via the TS API's management routes land here.

`resolveKey` issues a single `UNION ALL` joining `organization_user` on both branches and returns at most one row (a plaintext only matches one table). The `source` column ("legacy" vs "ba") routes the fire-and-forget usage UPDATE to the right table. 60s in-memory cache per key (`AUTH_TTL_MS`); cache miss is the only time we hit the DB or bump usage. We deliberately don't pull in `better-auth` as a dependency on this billable surface — the BA hash format is reproduced inline (`sha256Base64Url`).

A refused request (401) leaves a `key_refused` JSON log line with the reason (`no_key`, `unknown`, `disabled`, `expired`, `no_organization`, `not_checked`) and, when the key's row still exists, the organization id and the key row's id. The caller is never told more than `missing_api_key` / `invalid_api_key`. The lookup runs only on refusals, is not awaited, and is limited to one a minute per key and 60 a minute in all; `refused` in the line counts the refusals since that key's previous line. Never put the key, a part of it or its hash in the line. See `src/refused-key.ts`.

The legacy branch dies in Phase D once `auth_key` drains (the C# Webservice was retired 2026-08-29; only customer key migration remains).

### Geocoder ID Resolution

The `:id` parameter currently supports:
- BAG building: `NL.IMBAG.PAND.{16digits}`
- Legacy BAG building: `{16digits}` with `10` at pos 4-5
- BAG address: `NL.IMBAG.NUMMERAANDUIDING.{16digits}` — resolves via `geocoder.address.external_id → building_id` (N:1, two nummeraanduidingen on the same pand return the same building)
- Legacy BAG address: `{15-16 digits}` with `20` at pos 4-5 (15-digit form is zero-padded to 16 before lookup)
- CBS neighborhood: `BU{8digits}` (10 chars total) — statistics only

CBS district (`WK*`) and CBS municipality (`GM*`) are deliberately not in `detectFormat` — the `/v4/product/statistics` endpoint is keyed by neighborhood, so adding these formats without an endpoint that consumes them would mean format-recognized inputs returning 404 from the lookup query (worse UX than the unknown-format 404 they get today). Reopen if a district/municipality-level product endpoint ships.

GFM identifiers (`gfm-*`) return 404 in v4. They were FunderMaps' own internal ids, and none is left in the tables this service reads: buildings and addresses are keyed by their BAG id, the area tables by their CBS code since the area rekey of 2026-11-24 (FunderMapsWorker#158). `detectFormat` still recognises the form, only so that such an input is refused the documented way; the lookup branches return null/404 by design.

### Error Contract

Every non-200 response is `{ code, message }` via `errorJson()` in `src/errors.ts`. `code` is a stable machine-readable string (the `ERROR_CODES` array is the canonical list; `errors.test.ts` enforces API.md sync); `message` is human-readable and free to change. Codes: `missing_api_key`/`invalid_api_key` (401), `identifier_invalid`/`address_not_found`/`building_not_found`/`not_a_building`/`no_data_available`/`neighborhood_not_found`/`route_not_found` (404), `rate_limit_exceeded` (429), `internal_server_error` (500), `service_unavailable` (503). Client-supplied ids echoed in messages go through `clampId()` (64-char cap).

The 404 split exists for issue Laixer/FunderMaps#1002 (NWWI): consumers pick the follow-up from `code` alone — resubmit corrected id (`identifier_invalid`, `address_not_found`), request a QuickScan (`no_data_available`), or nothing (`building_not_found`, `not_a_building` = ligplaats/standplaats). Resolution failures come from `resolveBuilding()`'s discriminated result; pand ids still resolve as identity with **no existence check** (happy path = one query), so when the product query misses, `classifyMissingBuildingData()` does one `geocoder.building` point-lookup to split "unknown building" / "houseboat or mobile home" / "known but no data". `geocoder.address.building_id` stores the BAG external id and can point at `NL.IMBAG.LIGPLAATS.*`/`STANDPLAATS.*` — that prefix is how `not_a_building` is detected at resolve time. Still open from #1002: 200-with-null-risk responses carry no explicit reason, and 404 misses are not tracked server-side (deliberately skipped).

### Database blips

A restart, failover or maintenance of the database makes it unreachable for seconds. That must cost a few 503s, never the process — on 2026-10-08 it cost a restart: the connection pooler that sat in front of the database at the time (PgBouncer; since 2026-12-14 the service connects to PostgreSQL directly, without a pooler) answered `FATAL 08P01 server login has been failing ... (server_login_retry)`, postgres.js rejected both the request's query (a 500) and its own un-awaited `fetchArrayTypes()` lookup, and the second, unhandled rejection made Bun exit. Three layers, all in or around `src/db-errors.ts`:

- **`fetch_types: false`** in `src/db.ts` removes that un-awaited lookup (and one round-trip per new connection). Nothing here reads or binds a Postgres array; if a query ever needs one, return `to_json(col)` rather than turning the option back on.
- **`app.onError`** answers any error `isDatabaseUnavailable()` recognises (SQLSTATE class `08`, `57P01`–`57P03`, `53300`; postgres.js `CONNECTION_*`/`CONNECT_TIMEOUT`; socket/DNS `E*` codes) with `503 service_unavailable` + `Retry-After: 10` and one `database_unavailable` JSON log line. A query error (wrong SQL, missing relation) stays a 500. Nothing is billed: handlers set the tracker only after their last query.
- **`unhandledRejection` guard**, installed only when `src/index.ts` is the entrypoint: a stray connectivity rejection is logged and the process keeps serving (the pool reconnects on its own); any other unhandled rejection still prints and exits 1.

`src/db.test.ts` pins the first layer end to end: it runs the real `src/db.ts` in a child process against a fake PgBouncer that reproduces the failover, and fails on any unhandled rejection.

### Product Tracking

After-response middleware inserts into `application.product_tracker` with 24-hour deduplication per (organization_id, product, building_id). Dedup is keyed on the resolved BAG id so that case/whitespace variants of the same identifier can't produce multiple billable rows in a 24h window. The `identifier` column preserves the raw client-supplied id for observability. Tracking failures are silently caught — never break the response.

Each row also names the API key of the request in `api_key_id`: the id of its row in `auth.apikey`, or `legacy:<id>` for one of `application.auth_key` (never the key itself; known from the key lookup, so no extra query). The key is no part of the dedup rule: when two keys of one organization ask for the same building within 24 hours there is one row, with the key that asked first. Null = not known (rows from before the column). There is no foreign key, so a removed key leaves the row as it was. While the column does not exist yet (a release ahead of the database change) rows are written without it, asked again once a minute. `src/tracker-db.test.ts` lays the rows of this version next to those of the statement before it.

A statistics request by neighbourhood id (`BU*`) has no building to be tracked under. `src/neighborhood-usage.ts` records it in a table of its own, `application.product_tracker_neighborhood`: one row per (organization_id, product, neighborhood_id) per 24 hours, the same dedup rule. It is a separate count, kept for reporting: it does not feed `application.product_tracker`, and only this module names the table. The write is started once the handler has its answer and is not awaited; a failure is caught and logged once a minute at most, while the table does not exist (a release ahead of the database change) the write is skipped for a minute at a time, and with 16 writes still under way a new one is dropped.

### Key Database Tables/Views

- `data.model_risk_static` — main analysis view. Keyed by `building_id` (BAG, e.g. `NL.IMBAG.PAND.*`). Since the area rekey (FunderMapsWorker#158) `neighborhood_id` holds the CBS `BU*` code: the rule is that the field called id holds the official code, and a second field is a temporary twin. The analysis response returns it unchanged as `neighborhoodId`; `neighborhoodCode` is the twin (same value, still a primary-key lookup of `external_id` on `geocoder.neighborhood`) and goes in the next API version. Before `external_id` is dropped from the area tables, `neighborhoodCode` must become the row's own `neighborhood_id` and `resolveNeighborhood` must look up `id`.
- `data.statistics_product_*` — 9 statistics views (all keyed by neighborhood_id or municipality_id, which are CBS codes since the area rekey)
- `application.auth_key` — legacy API keys (SHA-256 hex hash of plaintext; `key_hash` + `user_id`; `last_used` bumped fire-and-forget on cache miss)
- `auth.apikey` — Better Auth plugin API keys (SHA-256 base64url-no-padding hash; `key` + `reference_id` (=user_id); `last_request` + `request_count` bumped on cache miss)
- `application.product_tracker` — usage tracking. `building_id` stores the resolved BAG id (typed `geocoder.geocoder_id`, FK to `geocoder.building.external_id`); `identifier` preserves the raw client-supplied id; `api_key_id` names the key (see Product Tracking).
- `application.product_tracker_neighborhood` — the usage record for requests by neighbourhood id. `neighborhood_id` is the CBS code as text (no FK: CBS replaces neighbourhoods); `identifier` preserves the raw client-supplied id. This service may INSERT and SELECT.
- `geocoder.building` — keyed by `external_id`, the BAG pand id; the table has no `id` column
- `geocoder.neighborhood/district/municipality/state` — `id` is the CBS code (`BU*`, `WK*`, `GM*`, `PV*`) since the area rekey; `external_id` holds the same value (a twin, to be dropped later) and `legacy_id` the id of before

### Important: ID Formats Across Schemas

- `model_risk_static.building_id` = **BAG** external id (despite the unprefixed name). No `external_building_id` column exists.
- `model_risk_static.neighborhood_id` = CBS `BU*` code (since the area rekey, 2026-11-24).
- `statistics_product_*.neighborhood_id` = CBS `BU*` code; `municipality_id` in the two municipality views = CBS `GM*` code.
- `product_tracker.building_id` = BAG external id (FK to `geocoder.building.external_id`).
- `geocoder.building.external_id` = BAG pand id, the table's key. There is no `geocoder.building.id`.
- `geocoder.neighborhood.id` = CBS `BU*` code; `geocoder.neighborhood.external_id` = the same value.

## File Structure

```
src/
├── index.ts        # Hono app, middleware stack, error handler
├── config.ts       # DATABASE_URL + PORT (8080) + optional S3_* (source documents), Zod validated
├── db.ts           # postgres.js connection with numeric/bigint type parsers; fetch_types off (see Database blips)
├── db-errors.ts    # Database-unavailable classification: 503 mapping + unhandledRejection guard
├── errors.ts       # Non-200 { code, message } contract: ErrorCode union + errorJson/clampId helpers
├── document.ts     # `resource` on the research endpoints: presigned 1 h link to the source PDF (issue FunderMapsApi#140)
├── auth.ts         # API key middleware (Bearer only; dual-stack UNION ALL across auth_key + apikey)
├── refused-key.ts  # Log line for a 401: why, and which organization (not awaited, bounded; never the key)
├── geocoder.ts     # ID format detection + resolution functions
├── enums.ts        # Canonical enum label sets mirroring pg_enum; doc/db sync checked by enums.test.ts (issue #996)
├── rate-limit.ts   # Per-(organization, product) calendar-window rate limit middleware
├── risk.ts         # Pure overallRisk computation for /v4/product/light
├── health.ts       # Readiness probe for /v4/health: cached, timeout-bounded SELECT 1
├── tracker.ts      # After-response product tracking middleware
├── neighborhood-usage.ts  # Usage record for requests by neighbourhood id (own table; not awaited, never fails a response)
├── version.ts      # Delivery stamp on /v4/product/*: modelVersion + calculatedAt (body on 200 objects) + X-FunderMaps-Version header; 60 s cache, fail-soft (#47)
└── routes/
    ├── product.ts  # analysis/risk/light + facade_scan/foundation-research + statistics endpoints
    ├── health.ts   # GET /v4/health — 200 ok / 503 service_unavailable
    └── usage.ts    # /v4/usage endpoint
```

## Differences from C# Webservice

- Enums returned as strings (`"concrete"`) not integers (`3`)
- Statistics response uses flat arrays, not nested wrapper objects
- Construction years as integers (`1800`) not ISO timestamps
- Foundation risk as array of objects, not `percentageA/B/C/D/E` keys
- Municipality data actually works (C# had a bug with GFM→CBS resolution)
- `enforcementTerm` and `overallQuality` dropped from the analysis response
- Supports `Authorization: Bearer` for API keys (new, preferred method)
