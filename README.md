# Tomato Dispatch Backend

Food delivery dispatch backend built with Node.js (ES modules), Express, PostgreSQL, Redis, and BullMQ.

## Local website preview

See the [four-account walkthrough and deployment guide](PRODUCTION_REPORT.md). Run `npm run preview` with Node 24, local PostgreSQL and redis-server installed. The preview prints the local URL and the path to private credentials. It uses independent storage and leaves your .env untouched.

## Setup

1. Copy environment variables:
   ```bash
   cp -n .env.example .env
   ```
2. Start PostgreSQL 16 and Redis 7 (`noeviction`):
   ```bash
   docker compose up -d
   ```
3. Install dependencies and run SQL migrations:
   ```bash
   npm install
   npm run migrate
   ```
4. Start the API server and dispatch worker (two separate processes):
   ```bash
   npm start
   npm run worker
   ```
   For single-process hosting environments, set `RUN_WORKER_IN_PROCESS=true` when running `npm start`.

## Environment Variables

| Variable | Description | Default |
|---|---|---|
| `PORT` | HTTP server port | `3000` |
| `DATABASE_URL` | PostgreSQL connection string | `postgres://postgres:dev@localhost:5432/tomato` |
| `REDIS_URL` | Redis connection string (`noeviction` policy) | `redis://localhost:6379` |
| `JWT_SECRET` | Signing key, at least 32 characters in production | Required in production |
| `PAYMENT_WEBHOOK_SECRET` | HMAC-SHA256 webhook signing secret | Required in production |
| `ENABLE_EVAL` | Enables test actors and mock payments | `false` unless explicitly enabled |
| `LLM_API_KEY` | Optional Gemini API key for `/api/support/ask` | *(empty — uses template fallback)* |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Seeded admin credentials | `admin@tomato.local` |
| `RATE_LIMIT_DEFAULT` / `RATE_LIMIT_ORDERS` / `RATE_LIMIT_LOCATION` | Per-user requests/min | `120` / `1000` / `5000` |

## Architecture

- **API (`src/server.js`)**: Express API validating requests with Zod, authenticating via JWT, persisting state in PostgreSQL, updating Redis GEO (`riders:geo` / `riders:seen`), and enqueueing dispatch jobs into BullMQ.
- **Worker (`src/worker.js`)**: Consumes BullMQ `dispatch` and `expire` jobs, locks `order -> offer -> rider` in PostgreSQL (`FOR UPDATE SKIP LOCKED`), enforces rider capacity, and runs a 10-second sweeper for stale riders (>60s silent) and unassigned `READY` orders.
- **OpenAPI Docs**: Available at `GET /docs` (JSON spec at `/docs/openapi.json`).

## State Machine (`src/modules/orders/transitions.js`)

| From | To | Role | Condition |
|---|---|---|---|
| `PLACED` | `ACCEPTED` | `restaurant` | `payment_status === 'PAID'` |
| `PLACED` | `CANCELLED` | `customer`, `restaurant` | — |
| `ACCEPTED` | `READY` | `restaurant` | Enqueues async dispatch |
| `ACCEPTED` | `CANCELLED` | `restaurant`, `admin` | — |
| `READY` | `PICKED_UP` | `rider` | Assigned rider only |
| `READY` | `CANCELLED` | `admin` | Frees assigned rider |
| `PICKED_UP` | `DELIVERED` | `rider` | Assigned rider only; frees capacity |

## SSE Tracking Contract (`GET /api/orders/:id/track`)

- Auth via `Authorization: Bearer <token>` or `?token=<token>`.
- Immediately emits `status`, `location` (if rider assigned), and `eta` events, then streams live updates from Redis pub/sub channel `order-<id>` with a `: heartbeat` comment every 15 seconds.
- ETA uses haversine distance at 20 km/h plus remaining prep time before pickup.

## Running Tests & Simulator

Run the Vitest suite:
```bash
npm test
```

Run the 100-rider / 300-order simulator (with API and worker running):
```bash
npm run simulate
```

Use dedicated local PostgreSQL and Redis instances for integration tests. The tests clear rider location keys and create orders. Set `ENABLE_EVAL=true` and run migrations first. Stop any other worker connected to the test queue. To include the 30-second worker retry test, run

```bash
TEST_REAL_EXPIRY=true npm test
```

For the 200-order check, start the API and worker on a fresh simulation database and queue, then run

```bash
SIM_ORDERS=200 SIM_RIDERS=100 SIM_DURATION_MS=60000 npm run simulate
```

The simulator checks accepted offers, replays assignment and delivery events to measure rider load, and compares active counters with the database. It exits with an error if any delivery is unfinished after the drain period.

## Website and support

Open `/` and choose Quick Demo Setup with evaluation mode enabled. Create and pay for an order as the customer. Switch to the restaurant to accept it and mark it ready. Switch to the rider, ping near the restaurant and refresh offers. Accept within 30 seconds, then mark pickup and delivery. Return to the customer to check tracking and ask about the order.

Only the owning customer can use `POST /api/eval/pay`. The server signs the mock event and verifies it through the same handler as the provider webhook. Keep evaluation mode disabled outside evaluation and demo environments.

Support uses customer-scoped order and timeline queries. The preview reads only `LLM_API_KEY` and `LLM_MODEL` from .env. The model defaults to `gemini-3.1-flash-lite`. When configured, Gemini receives the question for classification. The application keeps order records local. The support badge indicates Gemini classification, local fallback, or a direct order lookup. Ask about status, delays, payment, ETA, items, history or recent orders. The server always supplies the facts and delay explanation. Without a key or on a model error, it selects the answer format locally.

### Multiple deliveries

The rider console loads all assignments from `GET /api/orders/active` for the signed-in rider. Each card shows its order ID, items, drop point, status and next action. Pick up either order first. After pickup, **Move Closer to Drop** uses that card's destination. Position is shared across the rider's active deliveries. Completing an order removes only that card. Use **Refresh Deliveries** to pick up changes from another tab.
