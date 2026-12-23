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

## Step 3 — Automated Checks Before Deploy (Local, `NODE_ENV=production`)

- **Preflight (`npm run preflight`)**: **9/9 passed** against local PostgreSQL 16 and Redis 7 (`noeviction`).
  - *Note*: Current `.env` contains Render **internal** URLs (`dpg-dcm3a26gekts73f7jjg0-a`, `red-dcm3aa0m7kps738db76g`), which only resolve inside Render's private network. Use them in the Render dashboard; keep local URLs for local runs.
- **Peer dependency bug caught & fixed**: `@asteasolutions/zod-to-openapi` had been upgraded to `8.5.0` (Zod 4 only), which crashed `/docs` on startup. Pinned to `7.3.4` (Zod 3 compatible) and removed `--legacy-peer-deps` from `Dockerfile` and `render.yaml`.
- **E2E (`npm run e2e`)**: **34/34 passed in 1.81s** (saved to [e2e-report-before.md](./e2e-report-before.md)) covering `/health`, `/ready`, `/docs`, real auth signup/login, rider location & ownership, 15x parallel idempotent orders, 10x parallel webhooks, state machine transitions, async dispatch + 20x parallel offer accept, pickup/deliver, AI support tool grounding, and SQL capacity invariants.

## Step 4 — Render Click-by-Click Deploy Checklist

1. Push this repo to your public GitHub repository (`git push origin main`).
2. In **Render Dashboard** → **New** → **Blueprint**, select your GitHub repo (`render.yaml` defines `tomato-api` and `tomato-worker`).
3. Confirm your **managed PostgreSQL** and **managed Redis** (`maxmemory-policy: noeviction`) are in the **same region**.
4. In **both** `tomato-api` and `tomato-worker` → **Environment**, set:
   - `DATABASE_URL` = your Render Postgres **Internal Database URL**
   - `DATABASE_SSL` = `true`
   - `REDIS_URL` = your Render Redis **Internal Redis URL**
   - `JWT_SECRET` = strong random secret (use the same value on both services)
   - `PAYMENT_WEBHOOK_SECRET` = `whsec_aiopen_r2_test`
   - `ENABLE_EVAL` = `true`
   - `ADMIN_EMAIL` / `ADMIN_PASSWORD` = your admin credentials
   - `LLM_API_KEY` = optional Gemini API key (`AIza...`)
   - `CORS_ORIGIN` = `*` (or your frontend origin)
5. Deploy both services. `tomato-api` automatically runs `npm run migrate && npm start` and checks `/ready`.
6. Once live, share the **live URL** (e.g. `https://tomato-api.onrender.com`) so I can run Step 5 post-deploy checks (`BASE_URL=<live-url> E2E_REPORT=e2e-report-after.md npm run e2e`).
