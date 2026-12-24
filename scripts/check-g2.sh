#!/usr/bin/env bash
# Run from any directory. Requires local PostgreSQL, redis-server and Node 24.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/opt/postgresql@16/bin:$PATH"
for cmd in node createdb dropdb redis-server curl openssl; do
  command -v "$cmd" >/dev/null || { echo "Missing $cmd" >&2; exit 1; }
done
tmp=$(mktemp -d)
db="tomato_g2_$(openssl rand -hex 8)"
export HOST=127.0.0.1 PORT=13684 DOTENV_CONFIG_PATH=/dev/null NODE_ENV=test
export DATABASE_URL="postgres://127.0.0.1:5432/$db" DATABASE_SSL=false
export REDIS_URL=redis://127.0.0.1:16384 SIM_BASE_URL="http://127.0.0.1:$PORT"
export ENABLE_EVAL=true RUN_WORKER_IN_PROCESS=false LLM_API_KEY='' LOG_LEVEL=warn
export PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
export SIM_RIDERS=100 SIM_ORDERS=200 SIM_DURATION_MS="${SIM_DURATION_MS:-120000}"
export JWT_SECRET="$(openssl rand -hex 32)" ADMIN_PASSWORD="$(openssl rand -hex 20)"
export ADMIN_EMAIL=admin@g2.tomato.test
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait || true
  dropdb -h 127.0.0.1 -p 5432 "$db"
  rmdir "$tmp" 2>/dev/null || true
}
createdb -h 127.0.0.1 -p 5432 "$db"
trap cleanup EXIT
trap 'exit 130' INT TERM
redis-server --bind 127.0.0.1 --port 16384 --save "" --appendonly no --dir "$tmp" --loglevel warning &
cache=$!
pids+=("$cache")
node migrations/run.js
sleep 1
kill -0 "$cache"
node src/server.js &
api=$!
pids+=("$api")
node src/worker.js &
worker=$!
pids+=("$worker")
for attempt in {1..30}; do
  sleep 1
  kill -0 "$cache" "$api" "$worker"
  if curl -fsS --max-time 2 "$SIM_BASE_URL/ready" 2>/dev/null | grep -q '"worker":"ok"'; then
    node scripts/simulate.js
    exit 0
  fi
done
echo "Local API or worker did not become ready" >&2
exit 1
