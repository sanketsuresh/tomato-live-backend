# Tomato Live Dispatch Backend

A modular Node.js + TypeScript + Fastify backend for food ordering, payments, rider dispatch, and live order tracking. It is a single deployable service backed by PostgreSQL and Redis.

## Architecture at a glance

- Fastify exposes REST endpoints, Swagger UI, and an SSE tracking stream.
- PostgreSQL is the durable source for actors, orders, payment events, dispatch offers/jobs, assignments, idempotency records, and order events.
- Redis GEO provides fast nearby-rider lookup. Rider presence keys expire after 60 seconds; PostgreSQL supplies a fallback when Redis is unavailable.
- An in-process background worker claims `dispatch_jobs` with PostgreSQL `SKIP LOCKED`, creates 30-second offers, and sweeps expired offers.
- Support uses read-only PostgreSQL tools. With `OPENAI_API_KEY`, the route uses OpenAI tool calling; without it, a deterministic grounded response is composed from the same DB tool results.

## Tech stack

Node.js, TypeScript, Fastify 5, PostgreSQL (`pg`), Redis (`ioredis`), Zod, JWT, Vitest, and the OpenAI SDK (optional at runtime).

## Local setup

1. Use Node.js 20 or newer and start PostgreSQL and Redis.
2. Copy `.env.example` to `.env` and set a unique `JWT_SECRET` and `PAYMENT_WEBHOOK_SECRET`. Keep `.env` local; it is ignored by Git.
3. Install dependencies and initialize the database:

   ```sh
   npm ci
   npm run migrate
   ```

4. Start the API and background dispatch worker:

   ```sh
   npm run dev
   ```

5. Open `http://localhost:3000/` or `/docs` for Swagger UI. The root redirects to `/docs`.

## Environment variables

| Variable | Purpose | Example/default |
|---|---|---|
| `PORT` | HTTP port | `3000` |
| `DATABASE_URL` | PostgreSQL connection string | local URL in `.env.example` |
| `REDIS_URL` | Redis URL; `rediss://` is supported by ioredis | local URL in `.env.example` |
| `JWT_SECRET` | JWT signing secret; required | set privately in `.env` |
| `PAYMENT_WEBHOOK_SECRET` | Webhook HMAC secret; required | set privately in `.env` |
| `ENABLE_EVAL_ACTORS` | Enable test actor hook | `true` in `.env.example` |
| `OPENAI_API_KEY` | Optional key for support tool calling | blank by default |
| `OPENAI_MODEL` | Model used by support tool calling | `gpt-4o-mini` |

See [.env.example](.env.example) for the full template. Do not put real credentials in tracked files.

## API endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| `POST` | `/api/auth/register` | Register a customer, restaurant, or rider and receive a JWT |
| `POST` | `/api/auth/login` | Log in and receive a JWT |
| `POST` | `/api/orders` | Create an order; requires `Idempotency-Key` |
| `GET` | `/api/orders/:id` | Read an authorized order |
| `POST` | `/api/orders/:id/status` | Advance or cancel an order through the state machine |
| `GET` | `/api/orders/:id/track` | SSE tracking stream (`event: tracking`) |
| `POST` | `/api/riders/:id/location` | Update rider coordinates and presence |
| `GET` | `/api/riders/:id/offers` | List pending, unexpired dispatch offers |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Atomically accept an offer |
| `POST` | `/api/payments/webhook` | Receive an HMAC-SHA256 signed payment event |
| `POST` | `/api/support/ask` | Ask a read-only, order-grounded support question |
| `GET` | `/api/metrics/ops` | Read live dispatch and demand/supply metrics |
| `GET` | `/live` | Interactive live dispatch demo console |
| `POST` | `/api/demo/pay` | Eval-only helper that signs a demo payment and calls the real webhook path |
| `POST` | `/api/eval/actors` | Create test riders, restaurants, and customers when enabled |
| `GET` | `/health` | Health check |
| `GET` | `/docs` | Swagger UI and OpenAPI document |

SSE clients can use `Authorization: Bearer <token>`. `?token=<jwt>` is also accepted for browser `EventSource` convenience. Access is limited to the order customer, restaurant, assigned rider, or admin.

### Test actors and JWTs

For manual testing, register accounts through `/api/auth/register` and use the returned `token` as a Bearer JWT. With `ENABLE_EVAL_ACTORS=true`, `/api/eval/actors` creates test actors and returns their tokens. The endpoint is intended for evaluation and should be disabled when it is not needed.

### Payment webhook signature

The signature header is `X-Signature: t=<unix-seconds>,v1=<hex>`. The HMAC-SHA256 input is `${t}.${rawRequestBody}` and the key is `PAYMENT_WEBHOOK_SECRET`. The timestamp must be within 300 seconds.

## Feature status

| Area | Status |
|---|---|
| M1 Auth, role checks, validation, and consistent errors | Implemented |
| M2 Orders, idempotency, and order state machine | Implemented |
| M3 Redis GEO locations and stale-rider exclusion | Implemented |
| M4 Async dispatch queue, offer timeout, and atomic acceptance | Implemented |
| M5 SSE live tracking and dynamic ETA | Implemented |
| M6 Signed, replay-safe payment webhook | Implemented |
| M7 Grounded support tools and delay classification | Implemented; OpenAI tool calling when `OPENAI_API_KEY` is set, deterministic read-only tool fallback otherwise |
| G1 Core tests and opt-in dispatch race tests | Implemented; real DB tests require `RUN_INTEGRATION_TESTS=true` and a migrated test database |
| G2 Load simulator | Implemented |
| Live Demo Console | Implemented at `/live` |
| Global safe rate limiting | Global 3000/min, strict auth/support limits at 60/min, and allow-list for health/docs/eval/webhook/rider location routes |
| Surge-aware assignment | Implemented; expands search radius and strengthens batching preference under surge, recording `surge_multiplier` on `OFFER_CREATED` |
| 2-order route batching | Restaurant-proximity preference for riders with one active order and a restaurant within 1.5 km; full drop-off detour optimization is a future enhancement |
| Ops metrics | `GET /api/metrics/ops` reports demand/supply ratio and surge multiplier |

## Tests and simulator

Run offline core tests and the skipped-by-default DB race suite:

```sh
npm test
```

Run the five database race tests against a disposable, migrated PostgreSQL database:

```sh
RUN_INTEGRATION_TESTS=true npm run test:race
```

Run the simulator while the API and dispatch worker are running:

```sh
npm run simulate
```

It defaults to 100 riders and 300 orders. Override with `BASE_URL`, `SIM_RIDERS`, `SIM_ORDERS` (or compatible `RIDERS` and `ORDERS` variables), and `WEBHOOK_SECRET`. Set `WEBHOOK_SECRET` or `PAYMENT_WEBHOOK_SECRET` in the environment; the simulator has no tracked secret fallback. It paces API requests, emits location pings, accepts offers, picks up and delivers orders to free rider capacity, and prints created/paid/ready/offered/assigned/delivered counts, 429 count, double-assignment count, elapsed time, and throughput. Use `SIM_ORDERS=200` for a smaller run.

## AI Usage Log

VS Code Codex was used to scaffold and implement the backend modules, inspect the requirements, audit the implementation, and run build/integration checks. Gemini was not used for this repository work. No AI provider key was needed for the deterministic support fallback or local build checks.
