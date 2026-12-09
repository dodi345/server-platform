# shellcheck shell=bash
# shellcheck disable=SC2034  # SP_VERSION, SYS_*, OPT_*, CH_* dipakai oleh setup/bootstrap.sh dan setup/install.sh
# Pilihan setup server-platform: opsi baris perintah, deteksi sistem, default, dan pemeriksaan awal.
# Dipakai (di-source) oleh setup/bootstrap.sh dan setup/install.sh. Tidak pernah source/eval file apa pun.

SP_VERSION="1.9"

# Folder repo, untuk katalog runtime bawaan (<repo>/lib/runtimes.txt).
SP__LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SP__REPO_DIR="$(dirname "$(dirname "$SP__LIB_DIR")")"

# Nilai bawaan variabel override (dibaca saat dipakai, jadi test bisa mengubahnya).
sp__catalog() { printf '%s' "${SP_CATALOG:-$SP__REPO_DIR/lib/runtimes.txt}"; }

# ---------------------------------------------------------------- sistem

sp_detect_system() {
  local osr="${SP_OS_RELEASE:-/etc/os-release}" mem="${SP_MEMINFO:-/proc/meminfo}" kb
  SYS_OS_ID="" SYS_OS_VERSION="" SYS_OS_PRETTY=""
  if [[ -r "$osr" ]]; then
    SYS_OS_ID="$(sed -n 's/^ID=//p' "$osr" | head -n1 | tr -d '"')"
    SYS_OS_VERSION="$(sed -n 's/^VERSION_ID=//p' "$osr" | head -n1 | tr -d '"')"
    SYS_OS_PRETTY="$(sed -n 's/^PRETTY_NAME=//p' "$osr" | head -n1 | tr -d '"')"
  fi
  SYS_ARCH="${SP_ARCH:-$(uname -m)}"
  SYS_CPUS="${SP_NPROC:-$(nproc)}"
  kb=0
  [[ -r "$mem" ]] && kb="$(awk '/^MemTotal:/ {print $2; exit}' "$mem")"
  SYS_RAM_MB=$(( ${kb:-0} / 1024 ))
}

sp_check_supported() {
  if [[ "$SYS_OS_ID" == "ubuntu" && "$SYS_OS_VERSION" == "24.04" && "$SYS_ARCH" == "x86_64" ]]; then
    return 0
  fi
  echo "server-platform hanya untuk Ubuntu 24.04 x86_64; server ini ${SYS_OS_PRETTY:-tidak dikenal} $SYS_ARCH" >&2
  return 1
}

# Di bawah 768 MB tampil apa adanya; selain itu dibulatkan ke 0,5 GB terdekat.
sp_ram_label() {
  local mb="$1" halves
  if (( mb < 768 )); then
    echo "$mb MB"
    return 0
  fi
  halves=$(( (mb + 256) / 512 ))
  if (( halves % 2 == 0 )); then
    echo "$(( halves / 2 )) GB"
  else
    echo "$(( halves / 2 )).5 GB"
  fi
}

# SwapFaq Ubuntu tanpa hibernasi: G <= 1 -> 1G, selain itu round(sqrt(G)).
sp_swap_suggestion() {
  local mb="$1" g
  g=$(( (mb + 512) / 1024 ))
  (( g < 1 )) && g=1
  if (( g <= 1 )); then
    echo "1G"
  else
    awk -v g="$g" 'BEGIN { printf "%dG\n", int(sqrt(g) + 0.5) }'
  fi
}

# ---------------------------------------------------------------- katalog runtime

# Baris katalog: "<bahasa> <versi...>", "-" = tanpa versi; baris kosong dan "#" diabaikan (sama dengan lib/runtime.js).
sp_runtime_versions() {
  local cat
  cat="$(sp__catalog)"
  [[ -r "$cat" ]] || return 0
  awk -v lang="$1" '
    $1 == "" || $1 ~ /^#/ { next }
    $1 == lang {
      # baris ganda: yang terakhir menang (sama dengan readCatalog di lib/runtime.js)
      res = ""; sep = ""
      for (i = 2; i <= NF; i++) if ($i != "-") { res = res sep $i; sep = " " }
      found = 1
    }
    END { if (found) print res }' "$cat" | sed '/^$/d'
}

sp_runtime_default() {
  local v
  read -r -a v <<< "$(sp_runtime_versions "$1")"
  [[ ${#v[@]} -gt 0 ]] && echo "${v[${#v[@]}-1]}"
  return 0
}

sp__lang_known() {
  local cat
  cat="$(sp__catalog)"
  [[ -r "$cat" ]] || return 1
  awk -v lang="$1" '$1 != "" && $1 !~ /^#/ && $1 == lang { found = 1 } END { exit found ? 0 : 1 }' "$cat"
}

sp__runtime_valid() {
  local list="$1" item lang ver versions v ok
  [[ "$list" == "none" ]] && return 0
  [[ -n "$list" ]] || return 1
  local IFS=','
  local -a items
  read -r -a items <<< "$list"
  IFS=$' \t\n'
  for item in "${items[@]}"; do
    lang="${item%%:*}"
    ver=""
    [[ "$item" == *:* ]] && ver="${item#*:}"
    sp__lang_known "$lang" || return 1
    versions="$(sp_runtime_versions "$lang")"
    if [[ -z "$versions" ]]; then
      [[ -z "$ver" && "$item" != *:* ]] || return 1
    else
      [[ -n "$ver" ]] || return 1
      ok=1
      for v in $versions; do [[ "$v" == "$ver" ]] && ok=0; done
      (( ok == 0 )) || return 1
    fi
  done
  return 0
}

# ---------------------------------------------------------------- validasi opsi

# sp__valid NAMA NILAI: NAMA = user, runtime, swap, ssh-password, firewall, fail2ban, auto-updates, timezone.
sp__valid() {
  local name="$1" value="$2"
  case "$name" in
    user)
      [[ "$value" =~ ^[a-z][a-z0-9_-]{1,31}$ ]] || return 1
      [[ "$value" == "deploy" || "$value" == app-* ]] && return 1
      return 0 ;;
    runtime) sp__runtime_valid "$value" ;;
    swap) [[ "$value" =~ ^([1-9][0-9]{0,4}M|[1-9][0-9]?G|none)$ ]] ;;
    ssh-password | firewall | fail2ban | auto-updates) [[ "$value" == "yes" || "$value" == "no" ]] ;;
    timezone) [[ "$value" == "keep" || "$value" =~ ^[A-Za-z_]+(/[A-Za-z0-9_+-]+)*$ ]] ;;
    *) return 1 ;;
  esac
}

sp__hint() {
  case "$1" in
    user) echo "huruf kecil, angka, - dan _; bukan deploy atau app-*" ;;
    runtime) echo "mis. node:24,php:8.6,go, atau none" ;;
    swap) echo "mis. 2G, 512M, atau none" ;;
    timezone) echo "mis. Asia/Jakarta, atau keep" ;;
    *) echo "yes atau no" ;;
  esac
}

# Isi OPT_* dari argumen. Opsi salah atau tidak dikenal: pesan ke stderr dan exit 2.
sp_parse_args() {
  OPT_USER="" OPT_RUNTIME="" OPT_SWAP="" OPT_SSH_PASSWORD="" OPT_FIREWALL=""
  OPT_FAIL2BAN="" OPT_AUTO_UPDATES="" OPT_TIMEZONE="" OPT_YES=""
  local flag name value
  while [[ $# -gt 0 ]]; do
    flag="$1"
    case "$flag" in
      --yes | -y) OPT_YES=1; shift; continue ;;
      --user | --runtime | --swap | --ssh-password | --firewall | --fail2ban | --auto-updates | --timezone)
        name="${flag#--}"
        value="${2:-}"
        if ! sp__valid "$name" "$value"; then
          echo "opsi tidak valid: $flag $value ($(sp__hint "$name"))" >&2
          exit 2
        fi
        case "$name" in
          user) OPT_USER="$value" ;;
          runtime) OPT_RUNTIME="$value" ;;
          swap) OPT_SWAP="$value" ;;
          ssh-password) OPT_SSH_PASSWORD="$value" ;;
          firewall) OPT_FIREWALL="$value" ;;
          fail2ban) OPT_FAIL2BAN="$value" ;;
          auto-updates) OPT_AUTO_UPDATES="$value" ;;
          timezone) OPT_TIMEZONE="$value" ;;
        esac
        shift 2 ;;
      *) echo "opsi tidak dikenal: $flag" >&2; exit 2 ;;
    esac
  done
}

# ---------------------------------------------------------------- default dan simpan

# Prioritas: OPT_* > bootstrap.conf > bawaan. File konfigurasi dibaca baris demi baris dan divalidasi; tidak di-source.
sp_load_defaults() {
  CH_RUNTIME="node:24,python:3.12"
  CH_SWAP="$(sp_swap_suggestion "${SYS_RAM_MB:-0}")"
  CH_SSH_PASSWORD="yes" CH_FIREWALL="yes" CH_FAIL2BAN="yes" CH_AUTO_UPDATES="yes"
  CH_TIMEZONE="Asia/Jakarta"

  local conf="${SP_BOOTSTRAP_CONF:-/etc/server-platform/bootstrap.conf}" line key value name
  if [[ -r "$conf" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      [[ "$line" =~ ^CH_([A-Z0-9_]+)=(.*)$ ]] || continue
      key="${BASH_REMATCH[1]}"
      value="${BASH_REMATCH[2]}"
      case "$key" in
        RUNTIME) name="runtime" ;;
        SWAP) name="swap" ;;
        SSH_PASSWORD) name="ssh-password" ;;
        FIREWALL) name="firewall" ;;
        FAIL2BAN) name="fail2ban" ;;
        AUTO_UPDATES) name="auto-updates" ;;
        TIMEZONE) name="timezone" ;;
        *) continue ;;
      esac
      sp__valid "$name" "$value" || continue
      printf -v "CH_$key" '%s' "$value"
    done < "$conf"
  fi

  [[ -n "${OPT_RUNTIME:-}" ]] && CH_RUNTIME="$OPT_RUNTIME"
  [[ -n "${OPT_SWAP:-}" ]] && CH_SWAP="$OPT_SWAP"
  [[ -n "${OPT_SSH_PASSWORD:-}" ]] && CH_SSH_PASSWORD="$OPT_SSH_PASSWORD"
  [[ -n "${OPT_FIREWALL:-}" ]] && CH_FIREWALL="$OPT_FIREWALL"
  [[ -n "${OPT_FAIL2BAN:-}" ]] && CH_FAIL2BAN="$OPT_FAIL2BAN"
  [[ -n "${OPT_AUTO_UPDATES:-}" ]] && CH_AUTO_UPDATES="$OPT_AUTO_UPDATES"
  [[ -n "${OPT_TIMEZONE:-}" ]] && CH_TIMEZONE="$OPT_TIMEZONE"
  return 0
}

# Tulis CH_* sebagai KUNCI=nilai, mode 600.
sp_save_choices() {
  local file="$1"
  (
    umask 077
    {
      printf 'CH_RUNTIME=%s\n' "$CH_RUNTIME"
      printf 'CH_SWAP=%s\n' "$CH_SWAP"
      printf 'CH_SSH_PASSWORD=%s\n' "$CH_SSH_PASSWORD"
      printf 'CH_FIREWALL=%s\n' "$CH_FIREWALL"
      printf 'CH_FAIL2BAN=%s\n' "$CH_FAIL2BAN"
      printf 'CH_AUTO_UPDATES=%s\n' "$CH_AUTO_UPDATES"
      printf 'CH_TIMEZONE=%s\n' "$CH_TIMEZONE"
    } > "$file"
  )
  chmod 600 "$file"
}

# ---------------------------------------------------------------- pemeriksaan awal

# Baca `ss -H -ltnp` dari stdin; cetak nama proses (unik) di :80/:443 selain caddy.
sp_port_conflicts() {
  {
    awk '$4 ~ /:(80|443)$/ { print }' | grep -o '("[^"]*"' | sed 's/^("//; s/"$//' | grep -vx 'caddy' | sort -u
  } || true
}

# Status password user: P (ada password), NP/L/..., atau "none" kalau user belum ada.
sp_passwd_status() {
  local user="$1"
  if [[ -n "${SP_PASSWD_STATUS:-}" ]]; then
    echo "$SP_PASSWD_STATUS"
    return 0
  fi
  if ! id "$user" > /dev/null 2>&1; then
    echo "none"
    return 0
  fi
  passwd -S "$user" 2> /dev/null | awk '{print $2}'
}

# Baris key yang bisa dipakai login dari file-file ini (yang tidak ada/tidak bisa dibaca dilewati): bukan kosong/komentar,
# dan bukan key dengan opsi command= (mis. key root dari cloud-init yang hanya mencetak "login sebagai ubuntu" lalu
# keluar). Dipakai untuk menghitung (preflight) dan menyalin key (bootstrap.sh), supaya keduanya sama.
sp_usable_keys() {
  local f
  local -a files=()
  for f in "$@"; do
    if [[ -f "$f" && -r "$f" ]]; then files+=("$f"); fi
  done
  if [[ ${#files[@]} -eq 0 ]]; then return 0; fi
  awk 'NF && $1 !~ /^#/ && !($1 !~ /^(ssh-|ecdsa-|sk-)/ && /command=/)' "${files[@]}"
}

# Jumlah key SSH unik yang bisa dipakai login (sp_usable_keys) di authorized_keys milik user ditambah SP_KEY_SOURCES.
sp_count_keys() {
  local user="$1" file
  local -a files=("/home/$user/.ssh/authorized_keys")
  for file in ${SP_KEY_SOURCES-/root/.ssh/authorized_keys /home/ubuntu/.ssh/authorized_keys}; do
    files+=("$file")
  done
  sp_usable_keys "${files[@]}" | sort -u | wc -l | tr -d ' '
}

# sp_preflight USER IS_TTY PASSWD_STATUS KEY_COUNT SSH_PASSWORD: cetak pesan dan return 1 kalau harus berhenti.
sp_preflight() {
  local user="$1" is_tty="$2" passwd_status="$3" key_count="$4" ssh_password="$5" stop=0
  if [[ "$is_tty" == "0" && "$passwd_status" != "P" ]]; then
    echo "user $user belum punya password: buat user dan passwordnya dulu, atau jalankan dari terminal"
    stop=1
  fi
  if [[ "$ssh_password" == "no" && "$key_count" == "0" ]]; then
    echo "--ssh-password no butuh key SSH: tidak ada key di /root/.ssh/authorized_keys atau milik $user; tambahkan key dulu supaya tidak terkunci"
    stop=1
  fi
  return "$stop"
}

# ---------------------------------------------------------------- ringkasan

# "node:24,python:3.12" -> "Node 24 · Python 3.12"; "none" -> "tidak ada".
sp_runtime_summary() {
  local list="$1" item lang ver label out=""
  if [[ -z "$list" || "$list" == "none" ]]; then
    echo "tidak ada"
    return 0
  fi
  local IFS=','
  local -a items
  read -r -a items <<< "$list"
  IFS=$' \t\n'
  for item in "${items[@]}"; do
    lang="${item%%:*}"
    ver=""
    [[ "$item" == *:* ]] && ver="${item#*:}"
    case "$lang" in
      node) label="Node" ;;
      php) label="PHP" ;;
      python) label="Python" ;;
      go) label="Go" ;;
      *) label="$lang" ;;
    esac
    [[ -n "$out" ]] && out+=" · "
    out+="$label${ver:+ $ver}"
  done
  echo "$out"
}
