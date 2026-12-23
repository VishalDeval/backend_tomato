# Tomato Dispatch Backend

Food delivery dispatch backend built with Node.js (ES modules), Express, PostgreSQL, Redis, and BullMQ.

## Setup

1. Copy environment variables:
   ```bash
   cp .env.example .env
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
| `JWT_SECRET` | Secret for signing JWTs | `change-me` |
| `PAYMENT_WEBHOOK_SECRET` | HMAC-SHA256 secret for payment webhooks | `whsec_aiopen_r2_test` |
| `ENABLE_EVAL` | Enables `POST /api/eval/actors` | `true` |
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
