# shellcheck shell=bash
# Tampilan terminal setup: header, menu, spinner, langkah, dan log. Mode "fancy" hanya di terminal interaktif
# (stdin dan stdout TTY, NO_COLOR kosong, TERM bukan dumb); selain itu teks polos tanpa kode escape.

UI_FANCY=0
UI_LOG=""
UI_CURSOR=0
UI_DONE=0
UI_ON=()
UI_KEYS=()
UI_LABELS=()
UI_HINTS=()
UI_BOLD="" UI_DIM="" UI_GREEN="" UI_RED="" UI_YELLOW="" UI_CYAN="" UI_RESET=""

ui_init() {
  UI_FANCY=0
  if [[ -t 0 && -t 1 && -z "${NO_COLOR:-}" && "${TERM:-dumb}" != "dumb" ]]; then
    UI_FANCY=1
    UI_BOLD=$'\033[1m' UI_DIM=$'\033[2m' UI_GREEN=$'\033[32m' UI_RED=$'\033[31m'
    UI_YELLOW=$'\033[33m' UI_CYAN=$'\033[36m' UI_RESET=$'\033[0m'
  else
    UI_BOLD="" UI_DIM="" UI_GREEN="" UI_RED="" UI_YELLOW="" UI_CYAN="" UI_RESET=""
  fi
  trap ui__restore EXIT
  trap 'ui__interrupt 130' INT
  trap 'ui__interrupt 143' TERM
  UI_LOG="${SP_LOG:-/var/log/server-platform/setup.log}"
  local dir
  dir="$(dirname "$UI_LOG")"
  if [[ ! -d "$dir" ]]; then
    mkdir -p "$dir"
    chmod 700 "$dir"
  fi
  (umask 077; : >> "$UI_LOG")
  chmod 600 "$UI_LOG"
}

# Kursor kembali tampil (dipanggil lewat trap).
ui__restore() {
  [[ "$UI_FANCY" == "1" ]] && printf '\033[?25h'
  return 0
}

# Ctrl-C / TERM: hentikan CMD ui_step yang sedang jalan, pulihkan kursor, keluar dengan kode sinyal.
ui__interrupt() {
  if [[ -n "${UI__PID:-}" ]]; then
    # CMD jalan sebagai grup proses sendiri (set -m di ui_step): matikan seluruh grup, termasuk anak non-exec.
    kill -TERM -- "-$UI__PID" 2> /dev/null || kill -TERM "$UI__PID" 2> /dev/null || true
    wait "$UI__PID" 2> /dev/null || true
    UI__PID=""
  fi
  ui__restore
  exit "$1"
}

ui__hide_cursor() { [[ "$UI_FANCY" == "1" ]] && printf '\033[?25l'; return 0; }

# ---------------------------------------------------------------- teks

ui_header() {
  printf '\n%s%s%s\n' "$UI_BOLD" "$1" "$UI_RESET"
  [[ -n "${2:-}" ]] && printf '%s%s%s\n' "$UI_DIM" "$2" "$UI_RESET"
  return 0
}

ui_rule() {
  if [[ "$UI_FANCY" == "1" ]]; then
    local bar
    printf -v bar '%*s' "$(( 56 - ${#1} > 3 ? 56 - ${#1} : 3 ))" ''
    printf '\n%s── %s %s%s\n' "$UI_BOLD" "$1" "${bar// /─}" "$UI_RESET"
  else
    printf '\n--- %s ---\n' "$1"
  fi
}

ui_kv() { printf '%s%-12s%s %s\n' "$UI_DIM" "$1" "$UI_RESET" "$2"; }

ui_duration() {
  local s="$1"
  if (( s < 60 )); then
    echo "${s}s"
  else
    echo "$(( s / 60 ))m $(( s % 60 ))s"
  fi
}

# ui_done START_EPOCH NEXT_LINE...
ui_done() {
  local start="$1" line
  shift
  printf '\n%s✓ Selesai dalam %s%s\n' "$UI_GREEN" "$(ui_duration $(( $(date +%s) - start )))" "$UI_RESET"
  if [[ $# -gt 0 ]]; then
    printf '\n%sLangkah berikutnya%s\n' "$UI_BOLD" "$UI_RESET"
    for line in "$@"; do printf '  %s\n' "$line"; done
  fi
  return 0
}

# ---------------------------------------------------------------- menu

# Kursor berputar di ujung; space membalik (multi) atau memilih (single); enter mengisi UI_DONE=1.
ui__apply_key() {
  local kind="$1" count="$2" key="$3" i
  case "$key" in
    up) UI_CURSOR=$(( (UI_CURSOR - 1 + count) % count )) ;;
    down) UI_CURSOR=$(( (UI_CURSOR + 1) % count )) ;;
    space)
      if [[ "$kind" == "multi" ]]; then
        UI_ON[UI_CURSOR]=$(( 1 - ${UI_ON[UI_CURSOR]:-0} ))
      else
        for (( i = 0; i < count; i++ )); do UI_ON[i]=0; done
        UI_ON[UI_CURSOR]=1
      fi ;;
    enter) UI_DONE=1 ;;
  esac
  return 0
}

# Baca satu tombol: up, down, space, enter, atau kosong.
ui__read_key() {
  local k rest=""
  IFS= read -rsn1 k || { echo enter; return 0; }
  case "$k" in
    $'\033')
      IFS= read -rsn2 -t 0.05 rest || true
      case "$rest" in
        '[A') echo up ;;
        '[B') echo down ;;
        *) echo "" ;;
      esac ;;
    ' ') echo space ;;
    '') echo enter ;;
    k) echo up ;;
    j) echo down ;;
    *) echo "" ;;
  esac
}

ui__parse_items() {
  local item
  UI_KEYS=() UI_LABELS=() UI_HINTS=() UI_ON=()
  for item in "$@"; do
    IFS='|' read -r k l h o <<< "$item"
    UI_KEYS+=("$k")
    UI_LABELS+=("$l")
    UI_HINTS+=("$h")
    if [[ "$o" == "on" ]]; then UI_ON+=(1); else UI_ON+=(0); fi
  done
}

ui__draw_menu() {
  local kind="$1" first="$2" count="${#UI_KEYS[@]}" i mark pointer
  (( first == 0 )) && printf '\033[%dA' "$count"
  for (( i = 0; i < count; i++ )); do
    if [[ "$kind" == "multi" ]]; then
      mark="[ ]"; [[ "${UI_ON[i]}" == "1" ]] && mark="[x]"
    else
      mark="( )"; [[ "${UI_ON[i]}" == "1" ]] && mark="(•)"
    fi
    pointer="  "; (( i == UI_CURSOR )) && pointer="${UI_CYAN}❯${UI_RESET} "
    printf '\033[K%s%s %s %s%s%s\n' "$pointer" "$mark" "${UI_LABELS[i]}" "$UI_DIM" "${UI_HINTS[i]}" "$UI_RESET"
  done
}

ui__menu() {
  local kind="$1" var="$2" title="$3" i key first=1 result=""
  UI_CURSOR="${4:-0}"
  UI_DONE=0
  if [[ "$UI_FANCY" != "1" ]]; then
    for (( i = 0; i < ${#UI_KEYS[@]}; i++ )); do
      [[ "${UI_ON[i]}" == "1" ]] && result+="${result:+,}${UI_KEYS[i]}"
    done
    printf -v "$var" '%s' "$result"
    return 0
  fi
  printf '\n%s%s%s %s(↑↓ pindah, spasi pilih, enter lanjut)%s\n' "$UI_BOLD" "$title" "$UI_RESET" "$UI_DIM" "$UI_RESET"
  ui__hide_cursor
  while (( UI_DONE == 0 )); do
    ui__draw_menu "$kind" "$first"
    first=0
    key="$(ui__read_key)"
    ui__apply_key "$kind" "${#UI_KEYS[@]}" "$key"
    if [[ "$kind" == "single" && ( "$key" == "up" || "$key" == "down" ) ]]; then
      for (( i = 0; i < ${#UI_KEYS[@]}; i++ )); do UI_ON[i]=0; done
      UI_ON[UI_CURSOR]=1
    fi
  done
  ui__restore
  for (( i = 0; i < ${#UI_KEYS[@]}; i++ )); do
    [[ "${UI_ON[i]}" == "1" ]] && result+="${result:+,}${UI_KEYS[i]}"
  done
  printf -v "$var" '%s' "$result"
}

# ui_multiselect VAR TITLE ITEM... ; ITEM = key|label|hint|on|off ; hasil: key dipisah koma.
ui_multiselect() {
  local var="$1" title="$2"
  shift 2
  ui__parse_items "$@"
  ui__menu multi "$var" "$title" 0
}

# ui_select VAR TITLE DEFAULT_KEY ITEM... ; hasil: satu key.
ui_select() {
  local var="$1" title="$2" default="$3" i start=0
  shift 3
  ui__parse_items "$@"
  for (( i = 0; i < ${#UI_KEYS[@]}; i++ )); do
    UI_ON[i]=0
    [[ "${UI_KEYS[i]}" == "$default" ]] && start="$i"
  done
  UI_ON[start]=1
  ui__menu single "$var" "$title" "$start"
}

# ui_input VAR TITLE DEFAULT REGEX HINT: ulangi sampai cocok REGEX (kosong = DEFAULT).
ui_input() {
  local var="$1" title="$2" default="$3" regex="$4" hint="$5" answer
  while true; do
    printf '%s%s%s [%s] %s(%s)%s: ' "$UI_BOLD" "$title" "$UI_RESET" "$default" "$UI_DIM" "$hint" "$UI_RESET"
    if ! IFS= read -r answer; then
      answer=""
      printf '\n'
    fi
    [[ -z "$answer" ]] && answer="$default"
    if [[ "$answer" =~ $regex ]]; then
      printf -v "$var" '%s' "$answer"
      return 0
    fi
    printf '%sTidak valid: %s%s\n' "$UI_RED" "$hint" "$UI_RESET"
    [[ -z "$answer" ]] && return 1
  done
}

# ui_confirm PROMPT: 0 = ya (default ya).
ui_confirm() {
  local answer=""
  printf '%s [Y/n] ' "$1"
  IFS= read -r answer || true
  case "$answer" in
    n | N | no | NO | t | T | tidak) return 1 ;;
    *) return 0 ;;
  esac
}

# ---------------------------------------------------------------- langkah

# ui_step LABEL -- CMD... : output CMD ke UI_LOG; baris "! ..." tetap tampil di layar.
ui_step() {
  local label="$1" rc=0 start offset pid frame=0 elapsed out
  local -a frames=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏)
  shift
  [[ "${1:-}" == "--" ]] && shift
  [[ -n "$UI_LOG" ]] || ui_init
  printf '\n### %s\n' "$label" >> "$UI_LOG"
  offset="$(stat -c %s "$UI_LOG")"
  start="$(date +%s)"

  # Fancy dan plain menjalankan CMD sama: proses latar, supaya set -e di fungsi CMD berlaku dan sinyal bisa mematikannya.
  # set -m: job latar jadi grup proses sendiri (pgid = pid), supaya sinyal bisa mematikan semua anaknya (apt, curl, ...).
  set -m
  "$@" >> "$UI_LOG" 2>&1 < /dev/null &
  UI__PID=$!
  set +m
  pid="$UI__PID"
  if [[ "$UI_FANCY" == "1" ]]; then
    ui__hide_cursor
    while kill -0 "$pid" 2> /dev/null; do
      printf '\r\033[K  %s%s%s %s' "$UI_CYAN" "${frames[frame % 10]}" "$UI_RESET" "$label"
      frame=$(( frame + 1 ))
      sleep 0.1
    done
    wait "$pid" || rc=$?
    ui__restore
  else
    printf '==> %s\n' "$label"
    wait "$pid" || rc=$?
  fi
  UI__PID=""

  elapsed="$(ui_duration $(( $(date +%s) - start )))"
  out="$(tail -c "+$(( offset + 1 ))" "$UI_LOG")"

  if (( rc == 0 )); then
    if [[ "$UI_FANCY" == "1" ]]; then
      printf '\r\033[K  %s✓%s %-35s %s%s%s\n' "$UI_GREEN" "$UI_RESET" "$label" "$UI_DIM" "$elapsed" "$UI_RESET"
    else
      printf '   ok (%s)\n' "$elapsed"
    fi
    ui__warnings "$out"
    return 0
  fi

  if [[ "$UI_FANCY" == "1" ]]; then
    printf '\r\033[K  %s✗%s %s\n' "$UI_RED" "$UI_RESET" "$label"
  else
    printf '   GAGAL (kode %s)\n' "$rc"
  fi
  ui__warnings "$out"
  [[ -n "$out" ]] && printf '%s\n' "$out" | tail -n 20 | sed 's/^/    /'
  printf 'Log lengkap: %s\n' "$UI_LOG"
  return "$rc"
}

# Tampilkan baris "! ..." dari output langkah.
ui__warnings() {
  local line
  while IFS= read -r line; do
    [[ "$line" == "! "* ]] && printf '    %s%s%s\n' "$UI_YELLOW" "$line" "$UI_RESET"
  done <<< "$1"
  return 0
}
