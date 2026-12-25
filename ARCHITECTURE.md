# Tomato Live Architecture

## System overview

```mermaid
flowchart LR
  Client[Customer / Restaurant / Rider] --> API[Fastify API]
  API --> Auth[JWT + role checks]
  API --> PG[(PostgreSQL)]
  API --> Redis[(Redis GEO + presence TTL)]
  API --> SSE[SSE tracking hub]
  PG --> Worker[Dispatch worker + expiry sweeper]
  Worker --> Redis
  Worker --> PG
  Support[Support route] --> Tools[Read-only DB tools]
  Tools --> PG
  Support --> OpenAI[OpenAI tool calling, optional]
  API --> SSE
```

The API is a single Node.js deployment. PostgreSQL stores authoritative order and dispatch data. Redis accelerates spatial rider search and stores short-lived presence. The process-local worker claims durable dispatch jobs from PostgreSQL; the process-local SSE hub broadcasts fresh PostgreSQL snapshots to connected clients on the same service instance.

## Request and dispatch flow

1. A customer creates an order with an `Idempotency-Key`; one transaction writes the order, event, and stored response.
2. A valid payment webhook records its event ID. A successful payment moves `PLACED` to `ACCEPTED`.
3. The restaurant moves the order to `READY`; that transaction inserts a `dispatch_jobs` row.
4. The worker claims pending jobs with `FOR UPDATE SKIP LOCKED`, selects the nearest online eligible rider, and creates an offer that expires in 30 seconds.
5. Rider acceptance locks the offer, rider, and order. It checks capacity and records one active assignment in the same transaction.
6. Offer expiry marks the offer `EXPIRED` and queues another dispatch attempt. Previously offered riders are considered again only after fresh eligible riders are exhausted.
7. Status, payment, assignment, and location changes publish tracking snapshots. Clients can also request a new snapshot through the SSE stream.

## Data model

The PostgreSQL schema contains eight tables:

| Table | Role |
|---|---|
| `actors` | Customers, restaurants, riders, and admins; rider coordinates and online state |
| `orders` | Order state, payment state, coordinates, amount/items, and lifecycle timestamps |
| `idempotency_keys` | Stored create-order response keyed by client key and actor |
| `payment_events` | Webhook event IDs and payloads for replay deduplication |
| `dispatch_jobs` | Durable pending/processing/done dispatch work |
| `dispatch_offers` | Rider offer, expiry, response, and distance data |
| `active_order_assignments` | One active rider per order; `order_id` is the primary key |
| `order_events` | Chronological order, payment, dispatch, and assignment events |

Redis keys:

- `riders:geo`: GEO index of rider IDs and latest longitude/latitude.
- `riders:last_seen`: sorted set with Unix-millisecond location timestamps.
- `rider:last_seen:<id>`: rider presence key with a 60-second TTL.

## Concurrency and timeout behavior

### How double assignment is prevented

Offer acceptance locks the offer row, then the rider row and order row with `FOR UPDATE`. The rider lock serializes capacity checks; the handler requires `active_orders < capacity`. The transaction inserts into `active_order_assignments`, where `order_id` is the primary key, before updating the order and rider counters. If a competing accept already assigned the order, the row lock/status check or primary-key constraint rejects the second assignment and the transaction rolls back.

### Rider acceptance after 30 seconds

The accept handler checks `expires_at <= NOW()` while holding the offer row lock. It updates the offer to `EXPIRED`, commits that change, then returns HTTP 409 with `OFFER_EXPIRED`. The sweeper also expires pending offers and queues another dispatch job if the order remains `READY` and unassigned.

### How frequent location writes scale

Each location ping updates Redis GEO and refreshes a rider presence key with a 60-second TTL. Nearby search filters out riders whose presence key has expired. PostgreSQL keeps the durable latest coordinates and timestamp for fallback when Redis is unavailable. A background sweep marks stale PostgreSQL rider rows offline. API requests do not run dispatch inline.

## Engineering trade-offs

- **In-process worker vs dedicated queue service:** PostgreSQL jobs keep this single-deployable service simple and durable. A process crash can leave `PROCESSING` jobs stranded because there is no stale-lock recovery worker yet; a larger deployment should add lock reclamation or a dedicated queue service.
- **SSE vs WebSockets:** Tracking is server-to-client, so SSE is simpler, works with standard HTTP, and reconnects naturally. WebSockets would be useful for bidirectional rider control but add protocol and connection-management complexity.
- **PostgreSQL `SKIP LOCKED` vs BullMQ:** `SKIP LOCKED` avoids another queue dependency and atomically claims DB-backed work. BullMQ could provide richer retries, scheduling, visibility, and horizontal worker operations if queue volume grows.
- **Free-tier hosting:** Render free instances may sleep or restart, interrupting in-process SSE clients and pausing dispatch until the service wakes. PostgreSQL jobs persist, but deployment should monitor jobs stuck in `PROCESSING`; Redis should be provisioned with TLS when hosted externally.
