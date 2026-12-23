#!/usr/bin/env bash
set -euo pipefail

if [[ ${EUID} -ne 0 ]]; then
  echo "Run as root: sudo bash deploy/bootstrap-vm.sh"
  exit 1
fi

TARGET_USER="${SUDO_USER:-ubuntu}"
TARGET_HOME="$(getent passwd "${TARGET_USER}" | cut -d: -f6)"
if [[ -z "${TARGET_HOME}" ]]; then
  echo "Could not resolve home directory for user ${TARGET_USER}"
  exit 1
fi

echo "==> Installing base packages..."
apt-get update -y
apt-get install -y ca-certificates curl git gnupg unzip apt-transport-https

if ! command -v docker >/dev/null 2>&1; then
  echo "==> Installing Docker + Compose plugin..."
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker
usermod -aG docker "${TARGET_USER}" || true

if [[ ! -x "${TARGET_HOME}/.bun/bin/bun" ]]; then
  echo "==> Installing Bun for ${TARGET_USER}..."
  su - "${TARGET_USER}" -c 'curl -fsSL https://bun.sh/install | bash'
fi
ln -sf "${TARGET_HOME}/.bun/bin/bun" /usr/local/bin/bun
ln -sf "${TARGET_HOME}/.bun/bin/bunx" /usr/local/bin/bunx

if ! command -v node >/dev/null 2>&1; then
  echo "==> Installing Node.js 22 LTS (required by PM2)..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

if ! command -v pm2 >/dev/null 2>&1; then
  echo "==> Installing PM2..."
  npm install -g pm2
fi

if ! command -v caddy >/dev/null 2>&1; then
  echo "==> Installing Caddy..."
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  apt-get update -y
  apt-get install -y caddy
fi
systemctl enable caddy

echo "==> Opening ports 80 and 443 in OS firewall..."
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow 22/tcp
  ufw allow 80/tcp
  ufw allow 443/tcp
fi

# Oracle Cloud Ubuntu images often ship with an iptables REJECT rule blocking 80/443.
for port in 80 443; do
  if ! iptables -C INPUT -p tcp -m state --state NEW -m tcp --dport "${port}" -j ACCEPT >/dev/null 2>&1; then
    iptables -I INPUT 1 -p tcp -m state --state NEW -m tcp --dport "${port}" -j ACCEPT || true
  fi
done
if command -v netfilter-persistent >/dev/null 2>&1; then
  netfilter-persistent save || true
fi

echo "==> Preparing /opt/perps workspace directory..."
mkdir -p /opt/perps
chown -R "${TARGET_USER}:${TARGET_USER}" /opt/perps
chmod 755 /opt/perps

echo ""
echo "Bootstrap complete!"
echo "Next steps:"
echo "  1. Log out and back in (or run 'newgrp docker') so ${TARGET_USER} can use Docker without sudo."
echo "  2. Clone your repo into /opt/perps/Perps"
echo "  3. Copy .env.example to .env and fill in secrets + PERPS_DOMAIN + CORS_ORIGIN"
echo "  4. Run: bash deploy/deploy.sh"
echo "  5. Enable PM2 on reboot by running the command printed by: pm2 startup"
