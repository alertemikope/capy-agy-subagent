#!/usr/bin/env bash
# Installs the capy-agy remote MCP server on a Linux host (systemd), behind Caddy.
# Run as root:  sudo bash deploy/install.sh --domain agy.example.com --repo owner/name[:push] [--repo ...]
# Re-running is safe: existing users, tokens, keys and config are kept; new --repo entries are added.
# It never prints the bearer token. Read it yourself with: sudo cat /etc/capy-agy/bearer-token
set -euo pipefail

DOMAIN=""
PORT=8799
REF="main"
SRC=/opt/capy-agy-subagent
SVC_USER=capy-agy
SVC_HOME=/var/lib/capy-agy
ETC=/etc/capy-agy
CADDYFILE=/etc/caddy/Caddyfile
ADMIN="${SUDO_USER:-}"
REPOS=()
SKIP_CADDY=0
SKIP_LOGIN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    --repo) REPOS+=("$2"); shift 2 ;;
    --admin) ADMIN="$2"; shift 2 ;;
    --skip-caddy) SKIP_CADDY=1; shift ;;
    --skip-login) SKIP_LOGIN=1; shift ;;
    *) echo "Unknown option $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n==> %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run as root (sudo)"
[ "$(getconf LONG_BIT)" = 64 ] || die "a 64-bit OS is required (agy ships linux_amd64 and linux_arm64 only)"
command -v systemctl >/dev/null || die "systemd is required"
NODE="$(command -v node || true)"
[ -n "$NODE" ] || die "Node.js >= 20 is required (install it first, e.g. from nodejs.org or NodeSource)"
"$NODE" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || die "Node.js >= 20 is required ($NODE is $("$NODE" -v))"
command -v git >/dev/null || die "git is required"
say "Host: $(uname -srm), node $("$NODE" -v), $(git --version)"

say "Service user $SVC_USER"
if ! id "$SVC_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "$SVC_HOME" --shell /bin/bash --comment "capy-agy remote MCP server" "$SVC_USER"
fi
chmod 750 "$SVC_HOME"

say "Antigravity CLI (agy) for $SVC_USER"
if [ ! -x "$SVC_HOME/.local/bin/agy" ]; then
  sudo -u "$SVC_USER" -H bash -c 'curl -fsSL https://antigravity.google/cli/install.sh | bash'
fi
sudo -u "$SVC_USER" -H env AGY_CLI_DISABLE_AUTO_UPDATE=true "$SVC_HOME/.local/bin/agy" --version

say "Server code in $SRC ($REF)"
if [ ! -d "$SRC/.git" ]; then
  git clone -q --branch "$REF" https://github.com/alertemikope/capy-agy-subagent.git "$SRC"
else
  git -C "$SRC" fetch -q --tags origin && git -C "$SRC" checkout -q "$REF" && { git -C "$SRC" symbolic-ref -q HEAD >/dev/null && git -C "$SRC" pull -q --ff-only || true; }
fi
if [ -n "$ADMIN" ] && id "$ADMIN" >/dev/null 2>&1; then chown -R "$ADMIN": "$SRC"; fi
chmod -R go-w "$SRC"

say "Config in $ETC"
install -d -m 755 -o root -g "$SVC_USER" "$ETC" "$ETC/keys"
if [ ! -s "$ETC/bearer-token" ]; then
  umask 077
  head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' > "$ETC/bearer-token"
  umask 022
  echo "generated a new bearer token"
fi
chown root:root "$ETC/bearer-token"; chmod 600 "$ETC/bearer-token"
printf '%s' "$(cat "$ETC/bearer-token")" | sha256sum | cut -d' ' -f1 > "$ETC/bearer-token.sha256"
chown root:"$SVC_USER" "$ETC/bearer-token.sha256"; chmod 640 "$ETC/bearer-token.sha256"

[ -f "$ETC/config.json" ] || printf '{\n  "host": "127.0.0.1",\n  "port": %s,\n  "state_dir": "%s/state",\n  "token_sha256_file": "%s/bearer-token.sha256",\n  "repos": {}\n}\n' "$PORT" "$SVC_HOME" "$ETC" > "$ETC/config.json"
for spec in "${REPOS[@]}"; do
  name="${spec%%:*}"; push=false; [ "$spec" != "$name" ] && [ "${spec#*:}" = push ] && push=true
  [[ "$name" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "bad repo $name (want owner/name)"
  key="$ETC/keys/${name/\//__}"
  if [ ! -f "$key" ]; then ssh-keygen -q -t ed25519 -N '' -C "capy-agy@$(hostname) $name" -f "$key"; fi
  chown root:"$SVC_USER" "$key"; chmod 640 "$key"; chmod 644 "$key.pub"
  "$NODE" -e '
    const fs = require("fs"); const [f, name, key, push] = process.argv.slice(1);
    const c = JSON.parse(fs.readFileSync(f, "utf8")); c.repos ??= {};
    c.repos[name] = { ...(c.repos[name] ?? {}), url: "git@github.com:" + name + ".git", ssh_key: key, push: push === "true" };
    fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n");' "$ETC/config.json" "$name" "$key" "$push"
  echo "allowlisted $name (push: $push), deploy key: $key.pub"
done
chown root:"$SVC_USER" "$ETC/config.json"; chmod 640 "$ETC/config.json"

install -d -m 700 -o "$SVC_USER" -g "$SVC_USER" "$SVC_HOME/state"
if [ ! -s "$SVC_HOME/state/known_hosts" ]; then
  ssh-keyscan -t ed25519,ecdsa,rsa github.com 2>/dev/null > "$SVC_HOME/state/known_hosts" || true
  chown "$SVC_USER": "$SVC_HOME/state/known_hosts"; chmod 600 "$SVC_HOME/state/known_hosts"
fi

say "systemd unit capy-agy.service"
cat > /etc/systemd/system/capy-agy.service <<UNIT
[Unit]
Description=capy-agy remote MCP server (Antigravity CLI for Capy)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SVC_USER
Group=$SVC_USER
WorkingDirectory=$SVC_HOME
Environment=HOME=$SVC_HOME
Environment=PATH=$SVC_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin
Environment=AGY_CLI_DISABLE_AUTO_UPDATE=true
ExecStart=$NODE $SRC/bin/capy-agy-remote.mjs --config $ETC/config.json
Restart=on-failure
RestartSec=5
KillMode=control-group
TimeoutStopSec=20
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$SVC_HOME
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
MemoryMax=8G
TasksMax=1024

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable capy-agy.service >/dev/null
systemctl restart capy-agy.service

if [ -n "$ADMIN" ] && id "$ADMIN" >/dev/null 2>&1; then
  say "sudoers: let $ADMIN start/stop/restart capy-agy.service without a password"
  printf '%s ALL=(root) NOPASSWD: /usr/bin/systemctl restart capy-agy.service, /usr/bin/systemctl start capy-agy.service, /usr/bin/systemctl stop capy-agy.service\n' "$ADMIN" > /etc/sudoers.d/capy-agy.tmp
  if visudo -cf /etc/sudoers.d/capy-agy.tmp >/dev/null; then mv /etc/sudoers.d/capy-agy.tmp /etc/sudoers.d/capy-agy; chmod 440 /etc/sudoers.d/capy-agy; else rm -f /etc/sudoers.d/capy-agy.tmp; echo "sudoers rule skipped (visudo check failed)"; fi
fi

if [ "$SKIP_CADDY" = 0 ] && [ -n "$DOMAIN" ]; then
  say "Caddy site $DOMAIN -> 127.0.0.1:$PORT"
  command -v caddy >/dev/null || die "caddy is not installed (or pass --skip-caddy and proxy it yourself)"
  [ -f "$CADDYFILE" ] || die "$CADDYFILE not found"
  if grep -qE "^[[:space:]]*${DOMAIN}[[:space:]]*\{" "$CADDYFILE"; then
    echo "$DOMAIN already has a site block in $CADDYFILE; leaving it unchanged"
  else
    backup="$CADDYFILE.backup-avant-capy-agy-$(date -u +%Y%m%dT%H%M%SZ)"
    cp -p "$CADDYFILE" "$backup"
    cat >> "$CADDYFILE" <<SITE

# capy-agy remote MCP server (added by capy-agy-subagent deploy/install.sh)
$DOMAIN {
	@agy path /mcp /healthz
	handle @agy {
		reverse_proxy 127.0.0.1:$PORT
	}
	handle {
		respond 404
	}
	header -Server
}
SITE
    if caddy validate --config "$CADDYFILE" --adapter caddyfile >/tmp/capy-agy-caddy-validate.log 2>&1; then
      systemctl reload caddy
      echo "Caddyfile validated and Caddy reloaded (backup: $backup)"
    else
      cp -p "$backup" "$CADDYFILE"
      tail -5 /tmp/capy-agy-caddy-validate.log
      die "caddy validate failed; restored $backup"
    fi
  fi
fi

sleep 2
systemctl is-active --quiet capy-agy.service && echo "capy-agy.service is running" || { journalctl -u capy-agy.service -n 20 --no-pager; die "capy-agy.service failed to start"; }

if [ "$SKIP_LOGIN" = 0 ]; then
  if sudo -u "$SVC_USER" -H env AGY_CLI_DISABLE_AUTO_UPDATE=true "$SVC_HOME/.local/bin/agy" login --status >/dev/null 2>&1; then
    say "agy is already signed in for $SVC_USER"
  else
    say "Sign agy in for $SVC_USER now (Google sign-in; follow the prompts, then quit agy with /quit or Ctrl-C)"
    sudo -u "$SVC_USER" -i env AGY_CLI_DISABLE_AUTO_UPDATE=true "$SVC_HOME/.local/bin/agy" || true
  fi
fi

say "Done"
[ -n "$DOMAIN" ] && echo "MCP URL:   https://$DOMAIN/mcp"
echo "Token:     sudo cat $ETC/bearer-token   (run it yourself; header: Authorization: Bearer <token>)"
for pub in "$ETC"/keys/*.pub; do
  [ -f "$pub" ] || continue
  repo="$(basename "$pub" .pub | sed 's/__/\//')"
  echo "Deploy key for $repo (public; add it to the repo, with write access only if push is enabled):"
  cat "$pub"
done
echo "agy sign-in for $SVC_USER: $(sudo -u "$SVC_USER" -H env AGY_CLI_DISABLE_AUTO_UPDATE=true "$SVC_HOME/.local/bin/agy" login --status >/dev/null 2>&1 && echo signed in || echo NOT signed in - run: sudo -iu $SVC_USER agy)"
exit 0
