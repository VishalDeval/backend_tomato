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
| `ENABLE_EVAL` | Enables test actors and the legacy evaluation payment route | `false` unless explicitly enabled |
| `LLM_API_KEY` | Optional Gemini API key for `/api/support/ask` | *(empty — uses template fallback)* |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Seeded admin credentials | `admin@tomato.local` |
| `RATE_LIMIT_DEFAULT` / `RATE_LIMIT_ORDERS` / `RATE_LIMIT_LOCATION` | Per-user requests/min | `120` / `1000` / `5000` |

## Architecture

- **API (`src/server.js`)**: Express API validating requests with Zod, authenticating via JWT, persisting state in PostgreSQL, updating Redis GEO (`riders:geo` / `riders:seen`), and enqueueing dispatch jobs into BullMQ.
- **Worker (`src/worker.js`)**: Consumes BullMQ `dispatch` and `expire` jobs, locks `order -> offer -> rider` in PostgreSQL (`FOR UPDATE SKIP LOCKED`), enforces rider capacity, and runs a 10-second sweeper for stale riders (>60s silent) and unassigned `READY` orders.
- **OpenAPI Docs**: Available at `GET /docs` (JSON spec at `/docs/openapi.json`).

## Evaluation deployment

Use `render.eval.yaml` for an isolated evaluation service with its own PostgreSQL and Redis. Configure matching storage URLs on the API and worker. Supply private JWT and admin credentials through the host. The evaluator uses `ENABLE_EVAL=true` and the public test signing value `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`. Keep those settings away from real customers. The standard `render.yaml` disables evaluation.

Check `/ready` for `evaluation: true` and `worker: "ok"`. The local preview listens at http://127.0.0.1:13682 and uses the same test signature.

- Create identities through `POST /api/eval/actors` with `{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.98,"lng":77.7},"rider_capacity":2}`.
- Send the authenticated customer's order to `POST /api/orders` with a unique `Idempotency-Key`. Pass `restaurant_id`, `items` with name, qty and price in paise, and `drop` with lat and lng. The server computes total. Reusing the same key and payload returns the same order.
- Sign the exact UTF-8 bytes of `<unix_seconds>.<raw_body>` with HMAC-SHA256 and send `X-Signature: t=<unix_seconds>,v1=<hex>` to `POST /api/payments/webhook`. The body is `{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"<uuid>","amount":9000}}`. The timestamp tolerance is five minutes.
- After the restaurant sets ACCEPTED then READY, poll `GET /api/riders/:id/offers` with the rider's JWT. Accept via `POST /api/riders/:id/offers/:offerId/accept` within 30 seconds. Pending offers reserve capacity. An expired offer rotates to the next nearest available rider.
- Use the rider's **Start 5s pings** control or send `POST /api/riders/:id/location` with lat and lng every five seconds. **Stop 5s pings** stops automatic updates. At 60 seconds of silence the rider is excluded from searches, even before cleanup.

## Assignment and routing

Only workers match riders. Status requests enqueue dispatch or a capacity sweep after commit. The search radius is 25 km. When a restaurant has more waiting orders than nearby available capacity, the worker prioritizes the earliest READY orders and retries deferred jobs after 1.5 seconds. It still checks each rider's capacity under lock. Redis rate limits use authenticated user IDs, with IP limits for signup and login.

When one rider accepts two orders from the same restaurant with drops at most 2 km apart, the rider's active list includes a shared route with two suggested stops. Both offers require individual acceptance. The closer drop from the restaurant is first. Tracking includes the first stop in the second ETA. The route is recalculated from current assignments after delivery or cancellation. Customers never receive the other order's ID or drop coordinates.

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

Run the 100-rider / 200-order simulator (with API and worker running):
```bash
npm run simulate
```

Use dedicated local PostgreSQL and Redis instances for integration tests. The tests clear rider location keys and create orders. Set `ENABLE_EVAL=true` and run migrations first. Stop any other worker connected to the test queue. To include the 30-second worker retry test, run

```bash
TEST_REAL_EXPIRY=true npm test
```

For a larger 300-order check, start the API and worker on a fresh simulation database and queue, then run

```bash
SIM_ORDERS=300 SIM_RIDERS=100 SIM_DURATION_MS=120000 npm run simulate
```

The simulator checks accepted offers, replays assignment and delivery events to measure rider load, and compares active counters with the database. It exits with an error if any delivery is unfinished after the drain period.

## Website and support

Open `/` and choose Quick Demo Setup with evaluation mode enabled. Create and pay for an order as the customer. Switch to the restaurant to accept it and mark it ready. Switch to the rider, ping near the restaurant and refresh offers. Accept within 30 seconds, then mark pickup and delivery. Return to the customer to check tracking and ask about the order.

Customers can select **Pay Order (Mock)** under Live Order Tracking after placing an order. This simulation runs even with evaluation disabled and never collects money. Use it only on deployments intended for simulated transactions.

The customer sends only `order_id` to `POST /api/payments/mock`. The server checks ownership, reads the total in paise and posts a signed event over loopback to `/api/payments/webhook`. Retries reuse the same event ID. Only a verified payment enables restaurant acceptance. The legacy `/api/eval/pay` alias still requires evaluation mode.

Support uses customer-scoped order and timeline queries. The preview reads only `LLM_API_KEY` and `LLM_MODEL` from .env. The model defaults to `gemini-3.1-flash-lite`. When configured, Gemini receives the question for classification. The application keeps order records local. The support badge indicates Gemini classification, local fallback, or a direct order lookup. Ask about status, delays, payment, ETA, items, history or recent orders. The server always supplies the facts and delay explanation. Without a key or on a model error, it selects the answer format locally.

### Multiple deliveries

The rider console loads all assignments from `GET /api/orders/active` for the signed-in rider. Each card shows its order ID, items, drop point, status and next action. Pick up either order first. After pickup, **Move Closer to Drop** uses that card's destination. Position is shared across the rider's active deliveries. Completing an order removes only that card. Use **Refresh Deliveries** to pick up changes from another tab.

## Isolated evaluator deployment

The [customer site](https://backend-tomato-1jkp.onrender.com/) uses private payment settings. Submit a separate evaluator URL for automated testing.

1. In Render choose **New → Blueprint**, connect this repository on `main`, and set **Blueprint Path** to `render.evaluator.yaml`. Review resource availability and pricing before deploying.
2. This template requests a dedicated web service, PostgreSQL and Redis-compatible Key Value store. The BullMQ worker runs asynchronously in the web process. Keep the evaluation database and queue separate from customer data. The evaluator allows actor creation and uses a publicly known webhook secret.
3. Copy the web service's public HTTPS origin. Run `node scripts/check-evaluator.js https://YOUR-SERVICE.onrender.com`. A successful probe requires a healthy worker, zero-actor creation, and HTTP 400 on a correctly signed empty webhook. The empty payload checks signature handling without paying an order.
4. Submit the public origin once all three checks pass. Keep deploy hooks private. Free services can sleep and free databases expire. Check availability before judging.

The alternative `render.eval.yaml` uses a separately hosted worker and requires external database and queue configuration.
