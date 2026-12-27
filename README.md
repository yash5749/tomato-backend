# Tomato Live — order dispatch and live tracking backend

A TypeScript/Fastify backend for order lifecycle management, asynchronous rider dispatch, live location tracking, signed payment webhooks, and grounded customer support.

## Stack

- **API:** Node.js 22+, TypeScript, Fastify 5, JWT, Zod validation, Swagger/OpenAPI.
- **System of record:** PostgreSQL 16. Orders, payment events, rider capacity, offers, and audit events live in PostgreSQL.
- **Dispatch and realtime:** Redis 7, Redis GEO, BullMQ workers, Redis Pub/Sub, Server-Sent Events (SSE).
- **Concurrency:** PostgreSQL transaction locks and a partial unique index. Redis is the geo index and queue transport; it is not the authority for assigning riders.

## Run locally

Requirements: Node.js 22+, npm, and Docker with Compose.

```bash
git clone https://github.com/yash5749/tomato-backend.git
cd tomato-backend
cp .env.example .env
docker compose up --build -d
```

API: `http://localhost:3000`  
API and background workers run as separate containers. The API container applies migrations; the worker waits for the schema before starting.

OpenAPI UI: `http://localhost:3000/docs`

OpenAPI JSON: `http://localhost:3000/docs/json`

Health: `GET http://localhost:3000/health`  
Readiness (checks PostgreSQL and Redis): `GET http://localhost:3000/ready`

Prometheus metrics (protect from public ingress in production): `GET http://localhost:3000/metrics`

Set a unique `JWT_SECRET` in any shared or production deployment. The evaluation webhook secret is intentionally set to `whsec_aiopen_r2_test` in the supplied evaluation configuration. Do not use that fixed secret outside the evaluator.

## Environment

| Variable | Purpose | Local default |
|---|---|---|
| `DATABASE_URL` | PostgreSQL connection string | `postgres://postgres:postgres@localhost:5432/tomato_live` |
| `REDIS_URL` | Redis connection string | `redis://localhost:6379` |
| `JWT_SECRET` | JWT signing secret; minimum 32 characters | example only |
| `PAYMENT_WEBHOOK_SECRET` | HMAC secret for payment webhooks | `whsec_aiopen_r2_test` |
| `EVAL_ENABLED` | Enables the exact evaluation actor endpoint | `true` in `.env.example` |
| `DISPATCH_RADIUS_KM` | Rider search radius | `5` |
| `OFFER_TTL_SECONDS` | Rider offer deadline | `30` |
| `LOCATION_STALE_SECONDS` | Rider offline threshold | `60` |
| `LOCATION_PERSIST_INTERVAL_SECONDS` | Maximum frequency of durable rider-location snapshots per rider | `15` |
| `DB_POOL_MAX` | Maximum PostgreSQL connections per process | `20` |
| `PORT` | HTTP port | `3000` |

## Authentication and roles

Pass `Authorization: Bearer <JWT>` to protected endpoints. The JWT payload contains `sub` (user UUID) and `role` (`customer`, `restaurant`, `rider`, or `admin`). In a production environment, tokens are expected to come from your trusted identity provider and be signed with the configured `JWT_SECRET`; the eval actor endpoint is the built-in test-token mint when enabled.

- **Customer:** create orders, read their own orders, cancel before preparation reaches READY, ask support, and subscribe to their order's tracking stream.
- **Restaurant:** accept paid orders and mark them READY; can read/cancel its own orders before pickup.
- **Rider:** submit their own location, list/accept their own offers, and mark assigned orders PICKED_UP or DELIVERED.
- **Admin:** read any order and classify support delays. Admin does not bypass the legal order transition graph.

Every API error uses the shape:

```json
{
  "error": {
    "code": "CONFLICT",
    "message": "Illegal order transition: PLACED -> READY",
    "details": null,
    "requestId": "req-..."
  }
}
```

## Required evaluation hook

`POST /api/eval/actors` is available only when `EVAL_ENABLED=true`. Request and response fields are kept exactly as specified. Actor creation uses bulk SQL inserts and a Redis pipeline so large load-test setups do not perform one database round trip per actor.

Request:

```json
{
  "riders": 100,
  "restaurants": 1,
  "customers": 200,
  "near": { "lat": 28.6139, "lng": 77.209 },
  "rider_capacity": 2
}
```

Response shape:

```json
{
  "riders": [{ "id": "uuid", "token": "jwt", "capacity": 2 }],
  "restaurants": [{ "id": "uuid", "token": "jwt" }],
  "customers": [{ "id": "uuid", "token": "jwt" }]
}
```

The generated riders are initially online with their Redis GEO coordinates and latest-location hashes seeded around `near`. Production deployments should turn this endpoint off after evaluation.

## API contract and examples

### 1. Create an order

`POST /api/orders` — customer token required. `Idempotency-Key` is mandatory and scoped to the customer.

```bash
curl -X POST http://localhost:3000/api/orders \
  -H 'Authorization: Bearer CUSTOMER_JWT' \
  -H 'Idempotency-Key: order-checkout-0001' \
  -H 'Content-Type: application/json' \
  -d '{
    "restaurantId": "RESTAURANT_UUID",
    "items": [{ "name": "Paneer wrap", "quantity": 2, "unitPrice": 149.50 }],
    "deliveryAddress": { "address": "Sector 18, Noida", "lat": 28.5708, "lng": 77.3261 }
  }'
```

The server calculates the total in integer paise. A retry using the same key and same normalized payload returns the original order. Reusing a key with a different payload returns `409 CONFLICT`.

Configure a restaurant's dispatch origin through `POST /api/restaurants/:id/location` using that restaurant's token. The order begins as `PLACED` with `paymentStatus: PENDING`. The restaurant cannot accept it until a valid payment webhook succeeds.

### 2. Sign and send the payment webhook

The webhook signs the exact raw JSON bytes using:

`HMAC-SHA256(secret, "<unix timestamp>.<raw body>")`

Header format: `X-Signature: t=<unix seconds>,v1=<hex digest>`. Timestamps older than five minutes or more than five minutes in the future are rejected. Amount is expressed in rupees and compared with the order's calculated total.

For local testing:

```bash
npm run sign-payment -- <ORDER_UUID> 299.00
```

The event id is persisted under a unique key. A repeated event id returns `409` and does not run the payment side effect again. A second distinct success event for an already-paid order is acknowledged without duplicating the order event.

### 3. Restaurant state transitions

```bash
# Payment must already be PAID.
curl -X POST http://localhost:3000/api/orders/ORDER_UUID/status \
  -H 'Authorization: Bearer RESTAURANT_JWT' \
  -H 'Content-Type: application/json' -d '{"status":"ACCEPTED"}'

curl -X POST http://localhost:3000/api/orders/ORDER_UUID/status \
  -H 'Authorization: Bearer RESTAURANT_JWT' \
  -H 'Content-Type: application/json' -d '{"status":"READY"}'
```

Marking an order READY only enqueues a dispatch job. No rider search runs inside the HTTP request.

### 4. Rider location and offers

Restaurant dispatch origin is managed by `POST /api/restaurants/:id/location` using the restaurant's own token. Rider location pings are accepted at `POST /api/riders/:id/location` every five seconds. Payload accepts `lat`/`lng` (or `latitude`/`longitude`) with optional `speedMps` and `heading`.

```bash
curl -X POST http://localhost:3000/api/riders/RIDER_UUID/location \
  -H 'Authorization: Bearer RIDER_JWT' \
  -H 'Content-Type: application/json' \
  -d '{"lat":28.614,"lng":77.209,"speedMps":5.2,"heading":90}'

curl http://localhost:3000/api/riders/RIDER_UUID/offers \
  -H 'Authorization: Bearer RIDER_JWT'

curl -X POST http://localhost:3000/api/riders/RIDER_UUID/offers/OFFER_UUID/accept \
  -H 'Authorization: Bearer RIDER_JWT' -H 'Content-Type: application/json' -d '{}'
```

`GET /api/riders/:id/offers` returns exactly `{ "offers": [{ "offer_id": "...", "order_id": "..." }] }` for the authenticated rider.

An offer expires after 30 seconds. Acceptance checks the database expiry timestamp, even if the delayed expiry worker has not run yet. Therefore a late acceptance returns `409`; it cannot win a race just because the worker was delayed. After expiry, dispatch prefers the nearest available rider who has not already received an offer for that order; it cycles through the current candidate pool only after every candidate has been tried.

### 5. Rider order progression

After accepting an offer, the assigned rider advances the order:

```bash
curl -X POST http://localhost:3000/api/orders/ORDER_UUID/status \
  -H 'Authorization: Bearer RIDER_JWT' -H 'Content-Type: application/json' \
  -d '{"status":"PICKED_UP"}'

curl -X POST http://localhost:3000/api/orders/ORDER_UUID/status \
  -H 'Authorization: Bearer RIDER_JWT' -H 'Content-Type: application/json' \
  -d '{"status":"DELIVERED"}'
```

### 6. Live tracking (SSE)

`GET /api/orders/:id/track` is a Server-Sent Events stream. It sends an initial `snapshot` event, followed by `update` events for order status, rider offer decisions, and rider location/ETA updates.

```bash
curl -N http://localhost:3000/api/orders/ORDER_UUID/track \
  -H 'Authorization: Bearer CUSTOMER_JWT'
```

The browser can use `EventSource` with a fetch-based SSE client or a small authenticated streaming wrapper. Native browser `EventSource` does not set arbitrary Authorization headers; production clients should use a short-lived signed tracking token or an authenticated fetch stream. The backend currently expects the standard bearer JWT on the HTTP request.

ETA is an estimate from the latest rider ping to the customer's delivery coordinate, with a road-distance multiplier and a bounded/default speed. It is deliberately presented as an estimate, not a guaranteed arrival time.

### 7. Grounded AI support

`POST /api/support/ask` accepts `{ "orderId": "...", "question": "Where is my order?" }`. For a customer with no explicit id, it resolves the latest order belonging to that authenticated account and discloses that it did so. It calls server-side tools for the authoritative order row, latest rider location, distance/ETA, and delay classification. If no order id is supplied or found, it asks for an id or returns 404; it never infers an order or fabricates a status.

The support layer is tool-first and deterministic in this build. It does not call an external LLM or invent natural-language facts. The delay classifier returns a structured reason code such as `PAYMENT_PENDING`, `RESTAURANT_PREPARATION`, `DISPATCH_SEARCH`, or `LAST_MILE_DELIVERY` for operations review.

## Concurrency and correctness design

### Preventing double assignment

1. A READY transition enqueues a BullMQ job; workers may run concurrently and jobs may be retried.
2. `pg_advisory_xact_lock(hashtextextended(orderId, 0))` serializes all dispatch decisions for a particular order across worker processes.
3. The worker locks the order row and confirms it is READY, unassigned, and has no live pending offer.
4. A partial unique index permits at most one `PENDING` offer per order.
5. Acceptance locks the order row before the offer row, checks `expires_at > now`, and updates `orders.rider_id` only where it is still NULL.

The queue is at-least-once. Correctness does not depend on exactly-once delivery.

### Preventing rider over-capacity

Each dispatch reservation locks the selected rider row with `FOR UPDATE`, then counts (a) assigned READY/PICKED_UP orders and (b) unexpired PENDING offers. A pending offer consumes a capacity slot before the rider accepts it. Every offer reservation and every acceptance uses the same rider row as the serialization point. Two dispatch workers cannot reserve the final slot simultaneously.

### Late accept after timeout

The accept endpoint checks the offer deadline against the database record inside the transaction. An offer past its deadline is changed to EXPIRED and returns `409`, regardless of whether the expiry queue has executed. The next dispatch job is enqueued after commit.

### Location write path and offline detection

Each ping immediately updates Redis GEO (`GEOADD riders:geo`) and a latest-location hash. Steady-state pings do not synchronously query PostgreSQL or fan out one database read per assigned order; a single rider-online transition update is performed after an idle presence lease expires. A BullMQ location-persistence worker writes a coalesced snapshot to PostgreSQL at most once per rider per configured interval (15 seconds by default), using observed timestamps so older jobs cannot overwrite newer coordinates. Tracking streams consume rider-location Pub/Sub events and calculate ETA in the API process. One shared Redis subscriber connection multiplexes all SSE clients in each API instance. A distributed-lease sweeper marks riders offline after 60 seconds without a fresh Redis snapshot, removes their GEO member, expires pending offers, and triggers redispatch. No unbounded location history is written by default.

### Recovery

On worker process start, recoverable READY/unassigned orders are re-enqueued. The worker sweeper also expires overdue offers left behind by restarts. PostgreSQL remains the source of truth, so lost or duplicated queue messages do not create duplicate assignments.

## Tests and load simulation

```bash
npm test
```

The default tests cover legal state transitions, illegal state transitions, raw-body HMAC verification (including replay-window expiry), geo distance, and ETA behavior. `tests/dispatch-concurrency.test.ts` declares the external PostgreSQL/Redis integration prerequisite; run it only with disposable test services after applying the schema.

The simulator creates 200 orders and 100 moving riders, posts signed payment events, drives orders to READY, pings rider locations every five seconds, polls/accepts offers, and completes deliveries over two minutes:

```bash
npm run simulate
```

Set `API_BASE_URL`, `SIM_RIDERS`, `SIM_ORDERS`, `SIM_DURATION_SECONDS`, `SIM_LAT`, or `SIM_LNG` to change the scenario.

## Deployment (free evaluation setup)

The Render Blueprint is intentionally configured for **Free** compute only. It creates one Render web service in Singapore. Render Free does not support a separate free background-worker service, so `scripts/start-all.mjs` supervises the API and BullMQ worker as two child processes inside the same web instance. The API applies the PostgreSQL schema before starting both processes.

The two data stores are external free-tier dependencies:

1. Create a PostgreSQL project on [Neon](https://neon.com/). Use the pooled connection string (the hostname usually contains `-pooler`) and require TLS. Keep the database in Singapore when that region is available.
2. Create a Redis database on [Upstash](https://upstash.com/). Copy its TLS Redis URL (`rediss://...`), not the REST URL or REST token. Keep it in Singapore when available.
3. Create the Render Blueprint from this repository's `render.yaml`. The only Render compute resource is `tomato-backend-api` on the `free` plan.
4. After the Blueprint is approved, open the service's Environment page and set `DATABASE_URL` and `REDIS_URL` to the two provider URLs. Render generates `JWT_SECRET`. The evaluation webhook secret and `EVAL_ENABLED=true` are present for the assessment; replace/disable evaluation-only settings after the evaluator no longer needs them.
5. Wait for the deploy to become Live, then verify `/ready` and `/docs`.

**Free-tier trade-offs:** Render Free web services sleep after 15 minutes without inbound traffic and can take about one minute to wake. Render may restart them, and the combined API/worker share one small instance, so this is an evaluation deployment, not production hosting. Neon Free currently includes 1 GB storage and 100 compute-hours per project per month. Upstash Redis Free currently includes 250 MB storage and 500,000 commands per month; BullMQ polls Redis even when idle, so monitor command usage and do not run a sustained load test against the free database. Provider limits can change.

Do not commit `DATABASE_URL`, `REDIS_URL`, or any generated secret to GitHub. Keep the local Docker Compose deployment unchanged: it still runs the API and worker in separate containers.

## Known scope boundaries

- No real payment processor is integrated; the signed webhook simulates payment success.
- ETA uses straight-line distance multiplied by a road factor, not a commercial routing engine.
- Support uses deterministic server-side tools and a rules-based delay classifier; an LLM adapter can be added later without granting it authority over order state.
- No order batching or surge-pricing policy is implemented in this baseline.


## Scaling architecture and capacity assumptions

This is a modular monolith with separate API and worker process roles, not microservices. Both roles use the same source image and PostgreSQL/Redis dependencies. On the free Render evaluation deployment, a supervisor runs both roles in one Free web service; on a paid deployment they can be split and scaled independently.

### Process responsibilities

- **API instances:** Fastify routes, JWT validation, order lifecycle, payment webhook, rider location ingestion, and SSE connections. The Fastify rate limiter uses Redis so limits are shared across API replicas.
- **Worker instances:** BullMQ dispatch, delayed offer expiry, and coalesced location persistence. The offline/offer recovery sweeper uses a renewable Redis lease so multiple worker replicas do not all run the maintenance scan concurrently.
- **PostgreSQL:** authoritative orders, payments, offer reservations, rider capacity, and durable latest location snapshots. Row locks, advisory locks, partial unique indexes, and transaction checks enforce correctness.
- **Redis:** current rider coordinates/GEO index, queue transport, shared rate-limit state, and Pub/Sub distribution. It is not the source of truth for assignment.

### Workload arithmetic

50,000 orders/day is about 0.58 orders/second on average. A 10× busy-hour factor is about 5.8 orders/second. Location traffic is a separate workload: 1,000 active riders pinging every five seconds produce 200 pings/second; 5,000 active riders produce 1,000 pings/second. The provided k6 test can exercise the location endpoint independently.

### Load testing

1. Start the API and worker using Docker Compose.
2. Create evaluation rider actors on a disposable environment (up to 10,000 actors per request):

   ```bash
   curl -sS -X POST http://localhost:3000/api/eval/actors \
     -H 'Content-Type: application/json' \
     -d '{"riders":1000,"restaurants":1,"customers":1,"near":{"lat":28.6139,"lng":77.209},"rider_capacity":2}' \
     > /tmp/tomato-actors.json
   jq '[.riders[] | {id, token, lat:28.6139, lng:77.209}]' /tmp/tomato-actors.json > /tmp/tomato-riders.json
   ```

3. Run 1,000 rider virtual users (about 200 pings/second at a five-second interval):

   ```bash
   API_BASE_URL=http://localhost:3000 \
   RIDER_ACTORS_FILE=/tmp/tomato-riders.json \
   VUS=1000 DURATION=10m \
   k6 run scripts/load-test-locations.js
   ```

4. For 5,000 active riders, seed 5,000 actors and run `VUS=5000`. This requires a sufficiently sized load generator; the test machine can otherwise become the bottleneck.
5. In parallel, run `npm run simulate` with `SIM_ORDERS=200 SIM_RIDERS=100 SIM_DURATION_SECONDS=120` to exercise order dispatch and rider movement. This simulator is a functional race/load scenario, not a proof of 50,000 daily transactions.

The k6 thresholds (location API p95 below 250 ms, p99 below 500 ms, and request failure rate below 0.1%) are **targets**, not benchmark results. Record API p50/p95/p99, Redis latency/memory, PostgreSQL CPU/connections/lock waits, BullMQ waiting/active/failed counts, and SSE delivery delay. Run at least a 2–4 hour soak test and a 2× peak stress test before making a production-capacity claim.

### Initial deployment guidance

The free Render/Neon/Upstash configuration is only for the assessment and low-volume evaluation. A production baseline should use separately scalable API and worker services, managed Redis with persistence and adequate memory, and managed PostgreSQL with connection pooling. Set per-process `DB_POOL_MAX` so the sum of all processes stays below the database connection budget. Tune instance sizes from load-test measurements, not from daily order count alone.


## Architecture document

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the system diagram, data model, dispatch sequence, concurrency guarantees, location flow, and design trade-offs.

## Evaluation access and test actors

There are no hard-coded shared test accounts. When the evaluator needs test identities, call POST /api/eval/actors while EVAL_ENABLED=true. The response contains isolated customer, restaurant, and rider UUIDs plus signed JWTs. Use each returned token as Authorization: Bearer <token> for that actor. Do not commit generated tokens or live credentials.

Example actor setup:

~~~bash
curl -X POST "$API_BASE_URL/api/eval/actors" \
  -H 'Content-Type: application/json' \
  -d '{"riders":10,"restaurants":1,"customers":10,"near":{"lat":28.6139,"lng":77.209},"rider_capacity":2}'
~~~

## Feature status

| Feature | Status |
|---|---|
| Order lifecycle, idempotent create, role-based access | Implemented |
| Payment webhook HMAC and event idempotency | Implemented |
| Async BullMQ dispatch and offer expiry | Implemented |
| Nearest eligible rider selection and capacity reservation | Implemented |
| Five-second rider location ingestion | Implemented |
| Redis GEO, coalesced PostgreSQL snapshots and offline sweeper | Implemented |
| Authenticated SSE tracking and ETA updates | Implemented |
| Tool-first order support | Implemented |
| Frontend | Not included; API-only submission |
| Production load/soak benchmark for 50,000 orders/day | Not yet measured; see load-test guidance |

## Automated test log

The GitHub Actions run for commit 96fe2c7 completed successfully on 25 December 2026. It installed dependencies, passed the TypeScript production build, applied the PostgreSQL migration, and ran the test suite with PostgreSQL and Redis services available: **7 passed, 0 failed, 0 skipped**. The suite includes the parallel dispatch/capacity race test, geospatial/ETA tests, payment-signature tests, and order-state-machine tests.

[View the passing GitHub Actions run](https://github.com/yash5749/tomato-backend/actions/runs/51631310464).

## AI usage log

- **ChatGPT:** Used for architecture critique, scalability review, code-level refactoring suggestions, TypeScript/CI debugging, and documentation review.
- AI-generated suggestions were incorporated only after reviewing the relevant source and validating them with the TypeScript build and automated tests.
- The project owner remains responsible for understanding and explaining the implementation, its concurrency guarantees, and its operational trade-offs during the walkthrough.
