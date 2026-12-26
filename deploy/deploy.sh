#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"
export PATH="${HOME}/.bun/bin:/usr/local/bin:${PATH}"

if [[ ! -f ".env" ]]; then
  echo "Missing ${ROOT_DIR}/.env. Run: cp .env.example .env and fill in your production values."
  exit 1
fi

set -a
# shellcheck disable=SC1091
source ".env"
set +a

required_vars=(DATABASE_URL REDIS_URL JWT_SECRET ADMIN_SECRET CORS_ORIGIN PERPS_DOMAIN)
for var in "${required_vars[@]}"; do
  val="${!var:-}"
  if [[ -z "${val}" ]] || [[ "${val}" == *"change-me"* ]] || [[ "${val}" == *"replace-with"* ]] || [[ "${val}" == *"your-vm-ip"* ]]; then
    echo "Environment variable ${var} is missing or still set to a placeholder in .env"
    exit 1
  fi
done

echo "==> Starting PostgreSQL 16 and Redis 7..."
docker compose --env-file ".env" -f "deploy/docker-compose.infra.yml" up -d --wait

echo "==> Installing workspace dependencies..."
bun install --frozen-lockfile

echo "==> Generating Prisma client and syncing schema..."
bun run --cwd packages/db db:generate
bun run --cwd packages/db db:push

echo "==> Typechecking and building apps/web via Turborepo..."
bun run check-types
bun run build

# Ensure Caddy (running as user 'caddy') can traverse and serve apps/web/dist.
chmod o+rx "${ROOT_DIR}" "${ROOT_DIR}/apps" "${ROOT_DIR}/apps/web" || true
chmod -R o+rX "${ROOT_DIR}/apps/web/dist"

echo "==> Starting/reloading Bun services with PM2..."
pm2 startOrRestart "deploy/ecosystem.config.cjs" --update-env
if pm2 describe perps-bots >/dev/null 2>&1; then
  echo "==> Reloading running perps-bots with PM2..."
  pm2 startOrRestart "deploy/ecosystem.bots.config.cjs" --update-env
fi
pm2 save

echo "==> Configuring and reloading Caddy..."
sudo mkdir -p /etc/systemd/system/caddy.service.d
sudo tee /etc/systemd/system/caddy.service.d/perps.conf >/dev/null <<EOF
[Service]
Environment="PERPS_DOMAIN=${PERPS_DOMAIN}"
Environment="PERPS_CADDY_SITE=${PERPS_CADDY_SITE:-${PERPS_DOMAIN}}"
Environment="PERPS_WEB_DIST=${ROOT_DIR}/apps/web/dist"
EOF
sudo cp "deploy/Caddyfile" /etc/caddy/Caddyfile
sudo systemctl daemon-reload
sudo PERPS_DOMAIN="${PERPS_DOMAIN}" \
  PERPS_CADDY_SITE="${PERPS_CADDY_SITE:-${PERPS_DOMAIN}}" \
  PERPS_WEB_DIST="${ROOT_DIR}/apps/web/dist" \
  caddy validate --config /etc/caddy/Caddyfile
sudo systemctl restart caddy

echo "==> Verifying backend health..."
BACKEND_PORT="${PORT:-3000}"
healthy=false
for _ in $(seq 1 15); do
  if curl -fsS "http://127.0.0.1:${BACKEND_PORT}/api/v1/health" >/dev/null 2>&1; then
    healthy=true
    break
  fi
  sleep 1
done

if [[ "${healthy}" != "true" ]]; then
  echo "Backend health check failed. Inspect logs with: pm2 logs"
  exit 1
fi

echo ""
echo "Deployment complete!"
echo "  Public URL : https://${PERPS_DOMAIN}"
echo "  Health     : https://${PERPS_DOMAIN}/api/v1/health"
echo "  PM2 status : pm2 status"
