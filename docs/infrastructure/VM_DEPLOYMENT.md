# Single-VM Deployment Guide (AWS EC2 + Cloudflare Tunnel)

This guide deploys the full **Perps** (`PackBag`) Turborepo stack on a single **AWS EC2 (`t3.small`+, Ubuntu 24.04)** instance behind **Cloudflare Tunnel (`cloudflared`)** and **Caddy**:
- **Cloudflare Tunnel (`cloudflared`)**: Terminates public HTTPS/WSS at Cloudflare's edge and forwards traffic over an encrypted outbound tunnel to local Caddy (`http://127.0.0.1:8080`), so EC2 inbound firewall only needs TCP `22` (SSH).
- **Caddy** (`deploy/Caddyfile`, `:8080` behind tunnel or `:80`/`:443` direct): Serves `apps/web/dist` and reverse-proxies `/api/*` + `/health` → `:3000` and `/ws*` → `:3001` with Cloudflare real-IP headers preserved.
- **Docker Compose** (`deploy/docker-compose.infra.yml`): `postgres:16-alpine` and `redis:7-alpine` bound strictly to `127.0.0.1`.
- **PM2** (`deploy/ecosystem.config.cjs` & `deploy/ecosystem.bots.config.cjs`): `perps-engine`, `perps-db-events`, `perps-backend`, `perps-ws`, and optional/24-7 `perps-bots` running via `bun`.

---

## 1. Create the AWS EC2 VM

1. **Region:** Choose a **non-US region** (e.g. `ap-south-1` Mumbai or `ap-southeast-1` Singapore) so `apps/engine` can connect to `wss://stream.binance.com:9443` without `HTTP 451` geo-blocks.
2. **Instance & Storage:** `t3.small` (`2 vCPU`, `2 GB RAM`), **Ubuntu Server 24.04 LTS**, `25 GiB gp3` root volume. Add a **2 GB `/swapfile`** (`vm.swappiness=10`) for extra headroom during Bun installs/builds.
3. **Security Group:** Allow TCP **`22`** (SSH) only when using Cloudflare Tunnel (`PERPS_CADDY_SITE=:8080`). Open TCP `80` and `443` only if exposing Caddy directly without a tunnel.

---

## 2. Bootstrap the VM (One-Time)

SSH into your VM and run:

```bash
git clone https://github.com/SumedhGaikwad03/Perps.git /tmp/perps-init
sudo bash /tmp/perps-init/deploy/bootstrap-vm.sh
rm -rf /tmp/perps-init
```

Log out and log back in (so your user picks up the `docker` group), then clone the repo into `/opt/perps`:

```bash
git clone https://github.com/SumedhGaikwad03/Perps.git /opt/perps/Perps
cd /opt/perps/Perps
```

---

## 3. Configure `.env`

```bash
cp .env.example .env
```

Generate strong secrets with `openssl rand -hex 32` and update `.env`:
- `POSTGRES_PASSWORD` and `DATABASE_URL` (passwords must match)
- `JWT_SECRET` and `ADMIN_SECRET`
- `PERPS_DOMAIN`: your domain (e.g. `perps.example.com`)
- `PERPS_CADDY_SITE`: `:8080` when routing through Cloudflare Tunnel (or leave unset for direct Caddy `:80`/`:443` HTTPS)
- `CORS_ORIGIN`: `https://<your PERPS_DOMAIN>`

---

## 4. Deploy

```bash
bash deploy/deploy.sh
```

Enable PM2 auto-start across VM reboots by running `pm2 startup` and executing the `sudo env PATH=...` command it prints, then run `pm2 save`.

If using Cloudflare Tunnel, install and start `cloudflared.service` with your tunnel token and add a Public Hostname in Cloudflare Zero Trust pointing `<PERPS_DOMAIN>` → `http://127.0.0.1:8080`.

---

## 5. Initial Markets & Trading Bots

1. Seed bot accounts and start `perps-bots`:
   ```bash
   bun --env-file=.env run apps/bots/src/seed.ts
   ```
2. Create markets (`BTC_USDC`, `ETH_USDC`, `SOL_USDC`) via `POST http://127.0.0.1:8080/api/v1/admin/market` with header `x-admin-token: <ADMIN_SECRET>`.
3. Start the liquidity bots under PM2:
   ```bash
   pm2 startOrRestart deploy/ecosystem.bots.config.cjs --update-env
   pm2 save
   ```

---

## 6. Automatic CI/CD via GitHub Actions

[`.github/workflows/ci-cd.yml`](../../.github/workflows/ci-cd.yml) runs on pushes and PRs to `main`:
- **CI job:** Generates the Prisma client, runs `check-types`, `lint`, `build`, and all 6 workspace unit test suites (`backend`, `web`, `ws`, `engine`, `db-events`, `bots`).
- **Deploy job (`main` pushes only):** Skips cleanly until you add the following **GitHub Repository Secrets** (`Settings → Secrets and variables → Actions`):
  - `DEPLOY_HOST`: Your EC2 VM public IPv4
  - `DEPLOY_SSH_KEY`: Full contents of your EC2 SSH private `.pem` file
  - `DEPLOY_USER` *(optional)*: Defaults to `ubuntu`
  - `DEPLOY_PORT` *(optional)*: Defaults to `22`
  - `DEPLOY_APP_DIR` *(optional)*: Defaults to `/opt/perps/Perps`

Once `DEPLOY_HOST` and `DEPLOY_SSH_KEY` are added, every push to `main` that passes CI automatically pulls on the EC2 VM and runs `bash deploy/deploy.sh`.
