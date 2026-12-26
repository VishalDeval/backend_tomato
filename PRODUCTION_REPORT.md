# Tomato release and verification guide

## Verify the site on this Mac

Open [the local console](http://127.0.0.1:13682/) in four independent tabs. Use **Sign In / Switch** with the corresponding email and password from `.tomato-preview/LOGINS.txt` in this project. Do not share that file or deploy its accounts. Use a new tab for each role. Cookies and tokens are not needed for manual setup.

If the preview is stopped, run `npm run preview` in the project folder with Node.js 24, local PostgreSQL on port 5432 and the Redis server binary on PATH. The local PostgreSQL user needs permission to create a database on first use. The command starts its own Redis on loopback port 16382, runs migrations, verifies all four accounts, and starts the API and worker. It preserves the preview database and passwords across restarts. Stop with Ctrl+C in the launching terminal. Only the optional Gemini settings `LLM_API_KEY` and `LLM_MODEL` are read from .env. Set `LLM_API_KEY="" npm run preview` to keep questions local.

| Tab | Email | What to verify |
|---|---|---|
| Customer | customer@preview.tomato.test | Order creation, payment, tracking, support and cancellation |
| Restaurant | restaurant@preview.tomato.test | Paid order queue, acceptance and readiness |
| Rider | rider@preview.tomato.test | Location, offer acceptance, pickup and delivery |
| Admin | admin@preview.tomato.test | Delay counts for active orders |

1. Check [readiness](http://127.0.0.1:13682/ready). PostgreSQL, Redis and worker should all return `ok`. Allow up to 15 seconds after startup.
2. In Customer, wait for Restaurant ID to fill in. Keep the defaults and select **Create Order**. Expect ₹180, PLACED, UNPAID and a live tracking connection. The order ID is copied to the tracking and support forms.
3. In Restaurant, click **Refresh Queue**. The new order should show awaiting payment. In Admin, click **Refresh Stats** and check PAYMENT_PENDING. In Customer, open AI Support and ask “Why is it late?” Expect the same payment reason.
4. Return to Customer and select **Pay Order (Mock)**. This is a signed mock payment. Check PAID, then refresh the restaurant queue and select **Accept**. The customer should see ACCEPTED.
5. In Rider, select **Move Near Restaurant**. Within 60 seconds select **Mark Ready** for that order in Restaurant. Refresh offers in Rider and click **Accept** within 30 seconds. If there is no offer, ping again and refresh after a few seconds. Silent riders go offline after 60 seconds.
6. In Rider select **Mark PICKED_UP**, then **Move Closer to Drop** twice. Watch the customer map, position and ETA change. Select **Mark DELIVERED**. Check DELIVERED and zero ETA in Customer, then ask “Where is my order?” in AI Support. Refresh Admin and confirm the delivery left active counts.
7. Place a second order and click **Cancel Order** before acceptance. Expect CANCELLED. The restaurant cannot advance it. To check dispatch delays, leave the rider offline for 60 seconds and mark a separate paid order ready. Admin should show NO_RIDER_AVAILABLE until assignment.

Use [OpenAPI](http://127.0.0.1:13682/docs/) to inspect requests. For race and retry tests use an isolated test database and queue as described in README.md. Never run the simulator against a public storefront.

## Deploy a public API and worker

1. Provision PostgreSQL and Redis with persistent storage, private connectivity and Redis eviction policy `noeviction`. Keep the preview, automated evaluation and public service on separate databases and queues.
2. Use Node.js 24 and `npm ci --omit=dev`. Set `NODE_ENV=production`, `DATABASE_URL`, `REDIS_URL`, `DATABASE_SSL=true`, `ENABLE_EVAL=false`, and `RUN_WORKER_IN_PROCESS=false`. Supply PostgreSQL TLS settings separately from the URL. Use `NODE_EXTRA_CA_CERTS` for a private CA. Use rediss:// where the Redis service provides TLS.
3. Generate a unique JWT signing secret of at least 32 characters and use a separate webhook secret of at least 24 characters agreed with your provider. Supply these as `JWT_SECRET` and `PAYMENT_WEBHOOK_SECRET` through the host's secret manager. Set the API's `ADMIN_EMAIL` and a private `ADMIN_PASSWORD` of at least 16 characters and at most 72 bytes. The first start seeds that account. Later starts verify the stored login. Changing only an environment variable will not reset an existing admin password.
4. Leave `CORS_ORIGIN` empty for this same-origin website or enter a comma-separated list of trusted HTTPS origins. Set `TRUST_PROXY` to the exact number of trusted reverse proxies. Serve over HTTPS and turn off buffering for SSE. Avoid logging URL query strings at the proxy because the browser tracking URL carries a token.
5. Apply `npm run migrate` once before rollout. In a repository checkout with the API environment configured, run `npm run preflight`. Start `npm start` and `npm run worker` as distinct services. The included Render blueprint uses paid services and requires private settings. No hosting purchase or remote deployment is performed by the preview.
6. Customers, restaurants and riders can register publicly with separate emails. Admin accounts remain operator-managed. Optionally provision a restaurant or rider by passing a private JSON object in the temporary `STAFF_ACCOUNT` environment variable and running `npm run provision` once. Provide name, email, password (16–72 bytes), role (restaurant or rider), and numeric lat and lng for restaurants or capacity for riders. Clear the variable after use. Record the printed restaurant UUID for ordering.
7. Check `/health` and `/ready`. Monitor the worker field separately because API readiness can stay healthy with an offline worker. Confirm `evaluation` is false and `staffSignup` is true. Verify a signed payment and a delivery in staging. Ensure database backups, restore testing, alerting and log redaction are configured on the host.
8. For an isolated evaluator only, explicitly set `ENABLE_EVAL=true` and the organizer's test webhook secret. This enables actor creation and the legacy evaluation payment alias. Customer mock payments are available independently. Never share that data store with real customers.

## Scope

The project implements the evaluation's mock provider and order contract. It calculates totals from submitted quantities and unit prices. A real-money storefront needs an authoritative price catalog and payment-provider integration before accepting purchases. The optional model classifies questions. Order facts always come from scoped queries. Without an LLM key the same data is rendered locally.
