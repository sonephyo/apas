#!/usr/bin/env bash
# End-to-end smoke test for pasting images into terminal tabs.
#
# It runs everything locally and in isolation: its own apas-server on a free
# loopback port with its own database, and its own APAS daemon under a
# throwaway HOME. The terminal tab runs fake-agent.py in place of Claude
# Code, which behaves like Claude Code when an image path is pasted. Nothing
# touches your real ~/.config/apas, your daemon, your projects or any remote
# server, and nothing needs an account or the network.
#
# Usage:
#   scripts/smoke/terminal-image-paste/run.sh            # build, run, clean up
#   KEEP=1 scripts/smoke/terminal-image-paste/run.sh     # keep the work dir
#   SKIP_BUILD=1 ...                                     # use target/debug as built
#
# Needs: cargo, node 22 or later (for its WebSocket), python3, curl. tmux is
# used when present, as in production; without it the tab runs on a direct PTY.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
work="${SMOKE_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/apas-image-paste-smoke.XXXXXX")}"
mkdir -p "$work"
server_pid=""
saved_dir=""

say() { printf '\n== %s\n' "$*"; }

cleanup() {
  local status=$?
  set +e
  if [[ -f "$work/home/.config/apas/config.toml" ]]; then
    # Stop the isolated daemon by the pid it recorded, never by name: your
    # own daemon runs under the same user.
    for pid_file in "$work"/home/run/apas/daemon.pid; do
      [[ -f "$pid_file" ]] || continue
      pid="$(tr -dc '0-9' <"$pid_file")"
      if [[ -n "$pid" ]] && tr '\0' ' ' <"/proc/$pid/environ" 2>/dev/null | grep -q "HOME=$work/home "; then
        kill "$pid" 2>/dev/null
        for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
        kill -9 "$pid" 2>/dev/null
      fi
    done
  fi
  # A tab's pane host outlives its daemon by design. Its tmux server is
  # named for this run's project alone.
  if [[ -n "${project_id:-}" ]] && command -v tmux >/dev/null; then
    tmux -L "apas-$project_id" kill-server 2>/dev/null
  fi
  if [[ -n "$server_pid" ]]; then
    kill "$server_pid" 2>/dev/null
    wait "$server_pid" 2>/dev/null
  fi
  # The images this run saved, on this host's /var/tmp.
  if [[ -n "$saved_dir" && "$saved_dir" == /var/tmp/apas-pasted-images-* ]]; then
    rm -rf "$(dirname "$saved_dir")"
  fi
  if [[ "${KEEP:-0}" == 1 || $status -ne 0 ]]; then
    echo "Work directory kept: $work (server.log, home/run/apas/daemon.log)"
  else
    rm -rf "$work"
  fi
  exit $status
}
trap cleanup EXIT

if [[ "${SKIP_BUILD:-0}" != 1 ]]; then
  say "Building apas-server and apas"
  (cd "$repo" && cargo build -q -p apas-server -p apas)
fi
node_bin="$(command -v node || true)"
if [[ -z "$node_bin" ]]; then
  echo "node (22 or later) is required"
  exit 1
fi
server_bin="$repo/target/debug/apas-server"
cli_bin="$repo/target/debug/apas"

port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')"
secret() { python3 -c 'import secrets; print(secrets.token_hex(24))'; }

say "Starting an isolated server on 127.0.0.1:$port"
mkdir -p "$work/data"
umask 077
cat >"$work/apas-server.toml" <<EOF
[server]
host = "127.0.0.1"
port = $port

[database]
path = "$work/data/apas.db"

[auth]
jwt_secret = "$(secret)"
token_expiry_hours = 2
self_signup_email_domains = ["example.test"]

[system_admin]
username = "admin"
bootstrap_password = "$(secret)"
EOF
umask 022
# `exec`, so the recorded pid is the server's own and cleanup stops it.
(cd "$work" && APAS_CONFIG="$work/apas-server.toml" RUST_LOG=info exec "$server_bin" >"$work/server.log" 2>&1) &
server_pid=$!
curl -fs --retry 30 --retry-all-errors --retry-delay 1 --max-time 2 "http://127.0.0.1:$port/health" >/dev/null || {
  echo "the server did not start; see $work/server.log"
  exit 1
}

say "Creating a test account"
password="$(secret)"
curl -fsS -X POST "http://127.0.0.1:$port/auth/register" -H 'content-type: application/json' \
  -d "{\"email\":\"smoke@example.test\",\"password\":\"$password\",\"name\":\"Smoke Test\"}" >/dev/null
curl -fsS -X POST "http://127.0.0.1:$port/auth/login" -H 'content-type: application/json' \
  -d "{\"email\":\"smoke@example.test\",\"password\":\"$password\"}" >"$work/login.json"
chmod 600 "$work/login.json"
token="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$work/login.json")"

say "Configuring an isolated APAS daemon (fake agent as Claude)"
export HOME="$work/home"
export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share" XDG_CACHE_HOME="$HOME/.cache"
export XDG_RUNTIME_DIR="$HOME/run"
# Keep any installed apas, claude or codex out of reach.
export PATH="/usr/local/bin:/usr/bin:/bin"
mkdir -p "$XDG_CONFIG_HOME/apas" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
cat >"$XDG_CONFIG_HOME/apas/config.toml" <<EOF
[remote]
server = "ws://127.0.0.1:$port"
token = "$token"

[local]
claude_path = "$here/fake-agent.py"

[summaries]
enabled = false
EOF
chmod 600 "$XDG_CONFIG_HOME/apas/config.toml"

project="$work/project"
mkdir -p "$project"
# `apas register` records the project and starts the daemon; it never
# starts the project. Plain `apas` would also try to update itself.
(cd "$project" && "$cli_bin" register "$project" >"$work/register.log" 2>&1) || {
  cat "$work/register.log"
  exit 1
}
project_id="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$project/.apas")"
echo "project $project_id"
for _ in $(seq 1 50); do [[ -f "$XDG_RUNTIME_DIR/apas/daemon.pid" ]] && break; sleep 0.2; done

say "Running the browser half"
"$node_bin" "$here/client.mjs" "ws://127.0.0.1:$port/ws/web" "$work/login.json" "$project_id" | tee "$work/client.log"
status=${PIPESTATUS[0]}
saved_dir="$(sed -n 's/^SAVED_DIR=//p' "$work/client.log" | tail -1)"
exit "$status"
