#!/usr/bin/env bash
# Setup awal server baru (Ubuntu 24.04 x86_64). Jalankan sebagai root setelah install ulang:
#
#   git clone https://github.com/dodi345/server-platform.git /opt/server-platform
#   bash /opt/server-platform/setup/bootstrap.sh --user <nama-user>
#
# Opsi (yang tidak diberikan ditanyakan lewat menu kalau dijalankan di terminal; tanpa terminal atau dengan --yes
# dipakai default, tanpa pertanyaan):
#   --user <nama>              user harian (sudo, login SSH); wajib
#   --runtime <daftar>         bahasa untuk app, mis. node:24,php:8.6,go, atau none (default node:24,python:3.12)
#   --swap <ukuran>|none       mis. 2G atau 512M (default: saran dari RAM; dilewati kalau server sudah punya swap)
#   --ssh-password yes|no      no = login SSH hanya dengan key (default yes)
#   --firewall yes|no          ufw: SSH, 80, 443 (default yes)
#   --fail2ban yes|no          (default yes)
#   --auto-updates yes|no      update keamanan otomatis (default yes)
#   --timezone <zona>|keep     (default Asia/Jakarta)
#   --yes                      tanpa pertanyaan
# Pilihan disimpan di /etc/server-platform/bootstrap.conf dan jadi default kalau dijalankan ulang. Aman dijalankan
# ulang. Isi: update sistem, user sudo, SSH tanpa root, pengamanan yang dipilih, swap, batas log, lalu install.sh.
# shellcheck source-path=SCRIPTDIR
set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/choices.sh
. "$HERE/lib/choices.sh"
# shellcheck source=lib/ui.sh
. "$HERE/lib/ui.sh"

# SP_DRY_RUN=1 (seam test): hanya ringkasan, pemeriksaan awal, dan rencana langkah; tidak mengubah apa pun.
DRY_RUN="${SP_DRY_RUN:-0}"
SETUP_JSON="${SP_SETUP_JSON:-/etc/server-platform/setup.json}"
BOOTSTRAP_CONF="${SP_BOOTSTRAP_CONF:-/etc/server-platform/bootstrap.conf}"
KEY_SOURCES="${SP_KEY_SOURCES-/root/.ssh/authorized_keys /home/ubuntu/.ssh/authorized_keys}"
NODE_PLATFORM=24 # sama dengan NODE_MAJOR di install.sh
SSHD_CONF=/etc/ssh/sshd_config.d/00-hardening.conf
export DEBIAN_FRONTEND=noninteractive

die() {
  printf '%s✗ %s%s\n' "$UI_RED" "$*" "$UI_RESET" >&2
  exit 1
}

in_list() { [[ ",$2," == *",$1,"* ]]; }
on_if() { if [[ "$1" == "$2" ]]; then echo on; else echo off; fi; }

lang_label() {
  case "$1" in
    node) echo "Node" ;;
    php) echo "PHP" ;;
    python) echo "Python" ;;
    go) echo "Go" ;;
    *) echo "$1" ;;
  esac
}

user_home() { { getent passwd "$1" || true; } | cut -d: -f6; }

# Akun yang sudah ada harus akun login biasa: UID >= 1000 dan shell bukan nologin/false. Akun sistem (www-data dsb.)
# tidak bisa login SSH, jadi setelah root diblokir pemilik terkunci. SP_PASSWD_ENTRY (test): baris passwd pengganti
# getent; kosong = user belum ada.
user_account_problem() {
  local user="$1" entry uid shell
  entry="${SP_PASSWD_ENTRY-$(getent passwd "$user" || true)}"
  if [[ -z "$entry" ]]; then return 0; fi
  IFS=: read -r _ _ uid _ _ _ shell <<< "$entry"
  if [[ "$uid" =~ ^[0-9]+$ ]] && (( 10#$uid >= 1000 )) && [[ "$shell" != */nologin && "$shell" != */false ]]; then
    return 0
  fi
  echo "user $user sudah ada sebagai akun sistem atau tanpa shell login (UID $uid, shell ${shell:-/bin/sh}): tidak bisa jadi user login harian; pakai nama user lain"
}

# Key akan disalin: sumber punya key, dan user belum ada atau belum punya key yang bisa dipakai login.
keys_to_copy() {
  local home
  local -a srcs
  read -r -a srcs <<< "$KEY_SOURCES"
  if [[ -z "$(sp_usable_keys "${srcs[@]}")" ]]; then return 1; fi
  home="$(user_home "$USER_NAME")"
  [[ -z "$home" || -z "$(sp_usable_keys "$home/.ssh/authorized_keys")" ]]
}

# Salin key dari KEY_SOURCES ke authorized_keys user yang sudah ada: tanpa duplikat (baris utuh), folder 700, file 600.
# Hanya kalau user belum punya key yang bisa dipakai login: key yang sudah diganti atau dicabut pemilik tidak
# ditambahkan lagi saat bootstrap dijalankan ulang.
copy_keys() {
  local user="$1" home group dest src line forced
  local -a srcs
  read -r -a srcs <<< "$KEY_SOURCES"
  home="$(user_home "$user")"
  group="$(id -gn "$user")"
  if [[ -z "$home" || ! -d "$home" ]]; then
    echo "! folder home $user tidak ada; key SSH tidak disalin"
    return 0
  fi
  dest="$home/.ssh/authorized_keys"
  if [[ -L "$home/.ssh" || -L "$dest" ]]; then
    echo "! $dest berupa symlink; key SSH tidak disalin"
    return 0
  fi
  if [[ -n "$(sp_usable_keys "$dest")" ]]; then return 0; fi
  install -d -m 700 -o "$user" -g "$group" "$home/.ssh"
  if [[ ! -f "$dest" ]]; then install -m 600 -o "$user" -g "$group" /dev/null "$dest"; fi
  if [[ -s "$dest" && -n "$(tail -c1 "$dest")" ]]; then printf '\n' >> "$dest"; fi
  for src in "${srcs[@]}"; do
    if [[ ! -f "$src" ]] || [[ "$src" -ef "$dest" ]]; then continue; fi
    forced="$(awk 'NF && $1 !~ /^#/ && $1 !~ /^(ssh-|ecdsa-|sk-)/ && /command=/' "$src" | wc -l)"
    if (( forced > 0 )); then
      echo "! $forced key dengan command= di $src tidak disalin (key itu hanya menjalankan perintah paksa, bukan untuk login)"
    fi
    while IFS= read -r line; do
      grep -qxF -- "$line" "$dest" || printf '%s\n' "$line" >> "$dest"
    done < <(sp_usable_keys "$src")
  done
  chown "$user:$group" "$dest"
  chmod 600 "$dest"
}

# ---------------------------------------------------------------- menu (hanya di terminal, tanpa --yes)

ask_runtime() {
  local lang label versions hint picked ver def result="" item
  local -a items=() vs=()
  for lang in node php python go; do
    versions="$(sp_runtime_versions "$lang")"
    hint="${versions// / · }"
    [[ -n "$hint" ]] || hint="tanpa runtime (program dibangun di GitHub)"
    printf -v label '%-8s' "$(lang_label "$lang")"
    if in_list "$lang" "$(runtime_langs "$CH_RUNTIME")"; then
      items+=("$lang|$label|$hint|on")
    else
      items+=("$lang|$label|$hint|off")
    fi
  done
  ui_multiselect picked "Bahasa untuk app" "${items[@]}"
  for lang in ${picked//,/ }; do
    read -r -a vs <<< "$(sp_runtime_versions "$lang")"
    if [[ ${#vs[@]} -eq 0 ]]; then
      result+="${result:+,}$lang"
      continue
    fi
    def="$(runtime_version "$lang" "$CH_RUNTIME")"
    [[ -n "$def" ]] || def="$(sp_runtime_default "$lang")"
    ver="${vs[0]}"
    if [[ ${#vs[@]} -gt 1 ]]; then
      items=()
      for item in "${vs[@]}"; do items+=("$item|$item||off"); done
      ui_select ver "Versi $(lang_label "$lang")" "$def" "${items[@]}"
    fi
    result+="${result:+,}$lang:$ver"
  done
  CH_RUNTIME="${result:-none}"
}

# "node:24,go" -> "node,go"
runtime_langs() {
  local item out=""
  for item in ${1//,/ }; do out+="${out:+,}${item%%:*}"; done
  echo "$out"
}

# runtime_version LANG LIST: versi LANG di LIST (kosong kalau tidak ada).
runtime_version() {
  local item
  for item in ${2//,/ }; do
    if [[ "$item" == "$1:"* ]]; then
      echo "${item#*:}"
      return 0
    fi
  done
  return 0
}

ask_swap() {
  local sug picked
  local -a items=()
  sug="$(sp_swap_suggestion "$SYS_RAM_MB")"
  items+=("none|Tanpa swap||off" "$sug|$(printf '%-10s' "$sug")|disarankan untuk RAM $(sp_ram_label "$SYS_RAM_MB")|off")
  if [[ "$sug" != "2G" ]]; then items+=("2G|2G||off"); fi
  if [[ "$CH_SWAP" != "none" && "$CH_SWAP" != "$sug" && "$CH_SWAP" != "2G" ]]; then
    items+=("$CH_SWAP|$(printf '%-10s' "$CH_SWAP")|pilihan sebelumnya|off")
  fi
  items+=("other|Ukuran lain…||off")
  ui_select picked "Swap" "$CH_SWAP" "${items[@]}"
  if [[ "$picked" == "other" ]]; then
    ui_input CH_SWAP "Ukuran swap" "$sug" '^([1-9][0-9]{0,4}M|[1-9][0-9]?G)$' "mis. 512M atau 3G"
  else
    CH_SWAP="$picked"
  fi
}

ask_security() {
  local picked keys hint
  local -a items=()
  if [[ -z "$OPT_SSH_PASSWORD" ]]; then
    keys="$(sp_count_keys "$USER_NAME")"
    hint="dianjurkan; $keys key SSH ditemukan"
    [[ "$keys" != "0" ]] || hint="butuh key SSH; belum ada key"
    items+=("ssh-key|Login SSH hanya dengan key|$hint|$(on_if "$CH_SSH_PASSWORD" no)")
  fi
  if [[ -z "$OPT_FIREWALL" ]]; then items+=("firewall|Firewall ufw|22, 80, 443|$(on_if "$CH_FIREWALL" yes)"); fi
  if [[ -z "$OPT_FAIL2BAN" ]]; then items+=("fail2ban|fail2ban|blokir IP setelah 5 gagal login|$(on_if "$CH_FAIL2BAN" yes)"); fi
  if [[ -z "$OPT_AUTO_UPDATES" ]]; then items+=("auto-updates|Update keamanan otomatis||$(on_if "$CH_AUTO_UPDATES" yes)"); fi
  if [[ ${#items[@]} -eq 0 ]]; then return 0; fi
  ui_multiselect picked "Pengamanan" "${items[@]}"
  if [[ -z "$OPT_SSH_PASSWORD" ]]; then
    if in_list ssh-key "$picked"; then CH_SSH_PASSWORD=no; else CH_SSH_PASSWORD=yes; fi
  fi
  if [[ -z "$OPT_FIREWALL" ]]; then
    if in_list firewall "$picked"; then CH_FIREWALL=yes; else CH_FIREWALL=no; fi
  fi
  if [[ -z "$OPT_FAIL2BAN" ]]; then
    if in_list fail2ban "$picked"; then CH_FAIL2BAN=yes; else CH_FAIL2BAN=no; fi
  fi
  if [[ -z "$OPT_AUTO_UPDATES" ]]; then
    if in_list auto-updates "$picked"; then CH_AUTO_UPDATES=yes; else CH_AUTO_UPDATES=no; fi
  fi
}

ask_choices() {
  if [[ -z "$OPT_RUNTIME" ]]; then ask_runtime; fi
  # Server yang sudah punya swap tidak diubah, jadi ukurannya tidak ditanyakan.
  if [[ -z "$OPT_SWAP" && -z "$SWAP_ACTIVE" ]]; then ask_swap; fi
  ask_security
  if [[ -z "$OPT_TIMEZONE" ]]; then
    printf '\n'
    ui_input CH_TIMEZONE "Zona waktu" "$CH_TIMEZONE" '^(keep|[A-Za-z_]+(/[A-Za-z0-9_+-]+)*)$' "mis. Asia/Jakarta, atau keep"
  fi
}

show_summary() {
  local swap ssh tz security=""
  if [[ "$CH_SWAP" == "none" ]]; then
    swap="tanpa swap"
  elif [[ -n "$SWAP_ACTIVE" ]]; then
    swap="$CH_SWAP (dilewati: server sudah punya swap)"
  else
    swap="$CH_SWAP"
  fi
  if [[ "$CH_SSH_PASSWORD" == "no" ]]; then ssh="key saja"; else ssh="password atau key"; fi
  ssh+=" · root tidak bisa login"
  if keys_to_copy; then ssh+=" · key disalin ke $USER_NAME"; fi
  if [[ "$CH_FIREWALL" == "yes" ]]; then security+="${security:+ · }ufw"; fi
  if [[ "$CH_FAIL2BAN" == "yes" ]]; then security+="${security:+ · }fail2ban"; fi
  if [[ "$CH_AUTO_UPDATES" == "yes" ]]; then security+="${security:+ · }update otomatis"; fi
  tz="$CH_TIMEZONE"
  [[ "$tz" != "keep" ]] || tz="tidak diubah"

  ui_rule "Ringkasan"
  ui_kv "Bahasa" "$(sp_runtime_summary "$CH_RUNTIME")"
  ui_kv "Swap" "$swap"
  ui_kv "SSH" "$ssh"
  ui_kv "Keamanan" "${security:-tidak ada}"
  ui_kv "Zona waktu" "$tz"
  ui_kv "Platform" "Caddy · Node $NODE_PLATFORM (untuk perintah app)"
}

# ---------------------------------------------------------------- langkah (dijalankan ui_step di proses latar)
# Fungsi langkah hanya membaca variabel global; yang diubah di dalamnya tidak kembali ke skrip ini.

step_update() {
  apt-get update -q
  apt-get -y -q -o Dpkg::Options::=--force-confold full-upgrade
  apt-get -y -q install curl git ca-certificates gnupg
}

step_timezone() {
  timedatectl set-timezone "$CH_TIMEZONE"
}

step_user() {
  if ! id "$USER_NAME" > /dev/null 2>&1; then
    # Password diminta sesudah langkah ini, langsung di terminal (set_password), bukan lewat adduser.
    adduser --disabled-password --gecos "" "$USER_NAME"
  fi
  usermod -aG sudo "$USER_NAME"
  # User yang sudah ada mendapat key sebelum pemeriksaan awal; di sini untuk user yang baru dibuat.
  if [[ "$USER_EXISTED" == "0" ]]; then copy_keys "$USER_NAME"; fi
}

step_ssh() {
  local home
  rm -f "$SSHD_CONF.prev" "$SSHD_CONF.new"
  if [[ "$CH_SSH_PASSWORD" == "no" ]]; then
    home="$(user_home "$USER_NAME")"
    if [[ -z "$(sp_usable_keys "$home/.ssh/authorized_keys")" ]]; then
      echo "PasswordAuthentication no butuh key SSH di $home/.ssh/authorized_keys, tapi tidak ada; SSH tidak diubah supaya tidak terkunci"
      return 1
    fi
  fi
  if [[ -f "$SSHD_CONF" ]]; then cp -p "$SSHD_CONF" "$SSHD_CONF.prev"; fi
  # File sementara tanpa akhiran .conf (tidak ikut dibaca sshd) lalu diganti sekaligus.
  cat > "$SSHD_CONF.new" << EOF
# server-platform (bootstrap.sh). Nama 00- supaya dibaca sebelum file bawaan (50-cloud-init.conf).
PermitRootLogin no
PasswordAuthentication $CH_SSH_PASSWORD
KbdInteractiveAuthentication no
MaxAuthTries 3
LoginGraceTime 30
EOF
  chmod 644 "$SSHD_CONF.new"
  mv -f "$SSHD_CONF.new" "$SSHD_CONF"
  if ! sshd -t; then
    if [[ -f "$SSHD_CONF.prev" ]]; then mv -f "$SSHD_CONF.prev" "$SSHD_CONF"; else rm -f "$SSHD_CONF"; fi
    echo "config sshd tidak valid; $SSHD_CONF dikembalikan seperti semula dan ssh tidak di-restart"
    return 1
  fi
  rm -f "$SSHD_CONF.prev"
  systemctl restart ssh
}

step_fail2ban() {
  dpkg -s fail2ban > /dev/null 2>&1 || apt-get -y -q install fail2ban
  cat > /etc/fail2ban/jail.local << 'EOF'
[sshd]
enabled  = true
backend  = systemd
maxretry = 5
findtime = 10m
bantime  = 1h
EOF
  systemctl enable --quiet fail2ban
  systemctl restart fail2ban
}

# Port tempat SSH benar-benar menerima login: Port dari sshd -T, port lokal sesi ini (SSH_CONNECTION), listener sshd
# menurut ss, dan ListenStream ssh.socket (Ubuntu 24.04: override di ssh.socket tidak terlihat oleh sshd -T).
ssh_ports() {
  {
    sshd -T 2> /dev/null | awk '$1 == "port" { print $2 }' || true
    if [[ -n "${SSH_CONNECTION:-}" ]]; then awk '{ print $4 }' <<< "$SSH_CONNECTION"; fi
    ss -H -ltnp 2> /dev/null | awk '/\("sshd",/ { n = split($4, a, ":"); print a[n] }' || true
    systemctl show -p Listen --value ssh.socket 2> /dev/null | awk '{ n = split($1, a, ":"); print a[n] }' || true
  } | { grep -xE '[0-9]{1,5}' || true; } | sort -un
}

step_firewall() {
  local port
  dpkg -s ufw > /dev/null 2>&1 || apt-get -y -q install ufw
  ufw allow OpenSSH > /dev/null
  # Semua port SSH dibuka sebelum ufw diaktifkan, supaya sesi dan login SSH berikutnya tidak terkunci.
  for port in $(ssh_ports); do
    if [[ "$port" != "22" ]]; then ufw allow "$port/tcp" > /dev/null; fi
  done
  ufw allow 80/tcp > /dev/null
  ufw allow 443/tcp > /dev/null
  ufw --force enable
}

step_auto_updates() {
  dpkg -s unattended-upgrades > /dev/null 2>&1 || apt-get -y -q install unattended-upgrades
  cat > /etc/apt/apt.conf.d/20auto-upgrades << 'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
}

# Hanya dijalankan kalau server belum punya swap; swappiness hanya untuk swap yang dibuat di sini.
step_swap() {
  fallocate -l "$CH_SWAP" /swapfile
  chmod 600 /swapfile
  mkswap /swapfile > /dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  echo 'vm.swappiness=10' > /etc/sysctl.d/99-swap.conf
  sysctl -q --system
}

step_journald() {
  mkdir -p /etc/systemd/journald.conf.d
  printf '[Journal]\nSystemMaxUse=200M\n' > /etc/systemd/journald.conf.d/00-size.conf
  systemctl restart systemd-journald
}

add_step() {
  STEP_LABELS+=("$1")
  STEP_FUNCS+=("$2")
}

plan_steps() {
  STEP_LABELS=() STEP_FUNCS=()
  add_step "Update sistem" step_update
  if [[ "$CH_TIMEZONE" != "keep" ]]; then add_step "Zona waktu $CH_TIMEZONE" step_timezone; fi
  add_step "User $USER_NAME (sudo, key SSH)" step_user
  if [[ "$CH_SSH_PASSWORD" == "no" ]]; then
    add_step "SSH: key saja, tanpa login root" step_ssh
  else
    add_step "SSH: password/key, tanpa login root" step_ssh
  fi
  if [[ "$CH_FAIL2BAN" == "yes" ]]; then add_step "fail2ban (5 gagal = blokir 1 jam)" step_fail2ban; fi
  if [[ "$CH_FIREWALL" == "yes" ]]; then add_step "Firewall ufw (SSH, 80, 443)" step_firewall; fi
  if [[ "$CH_AUTO_UPDATES" == "yes" ]]; then add_step "Update keamanan otomatis" step_auto_updates; fi
  if [[ "$CH_SWAP" != "none" && -z "$SWAP_ACTIVE" ]]; then add_step "Swap $CH_SWAP" step_swap; fi
  add_step "Batas log journald (200 MB)" step_journald
}

# Password user (untuk sudo, dan login SSH kalau dipilih) langsung di terminal: tidak lewat ui_step, tidak masuk log.
set_password() {
  local why="sudo"
  if [[ "$(sp_passwd_status "$USER_NAME")" == "P" ]]; then return 0; fi
  if [[ "$CH_SSH_PASSWORD" == "yes" ]]; then why="sudo dan login SSH"; fi
  printf '\nUser %s belum punya password (untuk %s):\n' "$USER_NAME" "$why"
  passwd "$USER_NAME" || die "password $USER_NAME belum dibuat; jalankan bootstrap.sh lagi"
}

# ---------------------------------------------------------------- utama

main() {
  local start title problem problems line reboot i

  # 1. Tampilan. Dry-run tanpa SP_LOG: log di folder sementara (tidak butuh root), dihapus saat keluar.
  if [[ "$DRY_RUN" == "1" && -z "${SP_LOG:-}" ]]; then
    DRY_TMP="$(mktemp -d)"
    SP_LOG="$DRY_TMP/setup.log"
  fi
  ui_init
  if [[ -n "${DRY_TMP:-}" ]]; then
    # Rantai dengan trap EXIT dari ui_init (pemulihan kursor), jangan diganti.
    trap 'ui__restore; rm -rf -- "$DRY_TMP"' EXIT
  fi

  # 2–3. Opsi dan sistem. Sistem yang tidak didukung berhenti di sini, sebelum apa pun.
  sp_parse_args "$@"
  sp_detect_system
  title="Setup server baru"
  if [[ -e "$SETUP_JSON" ]]; then title="Update platform"; fi
  ui_header "$title" "${SYS_OS_PRETTY:-?} · $SYS_CPUS CPU · $(sp_ram_label "$SYS_RAM_MB") RAM"
  sp_check_supported || exit 1
  [[ -n "$OPT_USER" ]] || die "wajib: --user <nama-user> (user untuk login harian)"
  if [[ "$OPT_USER" == "root" ]]; then
    die "--user root tidak bisa: setelah bootstrap root tidak bisa login lewat SSH; pakai user lain (mis. --user budi)"
  fi
  USER_NAME="$OPT_USER"
  problem="$(user_account_problem "$USER_NAME")"
  [[ -z "$problem" ]] || die "$problem"

  # 4. Root.
  if [[ "$DRY_RUN" != "1" && $EUID -ne 0 ]]; then die "jalankan sebagai root"; fi

  # 5–7. Pilihan, menu, ringkasan.
  sp_load_defaults
  SWAP_ACTIVE="$(swapon --show --noheadings 2> /dev/null || true)"
  IS_TTY=0
  if [[ -t 0 ]]; then IS_TTY=1; fi
  if [[ "$UI_FANCY" == "1" && -z "$OPT_YES" ]]; then ask_choices; fi
  show_summary
  if [[ "$IS_TTY" == "1" && -z "$OPT_YES" ]]; then
    printf '\n'
    ui_confirm "Lanjut?" || die "dibatalkan; tidak ada yang diubah"
  fi
  start="$(date +%s)"

  # 8. Key SSH untuk user yang sudah ada (satu-satunya perubahan sebelum pemeriksaan awal), supaya jumlah key benar.
  USER_EXISTED=0
  if id "$USER_NAME" > /dev/null 2>&1; then USER_EXISTED=1; fi
  if [[ "$DRY_RUN" != "1" && "$USER_EXISTED" == "1" ]]; then copy_keys "$USER_NAME"; fi

  # 9. Pemeriksaan awal: berhenti sebelum mengubah sistem kalau bisa macet atau mengunci.
  if ! problems="$(sp_preflight "$USER_NAME" "$IS_TTY" "$(sp_passwd_status "$USER_NAME")" "$(sp_count_keys "$USER_NAME")" "$CH_SSH_PASSWORD")"; then
    while IFS= read -r line; do
      if [[ -n "$line" ]]; then printf '%s✗ %s%s\n' "$UI_RED" "$line" "$UI_RESET" >&2; fi
    done <<< "$problems"
    exit 1
  fi

  plan_steps
  if [[ "$DRY_RUN" == "1" ]]; then
    ui_rule "Langkah"
    printf '%s\n' "${STEP_LABELS[@]}"
    printf 'install.sh --runtime %s\n' "$CH_RUNTIME"
    exit 0
  fi

  # 10. Langkah. ui_step tidak boleh dipanggil di dalam if/||/&& (set -e di fungsi langkah jadi tidak berlaku).
  printf '\n'
  for i in "${!STEP_FUNCS[@]}"; do
    ui_step "${STEP_LABELS[i]}" -- "${STEP_FUNCS[i]}"
    if [[ "${STEP_FUNCS[i]}" == "step_user" ]]; then set_password; fi
  done

  # 11–12. Simpan pilihan, lalu pasang platform.
  if [[ ! -d "$(dirname "$BOOTSTRAP_CONF")" ]]; then install -d -m 700 "$(dirname "$BOOTSTRAP_CONF")"; fi
  sp_save_choices "$BOOTSTRAP_CONF"
  bash "$HERE/install.sh" --runtime "$CH_RUNTIME"

  # 13. Selesai.
  reboot="Tidak perlu reboot."
  if [[ -f /var/run/reboot-required ]]; then reboot="Server minta reboot: sudo reboot"; fi
  ui_done "$start" \
    "1. Dari terminal LAIN di laptop, tes: ssh $USER_NAME@<ip-server>  lalu  sudo -v" \
    "   (root sudah tidak bisa login lewat SSH; jangan tutup sesi ini sebelum tes berhasil)" \
    "2. $reboot" \
    "3. Daftarkan app: sudo app register <nama-app>"
}

# Di-source (test fungsi langkah dengan perintah palsu): hanya definisi, main tidak jalan.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
