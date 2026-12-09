# server-platform

Deploy banyak app ke **satu VM kecil** tanpa Docker dan tanpa dashboard: **Caddy** (HTTPS otomatis) +
**systemd** + satu file **`deploy.json`** per repo. Build selalu di GitHub Actions, jadi RAM server hanya
dipakai aplikasi (Caddy ~15 MB).

Menambah project = tulis `deploy.json`, daftarkan sekali di server, lalu `git push`. Tidak ada config
vhost, unit systemd, atau sertifikat yang ditulis tangan.

```
git push ──► GitHub Actions: build → tar.gz ──SSH (key khusus app)──► server: app-deploy
                                                                          │
   releases/<waktu>-<sha>  ◄── ekstrak, cek deploy.json, sambungkan shared/ ─┘
   current ──► release baru → systemd app@<nama> restart → health check
                           → /etc/caddy/sites/<nama>.caddy → caddy validate → reload
   gagal di langkah mana pun → kembali ke release sebelumnya, job GitHub merah
```

## Isi server

| Lokasi | Isi |
|---|---|
| `/srv/apps/<nama>/releases/` | 3 release terakhir (+ release sebelumnya untuk rollback) |
| `/srv/apps/<nama>/current` | symlink ke release aktif |
| `/srv/apps/<nama>/shared/.env` | env app (root, 600); dibaca systemd, **tidak pernah lewat GitHub** |
| `/srv/apps/<nama>/shared/<folder>` | data yang bertahan antar deploy (mis. `data/` SQLite), milik user `app-<nama>` |
| `/srv/apps/<nama>/state.json` | versi aktif, sebelumnya, riwayat deploy (dibaca `app list --json`) |
| `/etc/caddy/sites/<nama>.caddy` | vhost, dibuat otomatis dari `deploy.json` |
| `/etc/systemd/system/app@.service` | template service semua app yang jalan sebagai service (node, python, php, binary) |
| `/etc/systemd/system/app-worker@.service` | template proses pendamping (`workers`, v1.9) |
| `/opt/runtimes/<bahasa>/<versi>/` | runtime app per versi (Node, PHP); versi mayor = symlink ke versi lengkap (v1.9) |
| `/usr/local/bin/app`, `app-deploy`, `app-deploy-ssh` | perintah platform |
| `/etc/server-platform/setup.json` | runtime yang dipilih pemilik (root, 600), dikelola `app runtime` |
| `/etc/server-platform/bootstrap.conf` | pilihan bootstrap terakhir (root, 600), jadi default kalau bootstrap diulang |
| `/var/log/server-platform/setup.log` | log lengkap bootstrap/install (root, 600) |
| `/etc/server-platform/dns.json` | token API Cloudflare + IP server ini (root, 600), dari `app dns-setup` |

## 1. Server baru (sekali, sebagai root)

Ubuntu 24.04 x86_64, setelah install ulang:

```bash
git clone https://github.com/dodi345/server-platform.git /opt/server-platform
bash /opt/server-platform/setup/bootstrap.sh --user <nama-user>
```

Dari terminal, `bootstrap.sh` menampilkan menu (panah, spasi, enter) untuk **bahasa**, **swap**, dan
**pengamanan**, lalu ringkasan dan `Lanjut? [Y/n]`. Hanya pilihan yang belum diberikan lewat opsi yang
ditanyakan (v1.9):

```
  server-platform v1.9
  Setup server baru · Ubuntu 24.04 · 1 CPU · 1 GB RAM

  Bahasa untuk app                 ↑↓ pindah · spasi pilih · enter lanjut
  › [ ] Node     24
    [x] PHP      8.6
    [ ] Python   3.12
    [ ] Go       tanpa runtime
  ...
  ── Ringkasan ─────────────────────────────────
    Bahasa      PHP 8.6
    Swap        1G
    SSH         key saja (key root disalin ke dodi)
    Keamanan    ufw · fail2ban · update otomatis
    Zona waktu  Asia/Jakarta

  Lanjut? [Y/n]

  ✓ Update sistem                      42s
  ✓ User dodi (sudo, key SSH)           1s
  ⠹ Memasang PHP 8.6…
```

Output apt dan installer masuk ke `/var/log/server-platform/setup.log`, tidak ke layar. Langkah gagal
menampilkan 20 baris terakhir log dan path-nya. Tanpa terminal (stdin bukan TTY, mis. cloud-init) atau dengan
`--yes`: **tidak ada pertanyaan** (pakai default, ringkasan tetap dicetak; di terminal, user yang belum punya
password tetap diminta membuatnya). `NO_COLOR` hanya mengganti tampilan jadi teks biasa tanpa warna, animasi, dan
menu pilihan; di terminal, "Lanjut?" tetap ditanyakan.

| Opsi | Nilai | Default | Keterangan |
|---|---|---|---|
| `--user` | nama user | wajib | user harian (sudo). `root` ditolak |
| `--runtime` | `bahasa:versi,...` atau `none` | `node:24,python:3.12` | mis. `node:24,php:8.6`. Go ditulis `go` (tidak memasang apa pun, hanya dicatat) |
| `--swap` | `2G`, `512M`, atau `none` | saran dari RAM | RAM ≤ 1 GB → 1G; lebih → akar RAM dalam GB, dibulatkan (2 GB → 1G, 4 GB → 2G). Dilewati kalau server sudah punya swap |
| `--ssh-password` | `yes` / `no` | `yes` | `no` = login SSH hanya dengan key (dianjurkan untuk produksi) |
| `--firewall` | `yes` / `no` | `yes` | ufw: SSH, 80, 443 |
| `--fail2ban` | `yes` / `no` | `yes` | |
| `--auto-updates` | `yes` / `no` | `yes` | update keamanan otomatis |
| `--timezone` | nama zona atau `keep` | `Asia/Jakarta` | `keep` = tidak diubah |
| `--yes` | | | tanpa pertanyaan; yang tidak diberikan = default |

Langkah yang tidak dipilih tidak disentuh (yang sudah ada tidak dicopot). Contoh otomatis:

```bash
bash /opt/server-platform/setup/bootstrap.sh --user dodi --runtime node:24,php:8.6 \
  --swap none --ssh-password no --yes
```

Selalu, apa pun pilihannya:
- update sistem, user sudo, SSH tanpa login root;
- batas log 200 MB;
- `install.sh`: Caddy dari repo resmi, **Node 24 dari NodeSource untuk platform sendiri** (platform ditulis dalam
  Node; terpisah dari runtime app), user `deploy`, perintah `app`.

**Keamanan bootstrap:**
- `--user root` ditolak. User yang sudah ada sebagai akun sistem (UID < 1000, atau shell `nologin`/`false`) juga
  ditolak, sebelum apa pun diubah.
- Key SSH dari `root` dan `ubuntu` disalin ke user **hanya kalau user belum punya key yang bisa dipakai**; key
  yang dicabut pemilik tidak kembali saat bootstrap diulang. Key ber-`command=` (bawaan cloud-init) tidak pernah
  disalin.
- `--ssh-password no` butuh key (key ber-`command=` tidak dihitung). Tanpa key, bootstrap berhenti di
  **pemeriksaan awal**, sebelum update sistem, user, SSH, atau pengamanan disentuh, supaya tidak terkunci.
  Konfigurasi SSH dicek `sshd -t` dulu; gagal = dikembalikan dan SSH tidak di-restart.
- ufw membuka **setiap port yang benar-benar didengarkan sshd** (bukan hanya 22) sebelum diaktifkan.
- Swap hanya dibuat kalau belum ada swap; swap milik orang lain tidak diubah atau dihapus.
- Password sudo hanya diminta lewat terminal (tidak ada opsi password di baris perintah). Tanpa terminal dan
  user belum punya password: berhenti di pemeriksaan awal yang sama.
- Satu-satunya perubahan sebelum pemeriksaan awal: kalau user sudah ada dan belum punya key yang bisa dipakai, key
  dari `root`/`ubuntu` disalin ke user itu (supaya hitungan key benar).

**Sebelum menutup sesi root:** tes `ssh <nama-user>@<ip>` lalu `sudo -v` dari terminal lain.

### Server produksi tanpa bootstrap (v1.9)

Server yang sudah punya user, firewall, dan aturan sendiri cukup memasang platformnya:

```bash
git clone https://github.com/dodi345/server-platform.git /opt/server-platform
sudo bash /opt/server-platform/setup/install.sh --runtime node:24,php:8.6
```

- `--runtime` hanya **menambah** runtime, tidak pernah mencopot. Tanpa `--runtime`, yang dipasang = isi
  `setup.json` (server lama tanpa `setup.json` dianggap `node:24,python:3.12`).
- `install.sh` tidak bertanya apa pun.
- **Butuh server khusus:** platform memegang Caddy, port 80/443, dan `/etc/caddy/Caddyfile`. Kalau ada program
  selain caddy (nginx, Apache) di :80/:443, `install.sh` berhenti dengan pesan jelas dan tidak mengubah apa pun.
  Hidup berdampingan dengan web server lain tidak didukung.

Cloudflare (sekali):

1. SSL/TLS: **Full (strict)**.
2. Buat token API Cloudflare, lalu `sudo app dns-setup` (bagian 10). Sejak itu record DNS setiap domain di
   `deploy.json` dibuat otomatis saat deploy; tidak ada record yang diisi tangan.

## 2. Menambah project

**a. Di repo project, tambahkan `deploy.json`.** Contoh ada di `templates/deploy.node.json`,
`templates/deploy.python.json`, `templates/deploy.php.json`, `templates/deploy.binary.json`, dan
`templates/deploy.static.json`.

**b. Di repo project, tambahkan workflow.** Salin `templates/caller-workflow.yml` ke
`.github/workflows/deploy.yml`, atau tambahkan job-nya ke workflow CI yang sudah ada dengan
`needs: <job-test>`.

**c. Di server, daftarkan app:**

```bash
sudo app runtime add php 8.6  # kalau bahasa/versi app belum terpasang (bagian 11)
sudo app register <nama>      # mencetak DEPLOY_HOST, DEPLOY_HOST_KEY, DEPLOY_SSH_KEY (sekali saja)
sudo app env <nama>           # isi .env di editor (nano)
```

**d. Di GitHub, isi tiga secret** yang dicetak tadi: repo → Settings → Secrets and variables → Actions.

**e. Push ke `main`.** Record DNS domain di `deploy.json` dibuat otomatis saat deploy (bagian 10).

Kalau memakai **domain baru** (bukan `*.stackfolio.web.id`):

1. Tambahkan domain itu di Cloudflare (ganti nameserver di registrar).
2. Set **SSL/TLS = Full (strict)**. Deploy ditolak kalau masih "Flexible" atau "Off" (redirect loop).
3. Kalau token DNS dibatasi per zone, tambahkan zone baru itu ke token. Token *All zones* tidak perlu diubah.
4. Tulis domain itu di `deploy.json`, lalu push. Record `origin.<domain>` dan CNAME-nya dibuat otomatis. Selama
   nameserver belum aktif, deploy memberi peringatan dan Caddy terus mencoba menerbitkan sertifikat.

## 3. `deploy.json`

| Field | Tipe | Wajib | Isi |
|---|---|---|---|
| `name` | semua | ✓ | sama dengan `sudo app register <nama>` (huruf kecil, angka, `-`) |
| `type` | semua | ✓ | `"node"`, `"python"`, `"php"`, `"binary"` (service), atau `"static"` (file statis) |
| `domains` | semua | ✓ | daftar domain; sertifikat HTTPS otomatis |
| `redirect_www` | semua | | `true` = `www.x` dialihkan ke `x` (keduanya harus ada di `domains`) |
| `node` | semua | node: ✓ | versi mayor Node untuk build di GitHub dan menjalankan app node (`/opt/runtimes/node/<mayor>/bin/node`), mis. `"24"`. Harus terpasang (`app runtime`, bagian 11) |
| `python` | python | ✓ | versi Python **sama dengan di server**, mis. `"3.12"`. Dipakai untuk build di GitHub dan menjalankan app (`/usr/bin/python3.12`) |
| `php` | php | ✓ | versi PHP, mis. `"8.6"` (satu versi per server, bagian 11). Dipakai untuk `composer install` di GitHub dan menjalankan app |
| `go` | binary | | versi Go untuk build di GitHub saja (`setup-go`), mis. `"1.27"`. Tidak ada runtime di server |
| `build` | semua | | perintah build di GitHub, mis. `"npm ci && npm run build && npm prune --omit=dev"` |
| `package` | semua | ✓ | path hasil build yang dikirim ke server (`deploy.json` selalu ikut) |
| `port` | service | ✓ | port app di `127.0.0.1` (unik per server, 1024–65535) |
| `start` | service | ✓ (php: lihat `root`) | node: `["node", "<file>", ...]`; python: `["python", "-m", "<modul>", ...]` atau `["python", "<file>.py", ...]`; php mode start: `["php", "<file>", ...]`; binary: `["./<program>", ...]`. Relatif ke folder release |
| `root` | php | tepat satu dari `root`/`start` | folder yang dilayani FrankenPHP, mis. `"public"` (mode root) |
| `php_ini` | php | | **folder** di paket berisi `*.ini` tambahan, mis. `"config/php"` |
| `workers` | service | | proses pendamping (antrian, jadwal), maks 5: `{ "queue": { "start": [...], "memory": "128M" } }` |
| `release` | service | | perintah sekali per deploy sebelum versi baru aktif, mis. migrasi (batas 10 menit) |
| `health` | service | | path health check (default `/`); harus 2xx/3xx dalam 60 detik |
| `shared` | service | | folder data yang bertahan antar deploy, mis. `["data"]` (tidak boleh ikut `package`) |
| `memory` | service | | batas RAM systemd, default `"300M"` |
| `required_env` | service | | variabel `.env` yang wajib terisi; kosong = deploy ditolak sebelum restart |
| `backup` | service | | file/folder di dalam `shared` yang ikut backup off-site, mis. `["data/app.db"]`. File SQLite disnapshot dengan aman walau app sedang menulis (v1.5) |
| `root` | static | | folder berisi `index.html` (default `.`) |
| `spa` | static | | `true` = path tak dikenal → `index.html` |
| `clean_urls` | static | | `true` = `/card` menyajikan `card.html` (atau `card/index.html`) |
| `not_found` | static | | halaman 404 relatif ke `root`: `"404.html"`, atau per awalan `{"/id/": "id/404.html", "/": "404.html"}`. Status tetap 404 |
| `headers` | static | | header untuk semua respons, mis. CSP dan header keamanan |
| `file_headers` | static | | header untuk path tertentu, mis. `{"/kartu.vcf": {"Content-Type": "text/vcard; charset=utf-8"}}` |
| `immutable` | static | | pola path yang di-cache setahun, mis. `["/_astro/*"]`. Selain itu selalu `Cache-Control: no-cache` (dicek ulang, 304 kalau sama), supaya pengunjung langsung dapat versi baru |
| `redirects` | static | | daftar `{ "from": "/cv.pdf", "to": "/cv-en.pdf", "status": 301 }`, dievaluasi berurutan. Syarat opsional `"when": { "cookie": "lang=id" }` atau `"when": { "header": "Accept-Language", "prefix": "id" }` |

Semua nilai divalidasi ketat (tanpa kutip, kurung kurawal, atau baris baru), jadi `deploy.json` tidak bisa
menyisipkan config Caddy lain. `Cache-Control` diatur platform lewat `immutable`.

App service (node, python, php, binary) berjalan dengan `WorkingDirectory` = folder release, sebagai user `app-<nama>`, dengan env dari
`shared/.env`. App hanya bisa menulis ke `shared/` (dan `/tmp` pribadinya), dan harus listen di
`127.0.0.1:<port>`; Caddy yang melayani publik.

**App Python (v1.6).** Server tidak menjalankan pip atau venv. Dependency dipasang saat build di GitHub ke
folder `vendor/` di paket, dengan Python versi yang sama dengan server:

```json
"build": "python -m pip install --no-cache-dir --target vendor \".[server]\"",
"package": ["vendor"],
"start": ["python", "-m", "gunicorn", "--workers", "2", "--bind", "127.0.0.1:4700", "contoh.wsgi:app"]
```

- Project dengan `pyproject.toml` ikut terpasang ke `vendor/` (seperti di atas). Tanpa `pyproject.toml`:
  `pip install --target vendor -r requirements.txt`, lalu tambahkan folder kode ke `package`.
- Service dijalankan dengan `/usr/bin/python<versi>` dan `PYTHONPATH=vendor` (plus `PYTHONUNBUFFERED=1`, tanpa
  file `.pyc`, dan `MALLOC_ARENA_MAX=2` supaya server ber-thread tidak menimbun RAM; bisa ditimpa di `.env`).
  Folder release ikut di `sys.path` lewat `-m`.
- Versi Python di server dicek sebelum restart; beda versi = deploy ditolak (wheel seperti Pillow/numpy hanya
  cocok untuk versi Python tempat ia dipasang). Runner GitHub `ubuntu-24.04` x86_64 sama dengan server.
- Bind ke `127.0.0.1` dengan port yang sama dengan `port`. `sudo app exec <nama> python -m ...` memakai
  Python dan `vendor/` yang sama.

**Framework tidak penting bagi platform (v1.9).** Platform hanya melihat bahasa (runtime yang dipasang) dan cara
menjalankan (`start`); syaratnya satu: app mendengarkan HTTP di `127.0.0.1:<port>` dan menjawab `health`. Framework
buatan sendiri jalan sama seperti Next.js, Laravel, atau Flask: Node/Python dengan `start` bebas, PHP dengan front
controller (mode `root`) atau server HTTP sendiri (mode `start`), dan bahasa yang jadi satu file program (Go, Rust,
Zig, Deno `compile`, Bun `--compile`) lewat tipe `binary`. Bahasa di luar daftar (Ruby, Java, dll.) belum
didukung.

**App PHP (v1.9).** Dijalankan dengan FrankenPHP; Caddy di depan tetap memegang domain dan sertifikat.

```json
{
  "name": "toko", "type": "php", "php": "8.6", "domains": ["toko.example.com"],
  "build": "composer install --no-dev --optimize-autoloader",
  "package": ["app", "bootstrap", "config", "public", "routes", "vendor", "artisan", "composer.json"],
  "root": "public", "port": 4800, "health": "/up", "shared": ["storage"], "memory": "256M"
}
```

- Tepat satu dari dua mode: `root` (FrankenPHP melayani folder itu di `127.0.0.1:<port>`, perintah start dibuat
  platform; semua path yang tidak ada jatuh ke `index.php`) atau `start` (`["php", "server.php"]`: server HTTP
  sendiri seperti ReactPHP/Swoole, dijalankan dengan PHP CLI versi itu).
- Folder yang harus bisa ditulis (Laravel: `storage`) lewat `shared`. `bootstrap/cache` **tidak** di-share: ia
  dibuat `composer install` saat build dan ikut rilis, jadi rollback membawa cache yang cocok.
- Di `build` boleh `route:cache` dan `view:cache`; **jangan** `config:cache` (env ada di server).
- `php_ini` adalah **folder** di paket; semua `*.ini` di dalamnya dimuat lewat `PHP_INI_SCAN_DIR`.
- **Ekstensi PHP** (binary statis FrankenPHP, tidak bisa ditambah; kebutuhan lain butuh build FrankenPHP sendiri):
  amqp apcu ast bcmath brotli bz2 calendar ctype curl dba deepclone dom exif fileinfo filter ftp gd gettext gmp
  iconv igbinary imagick intl ldap lexbor libxml lz4 mbstring memcached msgpack mysqli mysqlnd openssl parallel
  pcntl pdo pdo_mysql pdo_pgsql pdo_sqlite pgsql phar posix readline redis session shmop simplexml soap sockets
  sodium sqlite3 ssh2 sysvmsg sysvsem sysvshm tidy tokenizer uri xlswriter xml xmlreader xmlwriter xsl xz yaml
  opcache zip zlib zstd (ditambah inti PHP).
- Database (MySQL, PostgreSQL, Redis) tidak dipasang atau dibackup platform. WordPress dan app yang menulis ke
  folder kodenya sendiri tidak didukung (kode tidak berubah setelah deploy).

**App binary (v1.9).** Go, Rust, Zig, atau program apa pun yang dibangun di GitHub (`templates/deploy.binary.json`):

```json
"build": "CGO_ENABLED=0 go build -o api ./cmd/api",
"package": ["api"],
"start": ["./api", "--port", "4900"]
```

- `start[0]` = file program di paket: harus ada, **executable untuk semua user**, dan tidak boleh menunjuk ke luar
  folder release. Release milik root, jadi user app hanya mendapat izin "lainnya": `chmod 755` di `build` (skrip
  `#!` juga harus bisa dibaca). Sama untuk program `workers` dan `release`.
- Tidak ada runtime di server. Runner GitHub `ubuntu-24.04` x86_64 = arsitektur server (hanya x86_64).
- `"go": "1.27"` (opsional) memasang Go untuk build di GitHub; Rust dan lainnya memakai alat bawaan runner atau
  langkah `build` sendiri.
- `sudo app exec api ./api ...` (atau path lain yang berisi `/`) menjalankan file di release; perintah biasa seperti
  `ls` tetap dari sistem.

**`workers` dan `release` (v1.9).** Berlaku untuk semua tipe service. Contoh Laravel:

```json
"release": ["php", "artisan", "migrate", "--force"],
"workers": {
  "queue":  { "start": ["php", "artisan", "queue:work", "--max-time=3600"], "memory": "128M" },
  "jadwal": { "start": ["php", "artisan", "schedule:work"] }
}
```

- **`workers`:** maks 5 per app; nama diawali huruf kecil, berisi huruf kecil/angka/`-`, maks 21 karakter. Tiap
  worker adalah unit systemd sendiri (`app-worker@<app>:<nama>`) dengan user, sandbox, `.env`, dan folder release
  yang sama dengan app, tanpa port dan di luar Caddy. Jadwal = worker yang terus jalan (`schedule:work`,
  `node-cron`), bukan timer.
- **`release`:** dijalankan **sekali per deploy** di folder release baru, sebagai user app dengan env app,
  **sebelum** versi baru aktif (versi lama masih melayani). Batas 10 menit. Gagal atau lewat batas = deploy
  dibatalkan, release baru dihapus, app dan worker lama tetap jalan; outputnya ada di log GitHub Actions.
- **Migrasi tidak ikut dibatalkan oleh rollback.** Perubahan database dari `release` harus tetap cocok dengan
  versi sebelumnya.
- Urutan deploy: paket → DNS → `release` → ganti `current` + restart app + health check → restart worker (tiap
  worker harus tetap `active` 10 detik). Worker gagal = deploy gagal dan app **dan** worker kembali ke release
  sebelumnya. Worker yang dihapus dari `deploy.json` dihentikan saat deploy.
- `rollback`, `restart`, `status`, dan `remove` ikut mengurus worker. Log worker: `sudo app logs <app> --worker <w>`.
  `sudo app exec <app> php ...` memakai PHP CLI versi app.
- **PHP CLI** (`"php"` di `start`, worker, `release`, `exec`) = `/opt/runtimes/php/<versi>/php`, pembungkus
  `frankenphp php-cli`. `PHP_BINARY` diisi path yang sama, karena Laravel/Symfony menjalankan proses anak PHP
  (`schedule:work`, `Schedule::command()`, `queue:listen`) lewat `PHP_BINARY`; binary `frankenphp` sendiri menolak
  `<file>.php` sebagai argumen.
- Entry file `start`, `workers.<n>`, dan `release` dicek ada di paket sebelum apa pun berjalan.

## 4. Perintah `app` (di server)

```
sudo app list [--json]          semua app: status, port, versi, domain (--json untuk panel monitoring)
sudo app status <nama>          detail + health check + riwayat deploy
sudo app logs <nama> [-f]       log aplikasi
sudo app env <nama> [--keys]    ubah .env (--keys: nama variabel saja, tanpa nilai)
sudo app exec <nama> <cmd...>   jalankan perintah sebagai user app, dengan .env + folder release
                                (mis. perintah admin/migrasi; jangan jalankan app sebagai root langsung)
sudo app restart <nama>         restart + health check (setelah .env diubah); worker ikut
sudo app logs <nama> --worker <w>   log satu worker (v1.9)
sudo app runtime list|add|update|remove   runtime bahasa per versi (bagian 11)
sudo app rollback <nama>        kembali ke release sebelumnya (app dan worker)
sudo app env-set <nama> <VAR>   isi/ganti satu variabel (nilai dari stdin, tidak tampil di layar/history)
sudo app env-unset <nama> <VAR> hapus satu variabel
sudo app agent-access <nama>    izinkan app ini memakai agent (untuk panel monitoring)
sudo app register <nama> --rotate-key   key deploy baru (key lama langsung tidak berlaku)
sudo app remove <nama> [--purge]        cabut app (--purge: termasuk data)
sudo app backup-setup | backup-now [nama] | backup-status       backup off-site ke R2 (bagian 7)
sudo app backup-list <nama> | backup-verify <nama> | backup-restore <nama>
sudo app dns-setup [--ip <ipv4>]        token Cloudflare + IP server ini (bagian 10)
sudo app dns-status                     origin tiap zone + status record setiap domain app
sudo app dns-sync [nama]                terapkan DNS app yang sudah di-deploy (ambil alih record A lama)
sudo app dns-origin [--force]           pindahkan trafik ke server ini (cutover saat pindah VM)
```

## 5. Keamanan

- **Satu key deploy per app.** Di `authorized_keys`, key itu dibatasi `restrict,command="app-deploy-ssh <nama>"`, sehingga
  hanya bisa mengirim `deploy <sha>` untuk app itu: tanpa shell, tanpa forwarding. Key bocor = hanya
  app itu yang bisa di-deploy ulang, dan `--rotate-key` langsung mencabutnya.
- **User `deploy`:** tanpa password, dan hanya boleh `sudo /usr/local/bin/app-deploy`.
- **`app-deploy` memvalidasi `deploy.json` secara ketat** sebelum apa pun ditulis ke Caddy atau systemd (domain, port,
  argumen start tanpa karakter khusus), dan menolak domain atau port yang dipakai app lain.
- **Service app memakai pengamanan systemd:** `ProtectSystem=strict`, `ProtectHome`, `NoNewPrivileges`, dan
  tulis hanya ke `shared/`.
- **IP pengunjung tidak bisa dipalsukan.** Caddy hanya memercayai `CF-Connecting-IP`/`X-Forwarded-For` dari rentang
  IP Cloudflare (`caddy/Caddyfile`), lalu mengirim IP asli ke app node sebagai `X-Real-IP` (selalu ditimpa). Pakai
  header itu untuk pembatas percobaan login.
- **Rahasia hanya di `shared/.env` di server.** `app env --keys` dan pesan error tidak pernah menampilkan nilainya.
- **Situs statis tidak bisa menyajikan file di luar paketnya (v1.7).** Caddy mengikuti symlink, jadi deploy situs
  statis ditolak kalau paketnya berisi symlink yang menunjuk ke luar release (dicek dengan path asli, termasuk
  symlink berantai lewat `..`) atau symlink rusak. Tanpa ini, paket bisa menyajikan file apa pun yang bisa dibaca
  user `caddy`, termasuk private key TLS semua domain.
- **DNS otomatis hanya menyentuh record miliknya (v1.8).** Platform hanya mengubah atau menghapus record yang
  kolom comment-nya persis `server-platform: origin` atau `server-platform: app <nama>`. Record email dan
  verifikasi (MX, TXT, DKIM) tidak pernah disentuh. Satu-satunya pengecualian: record A manual yang isinya sama
  dengan IP origin diambil alih menjadi CNAME (satu request batch, tanpa jeda).
- **Token Cloudflare hanya di server** (`/etc/server-platform/dns.json`, root 600), tidak pernah lewat GitHub dan
  disamarkan dari pesan error. **Output deploy tidak pernah memuat IP server atau isi record** (output itu masuk
  log GitHub Actions); IP hanya tampil di `dns-setup`, `dns-status`, dan `dns-origin` di terminal server.
- **Hanya server yang menjadi origin aktif yang boleh menghapus record DNS.** `remove` atau deploy di server lama
  setelah pindah VM tidak bisa mematikan domain yang sedang dilayani server baru.

## 6. Agent (untuk panel)

Panel ([server-panel](https://github.com/dodi345/server-panel)) tidak jalan sebagai root. Aksinya lewat **agent**:

- **Akses:** socket `/run/server-platform/agent.sock` (`root:platform-agent`, 660), diaktifkan systemd per
  permintaan (`server-platform-agent.socket`). Tidak ada proses yang jalan saat idle.
- **Operasi yang ada:** `list`, `status`, `logs`, `restart`, `rollback`, `env-keys` (nama variabel saja), `env-set`,
  dan `env-unset`. Tidak ada register/remove/exec, tidak ada perintah bebas, dan tidak ada operasi yang
  mengembalikan nilai env.
- **`env-set` / `env-unset` dengan `"restart": true` (v1.7, dipakai panel):** app langsung di-restart + health check.
  Kalau gagal, isi `.env` lama dipasang kembali persis dan app di-restart lagi, jadi salah ketik dari panel tidak
  membuat app mati (termasuk env panel itu sendiri). Hasilnya di `restart: { ok, error, reverted }`.
- **`list` / `status`:** per app: tipe, domain, port, versi aktif dan sebelumnya, hasil deploy terakhir
  (`lastDeploy`, termasuk yang gagal/rollback; v1.4), dan properti systemd (status, RAM, jumlah restart otomatis).
- **Siapa yang boleh:** hanya app yang diberi `sudo app agent-access <nama>`; app lain ditolak di level socket.
- **Audit:** setiap perubahan tercatat di journald: `journalctl -t server-platform-agent`.

## 7. Backup off-site (Cloudflare R2)

Tiap hari jam **03:00 WIB** (timer `server-platform-backup.timer`), setiap app yang punya `backup` di
`deploy.json` dibackup ke R2:

- **Isi:** file di `backup` (SQLite disnapshot dengan API backup SQLite **sebagai user app**, supaya file
  `-wal`/`-shm` tidak berubah jadi milik root, lalu dicek `integrity_check`), `.env` app, dan manifest
  (checksum tiap file, versi yang sedang jalan).
- **Enkripsi:** X25519 + AES-256-GCM. Server hanya menyimpan **kunci publik**; isi backup di R2 tidak bisa
  dibaca dari server maupun oleh siapa pun yang memegang token R2. **Kunci privat** ditampilkan sekali saat
  setup dan hanya dipakai untuk restore/verify; simpan di password manager.
- **Retensi:** 14 harian, 8 mingguan, 6 bulanan (seperti `restic --keep-daily/weekly/monthly`: yang dihitung
  hari/minggu/bulan yang punya backup, jadi backup lama tidak terbuang kalau backup sempat berhenti).
  Backup < 2 hari tidak pernah dihapus. Gagal menghapus (mis. *bucket lock*) hanya dicatat.
- **Pantauan:** hasil per app di `/var/lib/server-platform/backup-state.json`, dibaca panel lewat agent
  (peringatan kalau gagal atau terlambat). Log: `journalctl -u server-platform-backup`.

**Setup (sekali):** buat bucket R2 (tanpa akses publik) dan API token **Object Read & Write** khusus bucket
itu, lalu:

```bash
sudo app backup-setup        # endpoint/account ID, bucket, Access Key ID, Secret (tidak tampil)
                             # → tes unggah/daftar/unduh, lalu kunci privat ditampilkan SEKALI
sudo app backup-now          # backup pertama
sudo app backup-status
```

Kredensial disimpan di `/etc/server-platform/backup.json` (root, 600). Ganti kredensial tanpa ganti kunci:
`sudo app backup-setup --keep-key`. Server baru dengan kunci lama: `--public-key spb-pub-…`.

**Restore:**

```bash
sudo app backup-list grammar
sudo app backup-verify grammar                 # buka + cek checksum + integrity_check, tanpa mengubah apa pun
sudo app backup-restore grammar [latest|<file>] [--with-env]
```

Restore menghentikan app, memindahkan file lama ke `*.sebelum-restore-<waktu>`, memasang file dari backup,
lalu menjalankan app lagi dengan health check. Kalau gagal di tengah (disk penuh, izin folder, dsb.), file lama
dikembalikan ke tempatnya dan app dinyalakan lagi; pesan errornya menyebut kalau ada yang tidak bisa dikembalikan.
Kunci privat diketik (tidak tampil) atau `--key-file <path>`.
**VM hilang total:** install platform → `sudo app register <nama>` → `sudo app backup-setup --public-key …`
→ `sudo app backup-restore <nama> --with-env` → deploy ulang (Re-run job di GitHub).

## 8. Memperbarui platform

```bash
cd /opt/server-platform && sudo git pull && sudo bash setup/install.sh
```

App yang sedang jalan tidak terganggu. Template systemd dan config utama Caddy diperbarui, lalu Caddy
di-reload. `install.sh` **tidak bertanya apa pun**: ia membaca `setup.json` dan memastikan runtime di dalamnya
terpasang (server lama tanpa `setup.json` dianggap `node:24,python:3.12`, dan file dibuat).

- App node lama tetap memakai `/usr/bin/node` sampai deploy berikutnya; deploy itu memindahkannya ke
  `/opt/runtimes/node/<mayor>/bin/node`. App python dan static tidak berubah.
- Patch keamanan PHP/FrankenPHP datang **lewat update platform** (bagian 11), lalu `sudo app runtime update php 8.6`.

## 9. Troubleshooting

| Gejala | Penyebab / solusi |
|---|---|
| Job deploy: `env belum diisi: X` | `sudo app env <nama>`, isi `X`, lalu Re-run job |
| Job deploy: `crash saat start` | Lihat log yang dicetak di job, atau `sudo app logs <nama>`. Versi lama tetap jalan |
| Job deploy: `tidak menjawab dalam 60 detik` | App tidak listen di port `deploy.json`, atau path `health` salah |
| Browser: error 526 (Cloudflare) | Sertifikat belum terbit. Cek `journalctl -u caddy` dan `sudo app dns-status`. Setelah pindah VM: salin storage sertifikat Caddy dari server lama (bagian 10) |
| Job deploy: `DNS ditolak: … SSL/TLS masih Flexible` | Ubah SSL/TLS zone itu ke **Full (strict)** di Cloudflare, lalu Re-run job |
| Job deploy: `DNS ditolak: … zone belum ada di akun Cloudflare` | Tambahkan domainnya di Cloudflare dan ganti nameserver; cek juga token mencakup zone itu |
| Job deploy: `DNS ditolak: … sudah punya record … yang tidak dibuat platform` | Hapus record itu di Cloudflare (atau ubah jadi CNAME ke `origin.<zone>`), lalu Re-run job. **Di server pengganti saat pindah VM: jangan dihapus**; jalankan `dns-setup` + `dns-sync` di server lama dulu (bagian 10) |
| Job deploy: `[dns] ⚠ token Cloudflare tidak melihat zone apa pun` | Izin token berubah. Perbaiki token (bagian 10), lalu `sudo app dns-setup` dan `sudo app dns-sync` |
| Job deploy: `[dns] ⚠ Cloudflare tidak bisa dihubungi …` | App tetap ter-deploy; DNS belum dicek. Jalankan `sudo app dns-sync <nama>` |
| Job deploy: `[dns] ⚠ origin.<zone> mengarah ke server lain` | Wajar di server pengganti sebelum cutover. Pindahkan trafik: `sudo app dns-origin` |
| Browser: "too many redirects" | SSL/TLS domain di Cloudflare masih Flexible; ubah ke **Full (strict)** |
| `Permission denied (publickey)` di job | Secret `DEPLOY_SSH_KEY` salah atau key sudah di-rotate |
| `Host key verification failed` di job | Server di-install ulang: `sudo app register <nama> --rotate-key` lalu perbarui ketiga secret |
| Backup: `R2 menolak … SignatureDoesNotMatch` | Secret Access Key salah; `sudo app backup-setup --keep-key` |
| Backup: `R2 menolak … AccessDenied` | Token R2 bukan *Object Read & Write* untuk bucket itu |
| Job deploy: `backup: field tidak dikenal` | Platform di server masih versi lama; perbarui platform dulu (bagian 8) |
| Job deploy: `type: harus "node", "python", "php", "binary", atau "static"` | Server memakai platform lama (python butuh v1.6, php/binary v1.9); perbarui platform dulu (bagian 8) |
| Job deploy: `server belum punya <Bahasa> <versi>. Jalankan: sudo app runtime add …` | Jalankan perintah itu di server, lalu Re-run job. Deploy tidak memasang runtime sendiri |
| Job deploy: `file start/workers.<n>/release "<file>" tidak ada di paket` | File itu tidak ikut `package` di `deploy.json`; tambahkan lalu push |
| Job deploy: `file … "<file>" tidak bisa dijalankan (bukan file executable …)` | App binary: program harus executable (`chmod +x` di build) dan tidak menunjuk ke luar paket |
| Job deploy: `perintah release gagal (kode N); versi lama tetap jalan` | Lihat output perintah `release` di log job; versi lama tetap jalan. Perbaiki lalu Re-run |
| `install.sh`: `port 80/443 dipakai …` | Ada program selain caddy (nginx, Apache) di :80/:443. Platform butuh server khusus; hentikan program itu atau pakai server lain |
| `app runtime ensure`: `! … tercatat tapi tidak terpasang dan tidak didukung lagi; dilewati` | Entri lama di `setup.json`. Hapus: `sudo app runtime remove <bahasa> <versi>` |
| Job deploy: `deploy.json minta Python 3.x, server …` | Samakan `python` di deploy.json dengan `python3 --version` di server |

## 10. DNS Cloudflare otomatis (v1.8)

Setiap deploy memastikan domain di `deploy.json` punya record di Cloudflare. IP server hanya ada di **satu record
per zone**:

```
lajur.stackfolio.web.id    CNAME → origin.stackfolio.web.id   proxied, comment "server-platform: app lajur"
stackfolio.web.id          CNAME → origin.stackfolio.web.id   (CNAME di apex boleh; Cloudflare meratakannya)
origin.stackfolio.web.id   A     → <IP server>                proxied, comment "server-platform: origin"
```

**Pemasangan (sekali per server):**

1. Cloudflare → My Profile → API Tokens → Create Token (Custom). Izin: `Zone → Zone: Read`,
   `Zone → DNS: Edit`, `Zone → Zone Settings: Read`. Zone Resources: *All zones from an account* supaya domain
   baru langsung bisa dipakai; atau pilih zone tertentu (lebih ketat, tapi token harus diedit setiap ada domain
   baru).
2. `sudo app dns-setup`: tempel token (tidak tampil), lalu konfirmasi IP publik yang terdeteksi (atau
   `--ip <ipv4>`). Tidak ada record yang diubah di langkah ini.
3. `sudo app dns-sync`: record A lama yang diisi tangan untuk app platform diambil alih menjadi CNAME ke origin.
   Cek hasilnya dengan `sudo app dns-status`.

Subdomain yang **bukan app platform** tapi dilayani server ini: ubah sekali secara manual menjadi CNAME ke
`origin.<zone>` tanpa comment. Platform tidak menyentuhnya, tapi subdomain itu ikut pindah saat cutover.

**Saat deploy:** bentrok (record buatan orang lain di nama itu, SSL Flexible/Off, zone tidak ada) → deploy
**ditolak** sebelum app disentuh. Cloudflare tidak bisa dihubungi → deploy **tetap jalan** dengan peringatan;
ulangi dengan `sudo app dns-sync <nama>`. Domain yang dibuang dari `deploy.json` dihapus record-nya setelah
deploy berhasil. Rollback tidak memanggil Cloudflare.

**Pindah VM:**

0. **Server lama dulu:** `sudo app dns-setup` + `sudo app dns-sync`, lalu pastikan `sudo app dns-status` semuanya
   `ok`. Kalau langkah ini dilewati, deploy di server baru ditolak karena record A lama. **Jangan** menghapus
   record itu dari server baru: origin akan dibuat dengan IP baru dan trafik pindah sebelum data dipulihkan.
1. Server baru: pasang platform, `sudo app dns-setup` (IP baru), register + deploy semua app, pulihkan data.
   Deploy di sini **tidak** memindahkan trafik (origin tidak diubah; muncul peringatan "server lain").
2. Salin storage sertifikat Caddy dari server lama (`/var/lib/caddy/.local/share/caddy`, milik user `caddy`).
   Sebelum cutover server baru tidak bisa menerbitkan sertifikat sendiri, karena challenge dijawab server lama.
3. Cutover: `sudo app dns-origin` di server baru, ketik `PINDAH`. Perintah ini menolak kalau sertifikat domain
   app belum ada, atau kalau zone itu punya domain app yang belum di-deploy di server ini (`--force` untuk tetap
   lanjut). Batal pindah: jalankan `sudo app dns-origin` di server lama.

## 11. Runtime bahasa (v1.9)

Runtime app ada di `/opt/runtimes/<bahasa>/<versi>/`, jadi satu server bisa menjalankan app berbagai bahasa
**dan versi** sekaligus (mis. Node 22 dan 24 berdampingan). Pilihan pemilik tercatat di
`/etc/server-platform/setup.json`; `list` menunjukkan mana yang benar-benar terpasang.

```
sudo app runtime list                    bahasa, versi lengkap, app pemakai (termasuk release sebelumnya)
sudo app runtime add <bahasa> <versi>    pasang + catat di setup.json, mis. add php 8.6
sudo app runtime update <bahasa> <versi> patch terbaru + restart app pemakai satu per satu (Node, PHP)
sudo app runtime remove <bahasa> <versi> ditolak kalau dipakai release aktif atau sebelumnya
```

| Bahasa | Versi | Sumber |
|---|---|---|
| Node | 22, 24 | tarball resmi nodejs.org, dicek dengan `SHASUMS256.txt` |
| Python | 3.12, 3.13 | 3.12 dari Ubuntu; 3.13 dari PPA resmi Canonical `ppa:canonical-python-maintainers/python-backports` |
| PHP | 8.6 | FrankenPHP v1.14.0 (binary statis), dicek sha256 |
| Go | | tidak ada runtime; hanya dicatat, program dibangun di GitHub |

- Semua unduhan dicek sha256 sebelum dipakai; gagal cek = tidak ada file tersisa dan `setup.json` tidak berubah.
- Node/PHP disimpan di folder versi lengkap (`node/24.24.0/`) dengan symlink mayor (`node/24`), jadi update dan
  kembali ke versi lama hanya mengganti symlink. `update` yang gagal (app tidak sehat) mengembalikan symlink dan
  me-restart ulang app yang sudah terlanjur dipindah, lalu keluar dengan error.
- **Kembali ke versi sebelumnya setelah `update` berhasil:** `update` menyimpan satu folder versi sebelumnya.
  Arahkan symlink ke folder itu (nama relatif, seperti yang dibuat platform), lalu restart tiap app pemakainya
  (`sudo app runtime list`):

  ```bash
  ls -l /opt/runtimes/node/                       # 24 -> 24.24.0, folder sebelumnya mis. 24.23.1
  sudo ln -sfn 24.23.1 /opt/runtimes/node/24
  sudo app restart <nama>                         # health check; worker ikut di-restart
  ```

  PHP sama: `sudo ln -sfn <folder lama, mis. 8.6.0-frankenphp1.14.0> /opt/runtimes/php/8.6`. `install.sh` tidak
  memindah symlink; `runtime update` berikutnya memindahkannya lagi ke patch terbaru.
- Deploy **tidak memasang runtime sendiri**; kalau belum ada, pesannya memberi perintah `app runtime add`.
- `setup.json` mencatat pilihan pemilik. Entri yang tercatat tapi sudah tidak didukung dilewati dengan
  peringatan `!` beserta cara menghapusnya (`sudo app runtime remove …`); `install.sh` tidak ikut gagal.
- **Satu versi PHP per server (8.6).** FrankenPHP hanya merilis satu versi PHP per rilis, dan paket apt-nya tidak
  bisa dipasang berdampingan, jadi beberapa versi PHP sekaligus tidak didukung.
- **Patch keamanan PHP/FrankenPHP lewat update platform.** Platform mengunci FrankenPHP v1.14.0 dengan sha256,
  karena aset rilis terbaru dibangun ulang setiap hari (hash tidak stabil). Urutannya:
  1. `cd /opt/server-platform && sudo git pull && sudo bash setup/install.sh`
  2. `sudo app runtime update php 8.6`

  `sudo app runtime update php 8.6` menjelaskan hal yang sama di layar.
- **Python 3.13 dari PPA Canonical:** hapus PPA itu sebelum upgrade rilis Ubuntu (saran Canonical).
- Node milik platform (NodeSource, `/usr/bin/node`) terpisah dari runtime app dan selalu terpasang.

## Pengembangan

```bash
npm test     # node --test: manifest, render, deploy/rollback di folder sementara, CLI, backup
             # (enkripsi, retensi, snapshot SQLite sungguhan, restore, SigV4 dicocokkan dengan botocore),
             # validasi Caddyfile + situs statis yang benar-benar disajikan image caddy:2 (kalau Docker ada)
```

Tanpa dependency npm. Kode server di `lib/` (ESM + JSDoc), perintah di `bin/`, skrip setup di `setup/`.
