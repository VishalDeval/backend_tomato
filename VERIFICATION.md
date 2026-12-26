# Tomato verification

Run on 26 December 2026 using Node 24.24.0 and isolated local PostgreSQL and Redis. The public application baseline was c465025. No load was sent to customer infrastructure.

| Check | Observed result |
|---|---|
| Fresh public clone, npm ci and migrations | 32/32 tests passed, including the real 30-second expiry |
| Production-mode evaluator preflight | 10/10 passed, including Redis noeviction |
| HTTP checks with a separate worker and with an in-process worker | 34/34 passed in each configuration |
| M1 authentication and validation | JWT checks, role restrictions, invalid requests and admin registration restrictions passed |
| M2 order lifecycle | 15 simultaneous creates with one key yielded one order. Invalid transitions and mismatched retries were rejected |
| M3 location | GEO distance ordering passed. A timestamp aged 65 seconds was excluded before cleanup |
| M4 dispatch | 20 accepts yielded one success and 19 conflicts. Worker reoffered after 30 seconds |
| M5 tracking | SSE status, location and decreasing ETA passed |
| M6 payments | 10 simultaneous webhooks applied once. Forged, stale and wrong-amount requests were rejected |
| M7 support | Customer scope, unknown orders, database-backed answers, fallback and admin delay counts passed. Model responses were mocked |
| Bonus | Shared two-stop route, surge priority and Redis rate-limit checks passed |

## Moving-rider simulations

Both runs used 100 riders, five-second pings and capacity two, with a separate API and worker. Orders were scheduled over two minutes per run with a final drain period.

| Orders | Delivered | Double assignments | Capacity breaches | Active count errors |
|---|---|---|---|---|
| 200 | 200 | 0 | 0 | 0 |
| 300 | 300 | 0 | 0 | 0 |

On the 300-order run, PostgreSQL event timestamps measured 6 ms at p95 and 8 ms maximum from READY to first offer. READY to acceptance was 4,925 ms at p95 with riders polling every five seconds. These are local event timings. They do not establish hosted latency or sustained daily capacity.

See the [HTTP results](E2E_RESULTS.md) and [setup and reproduction steps](README.md). The customer deployment passed readiness and served the required OpenAPI paths. It returned 403 for evaluator actors and 401 for the public test signature. Use the separate evaluator configuration and check its public URL before submitting it.
