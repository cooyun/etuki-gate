#!/usr/bin/env bash
# OPTIONAL. The default needs no server (GitHub Actions in cooyun/etuki-gate). Use this only for sub-second large calls.
# Etuki compute node on gw-sg. Idempotent, no prompts, does not touch CRON_SECRET, emeju, uptime-kuma or Tailscale.
# Runs the public etuki-gate code in Docker (node:22-alpine), loopback only; nginx exposes it at https://gw-sg.etuki.com/compute/.
#   curl -fsSL https://raw.githubusercontent.com/cooyun/etuki-gate/main/compute/install-gw-sg.sh | sudo bash
set -euo pipefail
REPO=${REPO:-https://github.com/cooyun/etuki-gate.git}
DIR=/opt/etuki-gate
ENVF=/etc/etuki-compute.env
SITE=${SITE:-/etc/nginx/sites-enabled/etuki-sg-vip.conf}
SNIP=/etc/nginx/snippets/etuki-compute.conf
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
command -v docker >/dev/null || { echo "docker is required (already used by emeju)"; exit 1; }
command -v git >/dev/null || apt-get install -y git

NEW=0
if [ ! -f "$ENVF" ]; then
  umask 077
  printf 'LEDGER_COMPUTE_SECRET=%s\nETUKI_BASE=https://www.etuki.com\n' "$(openssl rand -hex 32)" > "$ENVF"
  NEW=1
fi
if [ -d "$DIR/.git" ]; then git -C "$DIR" pull --ff-only -q; else git clone -q --depth 1 "$REPO" "$DIR"; fi
[ -f "$DIR/compute/server.mjs" ] || { echo "$DIR/compute/server.mjs missing: push the repo first (scripts\\push-all.cmd)"; exit 1; }

docker pull -q node:22-alpine >/dev/null
docker rm -f etuki-compute >/dev/null 2>&1 || true
docker run -d --name etuki-compute --restart unless-stopped --memory 768m --cpus 1 --read-only --tmpfs /tmp \
  --env-file "$ENVF" -p 127.0.0.1:8790:8790 -v "$DIR":/app:ro node:22-alpine node /app/compute/server.mjs >/dev/null

mkdir -p /etc/nginx/snippets
cat > "$SNIP" <<'NGX'
location /compute/ {
    proxy_pass http://127.0.0.1:8790/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 900s;
    proxy_send_timeout 900s;
    client_max_body_size 64m;
}
NGX
if [ -f "$SITE" ] && ! grep -q 'snippets/etuki-compute.conf' "$SITE"; then
  cp "$SITE" "$SITE.bak-etuki-compute"
  sed -i '/^\s*server_name /a\    include /etc/nginx/snippets/etuki-compute.conf;' "$SITE"
  if ! nginx -t >/dev/null 2>&1; then cp "$SITE.bak-etuki-compute" "$SITE"; echo "nginx test failed; site file restored"; exit 1; fi
fi
nginx -t >/dev/null 2>&1 && systemctl reload nginx

cat > /etc/systemd/system/etuki-compute-update.service <<'UNIT'
[Unit]
Description=Update etuki compute node from GitHub
[Service]
Type=oneshot
ExecStart=/bin/sh -c 'git -C /opt/etuki-gate pull --ff-only -q && docker restart etuki-compute >/dev/null'
UNIT
cat > /etc/systemd/system/etuki-compute-update.timer <<'UNIT'
[Unit]
Description=Daily etuki compute update
[Timer]
OnCalendar=*-*-* 03:30:00
RandomizedDelaySec=900
Persistent=true
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload && systemctl enable --now etuki-compute-update.timer >/dev/null

for i in $(seq 1 60); do curl -fsS http://127.0.0.1:8790/health >/dev/null 2>&1 && break; sleep 3; done
echo "local:  $(curl -sS http://127.0.0.1:8790/health || echo unreachable)"
echo "public: $(curl -sS https://gw-sg.etuki.com/compute/health || echo unreachable)"
if [ "$NEW" = 1 ]; then
  echo
  echo "New secret created. Add it (same value) in BOTH places:"
  echo "  Cloudflare Pages > etuki-flagship > Settings > Variables:  LEDGER_COMPUTE_URL=https://gw-sg.etuki.com/compute"
  echo "                                                              LEDGER_COMPUTE_SECRET=<value below>"
  echo "  GitHub cooyun/etuki-v5-3d-flagship > Settings > Secrets:   LEDGER_COMPUTE_SECRET=<value below>"
  grep LEDGER_COMPUTE_SECRET "$ENVF"
fi
