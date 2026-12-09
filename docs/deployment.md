# Deployment

This guide covers deploying Ontofelia in production environments.

## Quick Start (Development)

```bash
pnpm install && pnpm build
node apps/cli/dist/index.js onboard
node apps/cli/dist/index.js gateway start
```

## Updating

For a self-hosted install, updating is an operator action. The agent does not rebuild or update itself.

```bash
cd /path/to/ontofelia     # the install directory
git pull
ontofelia rebuild
```

`ontofelia rebuild` stops the gateway, runs `pnpm install --frozen-lockfile` if the lockfile changed since the last install, builds all packages and restarts the gateway. If the install fails, nothing is built and the gateway stays stopped; fix the problem, then run `ontofelia rebuild` again. Configuration and data under `~/.ontofelia` are not touched. Use `ontofelia rebuild --no-restart` to build without starting the gateway.

## Keeping the gateway running

`ontofelia gateway start` backgrounds the gateway (PID file `~/.ontofelia/gateway.pid`, logs in `~/.ontofelia/logs/gateway.log`), but on its own nothing restarts it after a crash or a reboot. Pick **one** of the options below — running two supervisors against the same instance is asking for trouble.

### Cron watchdog (default — what install.sh sets up)

`install.sh` runs `scripts/install-daemon.sh`, which installs two crontab entries, both tagged with a managed-marker comment so re-runs replace only their own lines and leave the rest of your crontab untouched. Where a usable systemd user bus is found it installs nothing and points you at `ontofelia daemon install` instead (set `ONTOFELIA_SUPERVISOR=cron` to force cron):

```cron
*/2 * * * * <repo>/scripts/gateway-watchdog.sh >> ~/.ontofelia/logs/watchdog.log 2>&1 # ontofelia-daemon (managed by scripts/install-daemon.sh)
@reboot <repo>/scripts/gateway-watchdog.sh >> ~/.ontofelia/logs/watchdog.log 2>&1 # ontofelia-daemon (managed by scripts/install-daemon.sh)
```

Every 2 minutes the watchdog checks `http://127.0.0.1:18780/api/health` (it honours `ONTOFELIA_PORT` and the `gateway.port` from `~/.ontofelia/ontofelia.json5`). While the gateway is healthy it does nothing; when it is down it first terminates a hung instance — two processes must never share the embedded Oxigraph store — and then starts a fresh one.

```bash
# (Re)install the cron supervision at any time
bash scripts/install-daemon.sh

# Remove it (only the managed lines are dropped)
crontab -l | grep -v 'ontofelia-daemon' | crontab -
```

### systemd user service (alternative, e.g. boxes without cron)

If your host has a user systemd bus, a `--user` unit is the cleaner option. The CLI can set one up for you — it writes the unit, enables it, starts it, and enables lingering in one go:

```bash
ontofelia daemon install     # also: daemon status | daemon logs | daemon uninstall
```

Or create the unit by hand:

```ini
# ~/.config/systemd/user/ontofelia-gateway.service
[Unit]
Description=Ontofelia Agent Gateway
After=network-online.target

[Service]
Type=simple
# Adjust the repo path; use the absolute node path (`command -v node`)
# if node is managed by nvm — user units get a minimal PATH.
ExecStart=/usr/bin/env node %h/Ontofelia/apps/cli/dist/index.js gateway run
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

`gateway run` keeps the process in the foreground so systemd supervises it directly. On SIGTERM or SIGINT it stops the channels and the scheduler, flushes every agent's queued memory writes, then stops the triplestore, bounded to a few seconds so a hung step cannot block the stop.

```bash
systemctl --user daemon-reload
systemctl --user enable --now ontofelia-gateway

# Without lingering, user units stop at logout and only start after login.
# Enable lingering so the gateway starts at boot and survives logout:
sudo loginctl enable-linger "$USER"
```

If you switch to the systemd unit, remove the cron entries first (see above).

For a system-wide deployment under a dedicated service user (recommended for servers), see the [systemd Service](#systemd-service) section below.

### macOS

`install.sh`'s cron path also works on macOS (recent versions may prompt you to grant `cron` Full Disk Access). The more idiomatic alternative is a launchd LaunchAgent in `~/Library/LaunchAgents` with `KeepAlive` running `node <repo>/apps/cli/dist/index.js gateway run` — or simply run `ontofelia gateway start` manually after a reboot.

## systemd Service

### Create the service file

```ini
# /etc/systemd/system/ontofelia.service
[Unit]
Description=Ontofelia Agent Gateway
After=network.target
Wants=network.target

[Service]
Type=simple
User=ontofelia
Group=ontofelia
WorkingDirectory=/opt/ontofelia
ExecStart=/usr/bin/node apps/cli/dist/index.js gateway run
Restart=always
RestartSec=5
Environment=NODE_ENV=production

# Security hardening
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=/home/ontofelia/.ontofelia
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

### Install and start

```bash
# Create user
sudo useradd -r -m -s /bin/bash ontofelia

# Copy application
sudo cp -r . /opt/ontofelia
sudo chown -R ontofelia:ontofelia /opt/ontofelia

# Initialize
sudo -u ontofelia node /opt/ontofelia/apps/cli/dist/index.js onboard

# Enable and start
sudo systemctl enable ontofelia
sudo systemctl start ontofelia
sudo systemctl status ontofelia
```

### View logs

```bash
sudo journalctl -u ontofelia -f
```

## Docker

Docker deployment is not supported at the moment. The earlier instructions were removed because they lost data (the volume path did not match the container user's home) and baked the gateway token into the image. Use the native installation described above.
Contributions of a correct non-root image that onboards at first start into a mounted volume and receives the token at runtime are welcome.

## Reverse Proxy (nginx)

If you want to expose Ontofelia behind a reverse proxy:

```nginx
# /etc/nginx/sites-available/ontofelia
server {
    listen 443 ssl http2;
    server_name ontofelia.example.com;

    ssl_certificate /etc/letsencrypt/live/ontofelia.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/ontofelia.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:18780;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # WebSocket timeout
        proxy_read_timeout 86400;
    }
}
```

> **Important:** When the reverse proxy runs on the same host, keep `gateway.bind` at `"loopback"`. Only switch it to `"lan"` (listens on all interfaces) when the gateway itself must be reachable over the network — a token is then mandatory.

## SSH Tunnel (Simplest Remote Access)

For personal use, an SSH tunnel is the simplest and most secure option:

```bash
# On your local machine
ssh -L 18780:127.0.0.1:18780 your-server

# Now access Ontofelia at http://localhost:18780
```

## Tailscale / VPN

Ontofelia works perfectly over Tailscale or any VPN:

```json5
// Bind to all interfaces (safe because Tailscale handles auth)
gateway: {
  bind: "lan",
  port: 18780
}
```

## Backup

### What to Back Up

| Path | Content | Priority |
|------|---------|----------|
| `~/.ontofelia/ontofelia.json5` | Configuration | Critical |
| `~/.ontofelia/auth.json` | OAuth tokens | Important |
| `~/.ontofelia/agents/` | Session index + chat transcripts | Important |
| `~/.ontofelia/triplestore/` | Knowledge graph (Oxigraph by default) | **Critical** |
| `~/.ontofelia/workspace/` | Agent workspace | Important |

### Backup Script

```bash
#!/bin/bash
BACKUP_DIR="/backups/ontofelia/$(date +%Y-%m-%d)"
mkdir -p "$BACKUP_DIR"

# Stop gateway for consistent backup
systemctl stop ontofelia

# Copy critical data
cp -r ~/.ontofelia/ontofelia.json5 "$BACKUP_DIR/"
cp -r ~/.ontofelia/agents/ "$BACKUP_DIR/agents/"
# Knowledge graph (contains the data of whichever backend is active)
cp -r ~/.ontofelia/triplestore/ "$BACKUP_DIR/triplestore/"
cp -r ~/.ontofelia/workspace/ "$BACKUP_DIR/workspace/"

# Restart
systemctl start ontofelia

echo "Backup complete: $BACKUP_DIR"
```

## Monitoring

### Health Check

```bash
curl http://127.0.0.1:18780/api/health
```

### Prometheus Metrics (Planned)

A `/metrics` endpoint for Prometheus is on the roadmap.

## Resource Requirements

| Component | RAM | CPU | Disk |
|-----------|-----|-----|------|
| Gateway (Node.js, incl. embedded Oxigraph) | ~150-250 MB | 1 core | Depends on graph size |
| Fuseki (Java, only if `backend = "fuseki"`) | ~200-400 MB | 1 core | Depends on data |
| SQLite | Minimal | Minimal | ~1 MB per 10K messages |
| **Total (Oxigraph)** | **~150-250 MB** | **1-2 cores** | **~500 MB** |
| **Total (Fuseki)** | **~400-600 MB** | **2 cores** | **~1 GB** |

For small to medium workloads (< 100K triples, < 50K messages), a VPS with 512 MB RAM and 1 core is enough with the embedded Oxigraph backend; the Fuseki sidecar adds the Java footprint.

## Production Checklist

Before running Ontofelia in a production environment or exposing it to the internet, ensure you have completed the following checklist:

- [ ] **Docker Sandboxing:** Ensure `sandbox.scope` is set to `"session"` or `"agent"` in `ontofelia.json5`. Avoid `scope: "off"` (NoopSandbox) in production.
- [ ] **Tool Allowlist:** Only enable the exact host-tools required. Explicitly set `tools.deny` for highly sensitive tools like `exec` if they are not needed.
- [ ] **Reverse Proxy & SSL:** Place Ontofelia behind a reverse proxy (e.g., Nginx or Caddy) with an SSL/TLS certificate (HTTPS/WSS).
- [ ] **Network Binding:** Keep `gateway.bind` at `"loopback"` if using a reverse proxy on the same host, or use a secure VPN like Tailscale if binding to `"lan"`.
- [ ] **Token Authentication:** Do not share the `ontofelia.json5` gateway token. Verify that Web UI and CLI use this token securely.
- [ ] **Plugin Security:** Keep `plugins.allowUntrusted` as `false` (default) and explicitly verify any plugins added to `plugins.trusted`.
- [ ] **Service User:** Run Ontofelia as a dedicated, unprivileged system user (e.g., `ontofelia`), never as `root`.
- [ ] **Backup Strategy:** Implement automated backups for the knowledge graph (`~/.ontofelia/triplestore/`) and the `ontofelia.json5` configuration.
