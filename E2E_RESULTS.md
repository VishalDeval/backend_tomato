# E2E Report (http://127.0.0.1:17662)

- **Passed**: 34/34
- **Failed**: 0
- **Duration**: 1.59s

| Area | Check | Expected | Actual | Result |
|---|---|---|---|---|
| A | GET /health | 200 | 200 | PASS |
| A | GET /ready | 200 | 200 | PASS |
| A | GET /docs/ | 200 | 200 | PASS |
| B | Register customer | 201 | 201 | PASS |
| B | Duplicate email rejected | 409 | 409 | PASS |
| B | Admin self-registration refused | 400 | 400 | PASS |
| B | Register restaurant | 201 | 201 | PASS |
| B | Register rider | 201 | 201 | PASS |
| B | Wrong password login rejected | 401 | 401 | PASS |
| B | GET /api/auth/me with token | 200 | 200 | PASS |
| B | GET /api/auth/me bad token | 401 | 401 | PASS |
| C | Rider location valid | 200 | 200 | PASS |
| C | Rider location invalid coords | 400 | 400 | PASS |
| C | Customer cannot update rider location | 403 | 403 | PASS |
| D | 15 parallel orders -> 1 order | 1 | 1 | PASS |
| D | Server-calculated total | 23000 | 23000 | PASS |
| D | Idempotency mismatch | 422 | 422 | PASS |
| E | Accept unpaid order refused | 409 | 409 | PASS |
| E | Forged webhook rejected | 401 | 401 | PASS |
| E | Stale webhook rejected | 401 | 401 | PASS |
| E | 10 parallel webhooks -> 1 apply, 9 dup | 1/9 | 1/9 | PASS |
| F | Illegal jump PLACED->READY | 409 | 409 | PASS |
| F | Restaurant ACCEPT paid order | 200 | 200 | PASS |
| F | Restaurant READY enqueues dispatch | 200 | 200 | PASS |
| G | Nearest rider gets offer within 12s | true | true | PASS |
| G | 20 parallel accepts -> 1x200, 19x409 | 1/19 | 1/19 | PASS |
| J | Rider PICKED_UP | 200 | 200 | PASS |
| J | Rider DELIVERED | 200 | 200 | PASS |
| J | DELIVERED is final | 409 | 409 | PASS |
| K | Support matches DB status DELIVERED | true | true | PASS |
| K | Support unknown order -> not found | true | true | PASS |
| K | Customer blocked from /api/ops/delays | 403 | 403 | PASS |
| N | Zero rider capacity violations | 0 | 0 | PASS |
| N | Zero invalid active_orders counts | 0 | 0 | PASS |
