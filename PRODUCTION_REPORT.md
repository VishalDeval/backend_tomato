# Production Readiness Report

## Step 1 — Audit for Local-Only State & Patterns

| # | Location | Finding | Severity | Fix |
|---|---|---|---|---|
| 1 | `src/config/env.js` | Hard-coded `localhost` fallbacks for `DATABASE_URL`/`REDIS_URL` and weak default secrets (`change-me`, `admin-dev-password`). | High | Replace with `zod` startup validation; refuse to boot in `production` if `DATABASE_URL`, `REDIS_URL`, or strong `JWT_SECRET` are missing. |
| 2 | `src/worker.js` & `src/server.js` | 10s sweeper `setInterval` has no distributed lock; multiple worker replicas would run duplicate sweeps simultaneously. | Medium | Acquire a short-lived Redis lock (`SET lock:sweeper <id> NX PX 9000`) before each sweep tick; keep sweepers strictly in `worker.js` (with `RUN_WORKER_IN_PROCESS` off by default). |
| 3 | `src/modules/dispatch/dispatch.service.js` | `new Set(...)` on line 122. | Info | Request-scoped local variable (not shared state). Safe. |
| 4 | `src/modules/tracking/tracking.routes.js` | `setInterval` every 15s. | Info | SSE keep-alive heartbeat only; cleared on socket close. Safe. |
| 5 | `src/modules/support/support.service.js` | `setTimeout` 5s. | Info | `AbortController` timeout for outbound Gemini fetch. Safe. |
| 6 | Entire `src/` | Checked for `console.log`, SQLite, disk uploads, `fs.writeFile`. | Info | None found. Logging uses `pino`. |

## Step 2 — Production Hardening

- **Config (`src/config/env.js`)**: Added `zod` validation; refuses to boot in `production` if `DATABASE_URL`, `REDIS_URL`, or strong `JWT_SECRET` (>= 16 chars, non-default) are missing.
- **PostgreSQL (`src/config/db.js`)**: Enabled SSL for managed hosts, pool cap (`15` prod / `20` dev), `idleTimeoutMillis: 30s`, `connectionTimeoutMillis: 5s`, `statement_timeout: 15s`.
- **Redis & BullMQ (`src/config/redis.js`, `src/modules/dispatch/dispatch.queue.js`)**: Added reconnect `retryStrategy`, `attempts: 3`, exponential backoff, and bounded `removeOnComplete`/`removeOnFail`.
- **Express (`src/app.js`)**: Added `helmet`, `cors` allow-list via `CORS_ORIGIN`, `trust proxy`, `1mb` JSON limit, `X-Request-Id` + structured `pino` request logs, liveness `GET /health`, and readiness `GET /ready`.
- **SSE (`src/modules/tracking/tracking.routes.js`)**: Added `X-Accel-Buffering: no` and `Cache-Control: no-cache, no-transform` for proxies.
- **Worker (`src/worker.js`)**: Added Redis distributed lock (`SET lock:sweeper <id> NX PX 9000`) around the 10s sweep tick so multiple worker replicas are safe.
- **Deploy files**: Added `Dockerfile` (multi-stage, non-root), `.dockerignore`, `Procfile`, and `render.yaml` (`web` + `worker` + `release` migrate). Updated `.env.example`.
