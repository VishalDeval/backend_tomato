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
