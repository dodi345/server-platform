#!/usr/bin/env bash
# Pasang atau perbarui server-platform: dbus, Caddy, Node.js untuk perintah `app`, perintah `app`, user deploy,
# template systemd, agent panel, timer backup, config Caddy, lalu runtime app (`app runtime ensure`). Aman dijalankan
# ulang dan tidak pernah bertanya. Perbarui platform:
#
#   cd /opt/server-platform && sudo git pull && sudo bash setup/install.sh
#
# Opsi: --runtime <daftar> (mis. node:24,php:8.6,go, atau none) menambah runtime app; tidak pernah mencopot. Tanpa
# --runtime: runtime yang tercatat di /etc/server-platform/setup.json (server lama tanpa file itu: node:24,python:3.12).
# Server harus khusus untuk platform: berhenti kalau port 80/443 dipakai program lain.
# shellcheck source-path=SCRIPTDIR
set -Eeuo pipefail

NODE_MAJOR=24
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$(dirname "$HERE")"
LIB=/usr/local/lib/server-platform
# shellcheck source=lib/choices.sh
. "$HERE/lib/choices.sh"
# shellcheck source=lib/ui.sh
. "$HERE/lib/ui.sh"

# SP_DRY_RUN=1 (seam test): cek port lalu cetak rencana langkah; tidak mengubah apa pun.
DRY_RUN="${SP_DRY_RUN:-0}"
SETUP_JSON="${SP_SETUP_JSON:-/etc/server-platform/setup.json}"
export DEBIAN_FRONTEND=noninteractive

die() {
  printf '%s✗ %s%s\n' "$UI_RED" "$*" "$UI_RESET" >&2
  exit 1
}

# ---------------------------------------------------------------- langkah (dijalankan ui_step di proses latar)

# dbus dibutuhkan systemd-run untuk sudo app exec.
step_dbus() {
  if ! dpkg -s dbus > /dev/null 2>&1; then
    apt-get update -q
    apt-get -y -q install dbus
  fi
  systemctl start dbus.socket dbus.service 2> /dev/null || true
}

# Caddy dari repo resmi caddyserver.com.
step_caddy() {
  if ! command -v caddy > /dev/null; then
    apt-get update -q
    apt-get -y -q install debian-keyring debian-archive-keyring apt-transport-https curl gnupg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
      | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
      > /etc/apt/sources.list.d/caddy-stable.list
    chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -q
    apt-get -y -q install caddy
  fi
  caddy version
}

# Node milik platform (NodeSource, /usr/bin/node): menjalankan perintah app, app-deploy, app-agent. Runtime app ada
# terpisah di /opt/runtimes (app runtime ensure).
step_node() {
  if [[ "$(node --version 2> /dev/null | sed -E 's/^v([0-9]+).*/\1/')" != "$NODE_MAJOR" ]]; then
    install -d -m 0755 /etc/apt/keyrings
    curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
      | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
    echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
      > /etc/apt/sources.list.d/nodesource.list
    apt-get update -q
    apt-get -y -q install nodejs
  fi
  if [[ "$(command -v node)" != /usr/bin/node ]]; then
    echo "node harus di /usr/bin/node (dipakai template systemd)"
    return 1
  fi
  node --version
}

step_cli() {
  rm -rf "$LIB.new"
  mkdir -p "$LIB.new"
  cp -R "$SRC/bin" "$SRC/lib" "$SRC/package.json" "$LIB.new/"
  chown -R root:root "$LIB.new"
  chmod -R go-w "$LIB.new"
  chmod 755 "$LIB.new"/bin/*
  rm -rf "$LIB"
  mv "$LIB.new" "$LIB"
  local cmd
  for cmd in app app-deploy app-deploy-ssh app-agent; do
    ln -sfn "$LIB/bin/$cmd" "/usr/local/bin/$cmd"
  done
}

# User deploy hanya untuk GitHub Actions: tanpa password, key per app.
step_deploy_user() {
  if ! id deploy > /dev/null 2>&1; then
    useradd --create-home --shell /bin/sh deploy
  fi
  usermod -p '*' deploy # tanpa password, tapi tidak dikunci (login dengan key tetap bisa)
  install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
  touch /home/deploy/.ssh/authorized_keys
  chown deploy:deploy /home/deploy/.ssh/authorized_keys
  chmod 600 /home/deploy/.ssh/authorized_keys
}

# deploy hanya boleh menjalankan app-deploy.
step_sudoers() {
  local tmp
  tmp="$(mktemp)"
  echo 'deploy ALL=(root) NOPASSWD: /usr/local/bin/app-deploy' > "$tmp"
  if ! visudo -cqf "$tmp"; then
    rm -f "$tmp"
    echo "sudoers tidak valid"
    return 1
  fi
  install -m 440 "$tmp" /etc/sudoers.d/server-platform
  rm -f "$tmp"
}

step_units() {
  install -m 644 "$SRC/systemd/app@.service" /etc/systemd/system/app@.service
  install -m 644 "$SRC/systemd/app-worker@.service" /etc/systemd/system/app-worker@.service
  systemctl daemon-reload
}

# Agent untuk panel: socket /run/server-platform/agent.sock, grup platform-agent.
step_agent() {
  getent group platform-agent > /dev/null || groupadd --system platform-agent
  install -m 644 "$SRC/systemd/server-platform-agent.socket" /etc/systemd/system/server-platform-agent.socket
  install -m 644 "$SRC/systemd/server-platform-agent@.service" /etc/systemd/system/server-platform-agent@.service
  systemctl daemon-reload
  systemctl enable --quiet server-platform-agent.socket
  systemctl restart server-platform-agent.socket
}

# Backup off-site: timer harian, aktif setelah sudo app backup-setup.
step_backup() {
  install -d -m 700 /etc/server-platform /var/lib/server-platform
  install -d -m 711 /var/tmp/server-platform-backup
  install -m 644 "$SRC/systemd/server-platform-backup.service" /etc/systemd/system/server-platform-backup.service
  install -m 644 "$SRC/systemd/server-platform-backup.timer" /etc/systemd/system/server-platform-backup.timer
  systemctl daemon-reload
  systemctl enable --quiet --now server-platform-backup.timer
}

step_caddy_config() {
  install -d -m 755 /etc/caddy/sites /srv/apps
  if ! cmp -s "$SRC/caddy/Caddyfile" /etc/caddy/Caddyfile; then
    if [[ -f /etc/caddy/Caddyfile ]]; then cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak-$(date +%Y%m%d%H%M%S)"; fi
    install -m 644 "$SRC/caddy/Caddyfile" /etc/caddy/Caddyfile
  fi
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  systemctl enable --quiet caddy
  systemctl reload-or-restart caddy
}

STEP_LABELS=(
  "dbus"
  "Caddy"
  "Node.js $NODE_MAJOR (untuk perintah app)"
  "Perintah app dan app-deploy"
  "User deploy"
  "sudoers untuk deploy"
  "Template systemd app@, app-worker@"
  "Agent untuk panel"
  "Timer backup"
  "Config Caddy"
)
STEP_FUNCS=(
  step_dbus
  step_caddy
  step_node
  step_cli
  step_deploy_user
  step_sudoers
  step_units
  step_agent
  step_backup
  step_caddy_config
)

# Langkah terakhir: runtime app. Output-nya tampil di layar apa adanya (juga ke log), termasuk peringatan "! ...".
run_ensure() {
  local rc=0
  printf '\n### Runtime app: app %s\n' "${ENSURE_ARGS[*]}" >> "$UI_LOG"
  if [[ "$UI_FANCY" == "1" ]]; then
    printf '  %s›%s Runtime app\n' "$UI_CYAN" "$UI_RESET"
  else
    printf '==> Runtime app\n'
  fi
  /usr/local/bin/app "${ENSURE_ARGS[@]}" < /dev/null 2>&1 | tee -a "$UI_LOG" | sed -u 's/^/    /' || rc=$?
  if [[ "$rc" != "0" ]]; then
    printf '  %s✗%s Runtime app gagal (kode %s)\nLog lengkap: %s\n' "$UI_RED" "$UI_RESET" "$rc" "$UI_LOG"
    exit "$rc"
  fi
}

# ---------------------------------------------------------------- utama

main() {
  local start title listening conflicts runtime="" i

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --runtime)
        sp_parse_args --runtime "${2:-}" # validasi sama dengan bootstrap.sh; salah = exit 2
        runtime="$OPT_RUNTIME"
        shift 2 ;;
      *)
        echo "opsi tidak dikenal: $1 (install.sh hanya menerima --runtime <daftar>)" >&2
        exit 2 ;;
    esac
  done
  ENSURE_ARGS=(runtime ensure)
  if [[ -n "$runtime" ]]; then ENSURE_ARGS+=(--runtime "$runtime"); fi

  # Dry-run tanpa SP_LOG: log di folder sementara (tidak butuh root), dihapus saat keluar.
  if [[ "$DRY_RUN" == "1" && -z "${SP_LOG:-}" ]]; then
    DRY_TMP="$(mktemp -d)"
    SP_LOG="$DRY_TMP/setup.log"
  fi
  ui_init
  if [[ -n "${DRY_TMP:-}" ]]; then
    # Rantai dengan trap EXIT dari ui_init (pemulihan kursor), jangan diganti.
    trap 'ui__restore; rm -rf -- "$DRY_TMP"' EXIT
  fi
  title="Pasang platform"
  if [[ -e "$SETUP_JSON" ]]; then title="Update platform"; fi
  ui_header "$title" "server-platform v$SP_VERSION"
  if [[ "$DRY_RUN" != "1" && $EUID -ne 0 ]]; then die "jalankan sebagai root (sudo)"; fi

  # Platform memegang port 80/443 (Caddy): berhenti sebelum mengubah apa pun kalau program lain memakainya.
  listening="$(ss -H -ltnp)" || die "ss -H -ltnp gagal; port 80/443 tidak bisa dicek"
  conflicts="$(sp_port_conflicts <<< "$listening")"
  if [[ -n "$conflicts" ]]; then
    die "port 80/443 dipakai ${conflicts//$'\n'/, }; server-platform butuh server khusus (lihat README)"
  fi

  if [[ "$DRY_RUN" == "1" ]]; then
    ui_rule "Langkah"
    printf '%s\n' "${STEP_LABELS[@]}"
    printf 'app %s\n' "${ENSURE_ARGS[*]}"
    exit 0
  fi

  # ui_step tidak boleh dipanggil di dalam if/||/&& (set -e di fungsi langkah jadi tidak berlaku).
  start="$(date +%s)"
  printf '\n'
  for i in "${!STEP_FUNCS[@]}"; do
    ui_step "${STEP_LABELS[i]}" -- "${STEP_FUNCS[i]}"
  done
  run_ensure

  printf '\n%s✓ server-platform terpasang (%s).%s Cek: sudo app list\n' \
    "$UI_GREEN" "$(ui_duration $(($(date +%s) - start)))" "$UI_RESET"
}

main "$@"
