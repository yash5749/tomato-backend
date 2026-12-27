# Tomato Live — Architecture

## 1. System overview

The backend is split into an HTTP API, an asynchronous worker, PostgreSQL, Redis/Key Value, and a realtime SSE gateway. The API handles validation, authentication, authorization, order state transitions, location ingestion, and stream setup. It does not perform rider allocation inside the request that marks an order READY.

~~~mermaid
flowchart LR
    C[Customer / Restaurant / Rider] --> API[Fastify API]
    API --> PG[(PostgreSQL<br/>system of record)]
    API --> R[(Redis / Key Value<br/>GEO, queue, PubSub)]
    API --> Q[BullMQ dispatch queue]
    Q --> W[Background worker]
    W --> PG
    W --> R
    R -->|rider location events| API
    API -->|SSE snapshot and updates| C
~~~

### Runtime responsibilities

| Component | Responsibilities |
|---|---|
| API (src/server.ts) | HTTP routes, JWT/RBAC, validation, order/payment APIs, rider ping ingestion, /health, /ready, /metrics, SSE endpoint |
| Dispatch worker (src/worker.ts) | BullMQ consumers, dispatch/expiry jobs, location persistence, startup recovery, stale-rider/offers sweeper |
| PostgreSQL | Durable order state, rider capacity and online status, dispatch offers, payment idempotency, audit events |
| Redis | Live rider GEO index, latest location snapshots, BullMQ transport, presence leases, Pub/Sub fan-out, distributed maintenance lease |
| SSE gateway | Authenticated order stream, initial snapshot, order events and rider location/ETA updates |

The same container image is used for API and worker processes. Local Docker Compose and paid deployments can use separate services. The free Render evaluation deployment runs both as child processes supervised by scripts/start-all.mjs inside one Free web service, because Render does not offer a Free background-worker service.

## 2. Main data model

~~~mermaid
erDiagram
    USERS ||--o| RIDERS : "role = rider"
    USERS ||--o{ ORDERS : customer
    USERS ||--o{ ORDERS : restaurant
    RIDERS ||--o{ ORDERS : assigned_to
    ORDERS ||--o{ DISPATCH_OFFERS : receives
    RIDERS ||--o{ DISPATCH_OFFERS : offered_to
    ORDERS ||--o{ ORDER_EVENTS : records
    ORDERS ||--o{ PAYMENT_EVENTS : paid_by

    USERS {
        uuid id PK
        text role
        text email
        float latitude
        float longitude
    }
    RIDERS {
        uuid id PK, FK
        int capacity
        boolean is_online
        float latitude
        float longitude
        float speed_mps
        float heading
        timestamptz location_updated_at
    }
    ORDERS {
        uuid id PK
        uuid customer_id FK
        uuid restaurant_id FK
        uuid rider_id FK
        text status
        text payment_status
        bigint total_cents
        text idempotency_key
        float delivery_latitude
        float delivery_longitude
        float dispatch_latitude
        float dispatch_longitude
    }
    DISPATCH_OFFERS {
        uuid id PK
        uuid order_id FK
        uuid rider_id FK
        text status
        timestamptz expires_at
    }
    PAYMENT_EVENTS {
        text id PK
        uuid order_id FK
        text event_type
        bigint amount_cents
    }
    ORDER_EVENTS {
        bigint id PK
        uuid order_id FK
        uuid actor_id FK
        text event_type
        jsonb payload
    }
~~~

Key indexes and constraints:

- UNIQUE (customer_id, idempotency_key) prevents duplicate order creation for a customer's retry.
- Partial unique index one_pending_offer_per_order permits at most one pending offer per order.
- Partial indexes bound rider-capacity and pending-offer counts to active rows.
- Rider lookup indexes support online/freshness filtering.
- Foreign keys preserve relationships among users, riders, orders, offers, payments and audit events.

## 3. Order lifecycle

~~~mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED: payment PAID and restaurant accepts
    ACCEPTED --> READY: restaurant marks food ready
    READY --> PICKED_UP: assigned rider picks up
    PICKED_UP --> DELIVERED: rider completes delivery
    PLACED --> CANCELLED: customer / restaurant
    ACCEPTED --> CANCELLED: permitted cancellation
~~~

A READY transition enqueues a dispatch job. The queue is at-least-once: retries and duplicate deliveries are expected. PostgreSQL locks and constraints, not queue delivery semantics, enforce correctness.

## 4. Dispatch and concurrency control

~~~mermaid
sequenceDiagram
    participant API as API
    participant Q as BullMQ
    participant W as Dispatch worker
    participant R as Redis GEO
    participant PG as PostgreSQL

    API->>PG: Commit order status as READY
    API->>Q: Enqueue dispatch job
    Q->>W: Deliver dispatch job
    W->>R: Search for nearest riders
    W->>PG: Find online riders with fresh locations
    W->>PG: Begin transaction and acquire order advisory lock
    W->>PG: Lock order row and verify it is READY and unassigned
    W->>PG: Check that no unexpired offer exists
    W->>PG: Lock candidate rider row
    W->>PG: Count assigned orders and pending offers
    W->>PG: Insert pending offer and order event
    W->>PG: Commit transaction
    W->>Q: Schedule offer expiry job
    W-->>API: Publish offer created event
~~~

Correctness boundaries:

1. pg_advisory_xact_lock(hashtextextended(orderId, 0)) serializes dispatch decisions for the same order across worker processes.
2. The order row is locked and rechecked inside the transaction. An order already assigned or no longer READY is not dispatched.
3. The candidate rider row is locked before counting reservations. This is the shared serialization point for different orders competing for the same rider's last slot.
4. Capacity equals assigned READY/PICKED_UP orders plus unexpired PENDING offers. A pending offer reserves capacity before acceptance.
5. The partial unique index is a final database-level guard against two pending offers for one order.
6. Acceptance locks the order and offer, checks expires_at > now() using database time, locks/rechecks the rider's online state and capacity, then performs a conditional rider_id IS NULL update.
7. Expiry and redispatch are separate jobs. A late rider acceptance is rejected even if the expiry worker is delayed.

Redis provides fast candidate discovery, but it is not the authority for rider capacity or order assignment.

## 5. Location ingestion and live tracking

~~~mermaid
sequenceDiagram
    participant Rider
    participant API
    participant R as Redis GEO / Hash / PubSub
    participant Q as BullMQ
    participant W as Location worker
    participant PG as PostgreSQL
    participant SSE as Tracking stream
    Rider->>API: POST location (every 5 seconds)
    API->>R: GEOADD + HSET latest snapshot
    API->>R: Refresh presence lease
    API->>R: Publish rider-location event
    API->>Q: Enqueue one persistence snapshot per interval
    Q->>W: Coalesced job
    W->>R: Read latest snapshot
    W->>PG: Persist latest observed coordinates
    R-->>SSE: Pub/Sub location update
    SSE-->>Rider: Customer receives SSE update + ETA
~~~

- Every ping updates Redis GEO and the latest-location hash immediately. Steady-state pings avoid synchronous PostgreSQL writes.
- A Redis presence lease is refreshed with each ping. The first ping after lease expiry records the rider's online transition durably.
- BullMQ coalesces durable snapshots to at most one scheduled persistence job per rider per configured interval (15 seconds by default).
- A worker writes only a newer observed timestamp; an older delayed job cannot overwrite a newer database coordinate.
- The sweeper marks riders offline after the freshness threshold, removes their GEO entry, expires pending offers and redispatches affected orders.
- The API uses one shared Redis Pub/Sub subscriber per process and multiplexes messages to connected SSE clients. It does not allocate one Redis connection per stream.
- The stream sends an initial snapshot, then order and location events. ETA is recalculated from the latest coordinates and a bounded speed estimate.

## 6. Key trade-offs

| Choice | Why | Cost / limitation |
|---|---|---|
| PostgreSQL as source of truth | Transactional locks and durable constraints protect assignment and capacity | Contended rider rows serialize reservations for the same rider |
| Redis GEO as live read model | Fast nearest-rider lookup from 5-second pings | GEO state is volatile; worker startup rebuilds it from fresh durable rows |
| BullMQ (at-least-once) | HTTP latency is independent from dispatch work; retryable delayed expiry jobs | Workers must be idempotent and recover missed jobs |
| 15-second coalesced location persistence | Limits write amplification at high ping volume | PostgreSQL's location snapshot can lag the latest Redis point by up to an interval |
| SSE for tracking | One-way updates fit customer tracking and work over ordinary HTTP | Native browser EventSource cannot set a custom Authorization header; clients need an authenticated fetch stream or short-lived signed token |
| One deployable image, two process roles | Simple deployment with clear API/worker separation | API and worker still need independent resource sizing and health monitoring |
| Deterministic tool-first support | Does not fabricate order state or ETA | Less conversational than an external LLM-backed support layer |

## 7. Operational assumptions and limits

- Default location freshness is 60 seconds; default location persistence interval is 15 seconds.
- Offer TTL is 30 seconds; dispatch radius defaults to 5 km.
- Queue delivery is at-least-once. Correctness does not depend on exactly-once delivery.
- The evaluation actor endpoint is optional and controlled by EVAL_ENABLED; production operators should disable it after evaluation if the evaluator no longer needs it.
- /metrics is intended for a trusted metrics collector and should not be exposed to untrusted public consumers in a hardened production setup.
- Passing correctness tests does not prove the stated 50,000-orders/day capacity. Validate sustained ping rates, active SSE connections, DB lock waits, Redis memory/latency and queue depth using the included k6 script and simulator before claiming a capacity figure.
