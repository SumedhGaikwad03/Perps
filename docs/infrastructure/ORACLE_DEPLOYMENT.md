# Single-VM Deployment Guide (Oracle Cloud Always Free)

This guide deploys the full **Perps** Turborepo stack on a single **Oracle Cloud `VM.Standard.A1.Flex` (Ubuntu ARM64)** instance:
- **Caddy** on ports `80`/`443`: automatic HTTPS/WSS (`https://<domain>`), serving `apps/web/dist` and reverse-proxying `/api/*` → `:3000` and `/ws*` → `:3001`.
- **Docker Compose** (`deploy/docker-compose.infra.yml`): `postgres:16-alpine` and `redis:7-alpine` bound strictly to `127.0.0.1`.
- **PM2** (`deploy/ecosystem.config.cjs`): `perps-engine`, `perps-db-events`, `perps-backend`, and `perps-ws` running via `bun`.

---

## 1. Create the Oracle Cloud VM

1. **Home Region:** Choose a **non-US region** (e.g. Mumbai, Hyderabad, Singapore, Frankfurt) so `apps/engine` can connect to `wss://stream.binance.com:9443` without `HTTP 451` geo-blocks.
2. **Shape & OS:** `VM.Standard.A1.Flex` (**2 OCPUs / 12 GB RAM**, or **1 OCPU / 6 GB RAM** if capacity is constrained), **Ubuntu 24.04** (`aarch64`), with a **Public IPv4**.
3. **VCN Security List:** Allow ingress TCP ports **`80`** and **`443`** from `0.0.0.0/0` (keep `22` for SSH).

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
- `PERPS_DOMAIN`: your domain (e.g. `perps.example.com`) or free `<YOUR_VM_PUBLIC_IP>.sslip.io`
- `CORS_ORIGIN`: `https://<your PERPS_DOMAIN>`

---

## 4. Deploy

```bash
bash deploy/deploy.sh
```

Enable PM2 auto-start across VM reboots by running `pm2 startup` and executing the `sudo env PATH=...` command it prints, then run `pm2 save`.

---

## 5. Initial Markets & Optional Trading Bots

1. Create at least one market via `POST https://<PERPS_DOMAIN>/api/v1/admin/market` with header `x-admin-token: <ADMIN_SECRET>` (for example `BTC_USDC`, `ETH_USDC`, `SOL_USDC`).
2. *(Optional)* Seed and start the market-maker/taker bots:
   ```bash
   bun --env-file=.env run --cwd apps/bots seed
   pm2 start deploy/ecosystem.bots.config.cjs
   pm2 save
   ```
   *(Note: `apps/bots` generates continuous trades/fills every ~1s; pause it with `pm2 stop perps-bots` when not demoing to avoid unnecessary disk growth.)*

---

## 6. Automatic CI/CD via GitHub Actions

[`.github/workflows/ci-cd.yml`](../../.github/workflows/ci-cd.yml) runs on pushes and PRs to `main`:
- **CI job:** Generates the Prisma client, runs `check-types`, `lint`, `build`, and all 6 workspace unit test suites (`backend`, `web`, `ws`, `engine`, `db-events`, `bots`).
- **Deploy job (`main` pushes only):** Skips cleanly until you add the following **GitHub Repository Secrets** (`Settings → Secrets and variables → Actions`):
  - `ORACLE_HOST`: Your Oracle VM public IPv4
  - `ORACLE_SSH_KEY`: Full contents of your Oracle SSH private `.key` file
  - `ORACLE_USER` *(optional)*: Defaults to `ubuntu`
  - `ORACLE_PORT` *(optional)*: Defaults to `22`
  - `ORACLE_APP_DIR` *(optional)*: Defaults to `/opt/perps/Perps`

Once `ORACLE_HOST` and `ORACLE_SSH_KEY` are added, every push to `main` that passes CI automatically pulls on the VM and runs `bash deploy/deploy.sh`.
