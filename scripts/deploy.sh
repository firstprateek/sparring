#!/bin/bash
# Deploy Sparring to ~/apps/sparring, (re)start its launchd service, and ensure Tailscale Serve :7443.
# Written for macOS bash 3.2; refuses to deploy unless the checkout is clean and at origin/main.
# From the VM: `ssh mac sparring-deploy`.
#
# Safe build: the gates (install, check, typecheck, test, build) run in a staging copy,
# ~/apps/sparring-staging. Only when they all pass is the source synced to the live ~/apps/sparring,
# where install + build run again (same source, so deterministic) before the service is restarted.
# A failing gate therefore never touches the live files or the running daemon.

set -euo pipefail
export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

die() { echo "deploy.sh: $*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "must run on macOS (Darwin)"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
APP_DIR="$HOME/apps/sparring"
STAGE_DIR="$HOME/apps/sparring-staging"
CONFIG="$HOME/.sparring/config.json"
SERVE_PORT=7443

[ -d "$REPO_DIR/.git" ] || die "not a git checkout: $REPO_DIR"
for tool in bun pnpm node git rsync; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool not found in PATH ($PATH)"
done

git -C "$REPO_DIR" fetch -q origin main || die "git fetch origin main failed"
[ "$(git -C "$REPO_DIR" rev-parse --abbrev-ref HEAD)" = "main" ] || die "checkout must be on main"
[ -z "$(git -C "$REPO_DIR" status --porcelain --untracked-files=no)" ] || die "checkout has uncommitted changes"
[ "$(git -C "$REPO_DIR" rev-parse HEAD)" = "$(git -C "$REPO_DIR" rev-parse origin/main)" ] \
  || die "HEAD is not at origin/main (push or pull first)"
SHA="$(git -C "$REPO_DIR" rev-parse --short HEAD)"

TAILSCALE=""
if command -v tailscale >/dev/null 2>&1; then
  TAILSCALE="$(command -v tailscale)"
elif [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]; then
  TAILSCALE="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
else
  die "tailscale CLI not found"
fi

sync_source() {
  rsync -a --delete \
    --exclude '.git' \
    --exclude 'node_modules' \
    --exclude 'dist' \
    --exclude 'apps/desktop/src-tauri/target' \
    --exclude 'apps/desktop/src-tauri/gen' \
    --exclude 'apps/web/public/app' \
    --exclude '.DS_Store' \
    --exclude '.env*' \
    --exclude '*.log' \
    "$REPO_DIR/" "$1/"
}

mkdir -p "$APP_DIR" "$STAGE_DIR" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"

echo "== staging gates ($STAGE_DIR)"
sync_source "$STAGE_DIR"
(
  cd "$STAGE_DIR"
  pnpm install --frozen-lockfile
  pnpm check
  pnpm typecheck
  pnpm test
  pnpm build
) || die "gates failed in staging; the running daemon and $APP_DIR were not touched"

echo "== live copy ($APP_DIR)"
sync_source "$APP_DIR"
(
  cd "$APP_DIR"
  pnpm install --frozen-lockfile
  pnpm build
)

# First run creates ~/.sparring/config.json (mode 0600, token, default hosts).
(cd "$APP_DIR" && bun -e 'import { loadConfig } from "./apps/daemon/src/config.ts"; loadConfig();')

# Make sure `hosts` lists this Mac's Tailscale name. Rewrites only `hosts`; never prints the file.
DNS="$("$TAILSCALE" status --json | bun -e 'const s = JSON.parse(await Bun.stdin.text()); console.log(String(s.Self?.DNSName ?? "").replace(/\.$/, ""));')"
[ -n "$DNS" ] || die "could not read this Mac's Tailscale DNS name (is Tailscale up?)"
SPARRING_HOST="$DNS:$SERVE_PORT" CONFIG_PATH="$CONFIG" bun -e '
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
const path = process.env.CONFIG_PATH, host = process.env.SPARRING_HOST;
const cfg = JSON.parse(readFileSync(path, "utf8"));
if (Array.isArray(cfg.hosts) && cfg.hosts.includes(host)) {
  console.log("config hosts already include " + host);
} else {
  cfg.hosts = [...(Array.isArray(cfg.hosts) ? cfg.hosts : []), host];
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  console.log("config hosts now include " + host);
}
'

# Re-renders the plist (pointing at $APP_DIR, since service.ts takes REPO from its own location),
# boots out the old job, bootstraps it (a fresh start, so it re-reads config), and waits until the
# daemon answers with the new build; exits non-zero if it never does.
echo "== service"
(cd "$APP_DIR" && bun tools/service.ts install)
PORT="$(CONFIG_PATH="$CONFIG" bun -e 'console.log(JSON.parse(await Bun.file(process.env.CONFIG_PATH).text()).port ?? 7421)')"

SERVE_STATUS="$("$TAILSCALE" serve status 2>&1 || true)"
if printf '%s\n' "$SERVE_STATUS" | grep -qE "https://[^[:space:]]+:$SERVE_PORT([[:space:]]|\$)"; then
  if printf '%s\n' "$SERVE_STATUS" | awk -v p="$SERVE_PORT" -v t="http://127.0.0.1:$PORT" '
    index($0, "https://") == 1 { in_block = ($0 ~ (":" p "([ ]|$)")) ; next }
    in_block && index($0, t) { ok = 1 }
    END { exit(ok ? 0 : 1) }
  '; then
    echo "Tailscale Serve :$SERVE_PORT -> http://127.0.0.1:$PORT already active."
  else
    die "Tailscale Serve port $SERVE_PORT is already bound to another target; check 'tailscale serve status'"
  fi
else
  "$TAILSCALE" serve --bg --https=$SERVE_PORT "http://127.0.0.1:$PORT"
fi

echo "Deployed Sparring at $SHA."
echo "URL: https://$DNS:$SERVE_PORT"
if ! CONFIG_PATH="$CONFIG" bun -e 'const c = JSON.parse(await Bun.file(process.env.CONFIG_PATH).text()); process.exit(c.claude_oauth_token ? 0 : 1)'; then
  echo "WARNING: claude_oauth_token is not set in ~/.sparring/config.json; the coach needs it."
fi
