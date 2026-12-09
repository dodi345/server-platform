# Setup server sesuai kebutuhan: pilihan bahasa, swap, dan pengamanan (v1.9): desain

Status: selesai dibangun 2026-12-09 (v1.9)

## Maksud

Sekarang setup server-platform selalu memasang hal yang sama, mengikuti app-app pemilik: Node 24, Python 3.12,
swap 2G, login SSH dengan password, ufw, fail2ban, zona waktu Asia/Jakarta. Pemilik ingin platform bisa dipakai
orang lain yang kebutuhannya berbeda (kata pemilik: "kebutuhan orang beda beda di server nya") dan aman dipasang
di server produksi:

- Saat setup ada **pilihan bahasa pemrograman**: Node, PHP, Go, Python. Contoh pemilik: "project gua php semua,
  nanti pas mau setup ada pilihan node, php, go, nah gua pilih php". Yang dipasang hanya yang dipilih.
- **Swap opsional**, dan langkah setup lain juga jadi pilihan, supaya cocok untuk server produksi yang sudah
  punya aturan sendiri.
- **Satu server bisa berisi app dengan bahasa berbeda** (pertanyaan pemilik: "kalo di satu server beda beda
  bahasa pemrograman gimana").

## Kondisi sekarang

- `setup/bootstrap.sh` (sekali di VM baru): update sistem, user sudo dengan login password, SSH tanpa root,
  fail2ban, ufw, swap (`--swap 2G` default; dilewati kalau sudah ada swap), update keamanan otomatis, batas
  journald, zona waktu (`--timezone Asia/Jakarta` default), lalu menjalankan `setup/install.sh`.
- `setup/install.sh` (dipasang ulang setiap update platform): dbus, Caddy, **Node 24 dari NodeSource di
  `/usr/bin/node`**, Python 3 bawaan Ubuntu, perintah `app`, user deploy, sudoers, template systemd, agent panel,
  timer backup, config Caddy. Bisa dijalankan tanpa bootstrap.
- **Platform sendiri butuh Node**: `bin/app`, `bin/app-deploy`, `bin/app-agent` adalah skrip Node (`lib/*.js`).
- Tipe app di `deploy.json` (`lib/manifest.js`): `node`, `python`, `static`.
  - `node`: `start[0] === "node"`, dijalankan dengan `/usr/bin/node`; `deploy.json` `"node": "24"` harus sama
    dengan mayor Node server (`checkRuntime` di `lib/deploy.js`). Jadi semua app Node satu server memakai satu
    versi, dan versi itu sama dengan Node milik platform.
  - `python`: `/usr/bin/python<versi>` (paket Ubuntu), dependency di `vendor/` dibangun di GitHub; versi harus
    sama persis (mayor.minor).
  - `static`: dilayani Caddy langsung.
- Semua app service: satu proses di `127.0.0.1:<port>`, unit `app@<nama>` (user `app-<nama>`, sandbox systemd,
  `MemoryMax`), health check HTTP ke port itu, Caddy `reverse_proxy` dari domain ke port.
- Build selalu di GitHub (`.github/workflows/deploy.yml`, dipanggil repo app dengan `@main`): membaca
  `deploy.json`, `setup-node` / `setup-python` sesuai field-nya, menjalankan `build`, mengirim paket. **Server
  tidak pernah build.**
- Server pemilik sekarang: app `lajur` (Node 24), `grammar` dan `tools` (Python 3.12), `panel` (Node),
  `portfolio` (static).

## Tujuan

1. Setup menanyakan (atau menerima opsi untuk) bahasa yang dipasang: **Node, PHP, Python, Go**, boleh lebih
   dari satu, boleh tidak sama sekali. Yang tidak dipilih tidak dipasang.
2. Bahasa dan versi lain bisa ditambah setelah setup: `sudo app runtime add <bahasa> <versi>`.
3. Satu server bisa menjalankan app berbagai bahasa **dan berbagai versi** sekaligus (mis. app Node 22 dan
   Node 24 berdampingan), masing-masing dengan runtime versinya sendiri.
4. Tipe app baru: **`php`** (Laravel dan sejenisnya) dan **`binary`** (Go, Rust, atau program apa pun yang
   sudah dibangun di GitHub).
5. Swap opsional: ukuran pilihan atau `none`.
6. Langkah pengamanan bootstrap jadi pilihan: login SSH dengan password, firewall ufw, fail2ban, update
   keamanan otomatis, zona waktu.
7. Bisa jalan tanpa bertanya (semua lewat opsi) untuk otomatisasi; pilihan tersimpan, jadi update platform
   tidak bertanya lagi.
8. App bisa punya **proses pendamping** (antrian, jadwal, worker) dan **perintah `release`** yang dijalankan sebelum
   versi baru aktif (mis. migrasi database). Dipilih pemilik ("pilihan B") supaya Laravel dan sejenisnya bisa
   dipakai penuh; berlaku untuk semua bahasa.
9. Tampilan terminal setup menarik dan bersih (permintaan pemilik: "supaya menarik dan enak diliat clean").

## Bukan tujuan

- Database server (MySQL, PostgreSQL, Redis): tidak dipasang atau di-backup platform di versi ini.
- WordPress dan app PHP lain yang menulis ke folder kodenya sendiri (plugin, update, upload ke folder kode).
- Docker, buildpack, atau build di server.
- Distro selain Ubuntu 24.04 x86_64.
- Menghapus Node milik platform (platform tetap ditulis dalam Node).
- Perubahan tampilan server-panel (panel cukup tetap berfungsi dengan tipe app baru).

## Anti-tujuan (gagal walau secara teknis jalan)

- **Server yang sudah jalan rusak atau berubah perilaku setelah update platform.** App lajur, grammar, tools,
  panel, dan portfolio harus tetap jalan tanpa mengubah `deploy.json`-nya, dan `install.sh` di server lama tidak
  boleh menanyakan apa pun atau mencopot Node 24 / Python 3.12.
- **Deploy app lama gagal karena workflow GitHub berubah.** Repo app memanggil workflow dengan `@main`, jadi
  perubahan workflow langsung berlaku ke semua app.
- **Runtime terpasang tanpa diverifikasi** (unduhan tanpa cek checksum/tanda tangan).
- **Setup interaktif yang macet** saat dijalankan tanpa terminal (mis. dari skrip atau cloud-init).
- **Update runtime membuat app mati tanpa jalan kembali.**

## Batasan

- VM kecil (1 CPU, 1 GB RAM): tanpa Docker, tanpa proses tambahan yang tidak dipakai.
- Pola app tetap: satu proses HTTP di `127.0.0.1:<port>`, unit `app@<nama>` dengan sandbox yang sama, health
  check HTTP, Caddy di depan. Tipe baru harus masuk pola ini. Proses pendamping (tujuan 8) memakai user, sandbox,
  env, dan release yang sama, tapi tidak membuka port dan tidak di belakang Caddy.
- Rilis tidak berubah setelah deploy (rollback = ganti symlink `current`); data hanya di `shared/`.
- Setup tetap aman dijalankan ulang (idempotent).
- Semua perintah sebagai root lewat `sudo`; token/secret tidak pernah dicetak.
- Server dipakai khusus untuk platform (keputusan saya): platform memegang Caddy, port 80/443, dan
  `/etc/caddy/Caddyfile` seperti sekarang. `install.sh` berhenti dengan pesan jelas kalau port 80/443 sudah
  dipakai program lain (nginx, Apache), bukan menimpa atau berbagi. Hidup berdampingan dengan web server lain
  bukan tujuan v1.9.

## Pendekatan yang dipertimbangkan

1. **Runtime dipasang di server, per bahasa dan versi (dipilih).** Setup memasang bahasa yang dipilih; bahasa
   lain lewat `app runtime add`. App dengan versi sama berbagi runtime; versi berbeda berdampingan. Go/Rust tidak
   butuh runtime. Paling ringan, meneruskan kode yang ada, update keamanan runtime sekali per server. Kekurangan:
   tiap bahasa baru butuh sedikit kode platform.
2. **Runtime dibawa di paket app.** GitHub membungkus app beserta Node/PHP/Python-nya. Server tidak perlu apa-apa,
   tapi tiap deploy mengirim 40–100 MB lagi dan update keamanan runtime berarti deploy ulang semua app.
3. **Docker.** Paling fleksibel, tapi RAM lebih besar, platform dirombak total, dan bertentangan dengan prinsip
   platform (tanpa Docker).

Pemilik meminta rekomendasi dan menerima pendekatan 1.

## Desain

### Pilihan setup

Opsi baru `bootstrap.sh` (semua juga ditanyakan kalau tidak diberikan dan stdin adalah terminal):

| Opsi | Nilai | Default | Keterangan |
|---|---|---|---|
| `--runtime` | daftar `bahasa:versi` dipisah koma, mis. `node:24,php:8.6`; `none` | `node:24,python:3.12` | Go ditulis `go` tanpa versi (tidak memasang apa pun, hanya dicatat). |
| `--swap` | ukuran (`2G`, `512M`) atau `none` | saran dari RAM | Saran mengikuti SwapFaq Ubuntu tanpa hibernasi: RAM ≤ 1 GB → sama dengan RAM; lebih → akar RAM dalam GB, dibulatkan (2 GB → 1G, 4 GB → 2G, 8 GB → 3G); builder memverifikasi tabelnya. Tetap dilewati kalau server sudah punya swap. |
| `--ssh-password` | `yes` / `no` | `yes` | `no` = hanya SSH key (dianjurkan untuk produksi; setup menolak `no` kalau user belum punya `authorized_keys`, supaya tidak terkunci). |
| `--firewall` | `yes` / `no` | `yes` | ufw: SSH, 80, 443. `no` untuk server yang firewall-nya diatur di luar (cloud firewall). |
| `--fail2ban` | `yes` / `no` | `yes` | |
| `--auto-updates` | `yes` / `no` | `yes` | |
| `--timezone` | nama zona, atau `keep` | `Asia/Jakarta` | `keep` = tidak diubah. |
| `--yes` | — | — | Tanpa pertanyaan sama sekali; nilai yang tidak diberikan = default. |

Default sama dengan perilaku sekarang, kecuali ukuran swap yang kini disarankan dari RAM (keputusan saya).

Alur interaktif dan tampilannya: lihat "Tampilan terminal setup". Tanpa terminal (stdin bukan TTY) dan tanpa
`--yes`: pakai default, cetak ringkasannya, tidak bertanya (tidak boleh macet).

Versi per bahasa: platform menyimpan daftar versi yang didukung per bahasa (mis. Node 22/24, PHP 8.6,
Python 3.12/3.13); di menu, versi terbaru yang didukung terpilih otomatis dan bisa diganti. Daftar persisnya
ditentukan builder dari sumber yang terverifikasi.

### Tampilan terminal setup

Dibuat dengan **bash murni** (warna ANSI, menu dengan tombol panah), tanpa paket tambahan, supaya jalan di VPS
kosong. Pemilik menyetujui gaya ini:

```
  server-platform v1.9
  Setup server baru · Ubuntu 24.04 · 1 CPU · 1 GB RAM

  Bahasa untuk app                 ↑↓ pindah · spasi pilih · enter lanjut
  › [ ] Node     24
    [x] PHP      8.6
    [ ] Python   3.12
    [ ] Go       tanpa runtime

  Swap
    ( ) Tanpa swap
  › (•) 1G       disarankan untuk RAM 1 GB
    ( ) 2G
    ( ) Ukuran lain…

  Pengamanan
    [x] Login SSH hanya dengan key
    [x] Firewall ufw (22, 80, 443)
    [x] fail2ban
    [x] Update keamanan otomatis

  ── Ringkasan ─────────────────────────────────
    Bahasa      PHP 8.6
    Swap        1G
    SSH         key saja (key root disalin ke dodi)
    Keamanan    ufw · fail2ban · update otomatis
    Zona waktu  Asia/Jakarta

  Lanjut? [Y/n]

  ✓ Update sistem                      42s
  ✓ User dodi (sudo, key SSH)           1s
  ✓ Swap 1G                             2s
  ⠹ Memasang PHP 8.6…
    Caddy
    Platform

  Log lengkap: /var/log/server-platform/setup.log
```

- **Baris kepala dinamis:** OS dari `/etc/os-release`, CPU dari `nproc`, RAM dari `/proc/meminfo` (dibulatkan; VM
  1 GB terbaca ±960 MB). Judul jadi "Update platform" kalau `setup.json` sudah ada. Bukan Ubuntu 24.04 x86_64:
  berhenti di layar pertama dengan pesan jelas, sebelum mengubah apa pun.
- **Menu:** banyak pilihan (`[x]`) untuk bahasa dan pengamanan, satu pilihan (`(•)`) untuk swap; "Ukuran lain…"
  meminta ketikan (`512M`, `3G`). Zona waktu: ketikan dengan default `Asia/Jakarta` (atau `keep`). Opsi yang
  sudah diberikan di baris perintah tidak ditanyakan lagi.
- **Progres:** satu baris per langkah dengan animasi, ✓ hijau + lama waktunya kalau selesai. Output apt dan
  installer masuk ke `/var/log/server-platform/setup.log` (root, 0600), tidak ke layar. Gagal: ✗ merah, 20
  baris terakhir log, dan path log, lalu keluar dengan kode error.
- **Prompt password** (`adduser` / `passwd`) tetap tampil langsung di terminal dan tidak masuk log.
- **Selesai:** total waktu dan langkah berikutnya (`sudo app register <nama-app>`).
- **Tanpa terminal atau `NO_COLOR`:** baris teks biasa tanpa warna, animasi, dan kode kursor, supaya log
  cloud-init/skrip tetap rapi.
- `install.sh` (update platform) memakai gaya progres yang sama. Perintah `app runtime …` yang baru memakai simbol
  yang sama (✓ ✗); perintah `app` lain tidak berubah.

`install.sh` juga menerima `--runtime` (untuk server produksi yang tidak memakai bootstrap).

**Penyimpanan pilihan:** `/etc/server-platform/setup.json` (root, 0600, dikelola perintah `app`) berisi runtime
terpasang; pilihan bootstrap disimpan bootstrap sendiri di `/etc/server-platform/bootstrap.conf` (root, 0600,
`KUNCI=nilai`) dan dipakai sebagai default kalau bootstrap dijalankan ulang (keputusan saya: bash tidak perlu
menulis JSON). `install.sh` (update platform) membaca `setup.json` dan memastikan runtime di dalamnya terpasang; tidak
bertanya. **Server lama tanpa `setup.json`** dianggap `node:24,python:3.12` (yang dipasang `install.sh` hari ini),
dan file dibuat dengan isi itu.

### Node milik platform vs runtime app

- Node platform tetap NodeSource di `/usr/bin/node` (mayor dikunci di `install.sh`, sekarang 24), **selalu
  terpasang**, apa pun pilihan bahasa. Ringkasan setup menyebutnya sebagai "Node untuk platform" supaya jelas.
- Runtime app terpisah di `/opt/runtimes/<bahasa>/<versi>/`. App tidak lagi memakai `/usr/bin/node` setelah
  deploy berikutnya.

### Runtime per bahasa

| Bahasa | Field `deploy.json` | Lokasi | Sumber (keputusan saya, builder memverifikasi) |
|---|---|---|---|
| Node | `"node": "24"` (mayor) | `/opt/runtimes/node/24/bin/node` | Tarball resmi nodejs.org, patch terbaru mayor itu, dicek dengan `SHASUMS256.txt`. |
| Python | `"python": "3.12"` | `/usr/bin/python3.12` (seperti sekarang) | 3.12 dari Ubuntu; versi lain dari PPA backport resmi Canonical (deadsnakes tidak dipakai, lihat "Catatan pelaksanaan (v1.9)"). |
| PHP | `"php": "8.6"` | `/opt/runtimes/php/8.6/` (FrankenPHP) | FrankenPHP; sumber paket per versi PHP diteliti builder (lihat "Diserahkan ke builder"). |
| Go / Rust / lainnya | — | — | Tidak ada; program dibangun di GitHub. |

Tiap runtime Node/PHP disimpan di folder berversi lengkap (mis. `node/24.11.1/`) dengan symlink mayor
(`node/24` → `24.11.1`), supaya update dan kembali ke versi lama hanya mengganti symlink.

**Perintah baru:**

- `sudo app runtime list`: bahasa, versi terpasang (lengkap), app yang memakainya.
- `sudo app runtime add <bahasa> <versi>`: pasang, catat di `setup.json`.
- `sudo app runtime update <bahasa> <versi>`: pasang patch terbaru versi itu, pindahkan symlink, restart app yang
  memakainya satu per satu dengan health check; kalau ada yang gagal, symlink dikembalikan dan app di-restart
  lagi, lalu perintah keluar dengan error.
- `sudo app runtime remove <bahasa> <versi>`: ditolak kalau masih dipakai app.

**Deploy:** `checkRuntime` memeriksa runtime yang diminta `deploy.json` ada di `/opt/runtimes` (atau `/usr/bin/python…`).
Kalau tidak ada, deploy gagal dengan pesan berisi perintah yang perlu dijalankan, mis.
`server belum punya PHP 8.6. Jalankan: sudo app runtime add php 8.6`. Deploy tidak memasang runtime sendiri
(keputusan saya: deploy tidak boleh mengunduh hal besar atau mengubah server diam-diam).

### Tipe app baru

**Framework tidak penting bagi platform.** Pemilik bertanya: "misal ada orang yang buat framework dia sendiri".
Platform hanya melihat bahasa (runtime yang dipasang) dan cara menjalankan (`start`); syaratnya satu: app
mendengarkan HTTP di `127.0.0.1:<port>` dan menjawab `health`. Jadi framework buatan sendiri jalan dengan cara
yang sama seperti Next.js, Laravel, atau Flask:

- Node / Python: `start` bebas (sudah begitu sekarang), mis. `["node", "server.js"]`.
- PHP dengan front controller (`public/index.php`, pola hampir semua framework PHP): mode `root`.
- PHP yang menjalankan server HTTP-nya sendiri (ReactPHP, Swoole, server buatan sendiri): mode `start`,
  mis. `["php", "server.php"]`, dijalankan dengan PHP CLI dari runtime versi itu (keputusan saya).
- Bahasa yang bisa jadi satu file program (Go, Rust, Zig, C, Deno `compile`, Bun `--compile`): tipe `binary`.
- Bahasa yang butuh runtime di luar daftar (Ruby, Java, dll.): belum didukung di v1.9; menambahkannya = satu
  pemasang runtime + satu tipe app, mengikuti pola PHP.

**`php`** (FrankenPHP, Laravel dan sejenisnya):

```json
{
  "name": "toko",
  "type": "php",
  "php": "8.6",
  "domains": ["toko.example.com"],
  "build": "composer install --no-dev --optimize-autoloader",
  "package": ["app", "bootstrap", "config", "public", "routes", "vendor", "artisan", "composer.json"],
  "root": "public",
  "port": 4800,
  "health": "/up",
  "shared": ["storage"],
  "memory": "256M"
}
```

- Dua mode, tepat satu yang diisi:
  - `root` (contoh di atas): FrankenPHP melayani folder itu di `127.0.0.1:<port>` (tanpa HTTPS sendiri; Caddy di
    depan tetap memegang domain dan sertifikat). Perintah start dibuat platform.
  - `start`: `start[0] === "php"`, sisanya argumen untuk PHP CLI versi itu; app sendiri yang membuka port.
- Folder yang harus bisa ditulis app (Laravel: `storage`) lewat `shared` yang sudah ada (nama folder di akar
  release saja, seperti sekarang). `bootstrap/cache` **tidak** di-share: isinya (`packages.php`, `services.php`)
  dibuat `composer install` saat build di GitHub dan ikut rilis, jadi rollback tetap membawa cache yang cocok.
  `route:cache` / `view:cache` boleh di `build`; `config:cache` tidak (env ada di server). (Keputusan saya.)
- `php.ini` tambahan per app opsional (`php_ini`: **folder** di paket; semua `*.ini` di dalamnya dimuat lewat
  `PHP_INI_SCAN_DIR`, keputusan saya karena FrankenPHP memuat file tambahan per folder). Ekstensi PHP = yang disediakan sumber
  FrankenPHP terpilih; daftarnya didokumentasikan.
- Workflow GitHub: `setup-php` dengan versi dari `deploy.json` (untuk `composer install`).

**`binary`** (Go, Rust, apa pun yang dibangun di GitHub):

```json
{
  "name": "api",
  "type": "binary",
  "domains": ["api.example.com"],
  "build": "CGO_ENABLED=0 go build -o api ./cmd/api",
  "package": ["api"],
  "port": 4900,
  "start": ["./api", "--port", "4900"],
  "health": "/health"
}
```

- `start[0]` = path file program di paket (relatif terhadap folder release, harus ada dan executable, tidak
  boleh keluar dari folder release).
- Tidak ada pemeriksaan runtime. Runner GitHub `ubuntu-24.04` x86_64 = arsitektur server.
- Workflow GitHub: `setup-go` kalau `deploy.json` punya `"go"` (versi Go untuk build saja). Rust dan lainnya
  memakai alat yang sudah ada di runner atau langkah `build` sendiri.

Unit `app@.service`: `Environment=NODE_ENV=production` **tetap di template** (keputusan saya saat menyusun rencana:
memindahkannya akan membuat app Node lama yang belum di-deploy ulang kehilangan `NODE_ENV` saat restart; untuk app
PHP/binary variabel itu tidak berpengaruh). Sandbox dan `MemoryMax` sama untuk semua tipe.

### Proses pendamping dan perintah `release` (pilihan B)

Pemilik memilih B: app (tipe service mana pun: `node`, `python`, `php`, `binary`; bukan `static`) boleh punya
proses pendamping dan perintah `release`.

```json
{
  "name": "toko",
  "type": "php",
  "php": "8.6",
  "root": "public",
  "port": 4800,
  "release": ["php", "artisan", "migrate", "--force"],
  "workers": {
    "queue": { "start": ["php", "artisan", "queue:work", "--max-time=3600"], "memory": "128M" },
    "jadwal": { "start": ["php", "artisan", "schedule:work"] }
  }
}
```

**`workers`** (opsional):

- Nama worker: huruf kecil/angka/`-`, maksimal 5 worker per app (keputusan saya; VM kecil).
- `start` mengikuti aturan `start` tipe app itu (runtime yang sama; untuk `binary`, path file program di paket).
  `memory` opsional, default sama dengan app.
- Masing-masing jadi unit systemd sendiri dari template baru dengan user `app-<nama>`, sandbox, env
  (`shared/.env`), dan folder release yang **sama** dengan app; tanpa port, tanpa health check HTTP, tidak di
  belakang Caddy. Nama unit ditentukan builder (mis. `app-worker@toko:queue`).
- Jadwal ditangani sebagai worker yang terus jalan (`schedule:work`, `node-cron`, dll.), bukan timer systemd
  (keputusan saya: satu model untuk semua bahasa).
- Worker yang dihapus dari `deploy.json` dihentikan dan unitnya dibersihkan saat deploy.

**`release`** (opsional): satu perintah, aturan seperti `start`, dijalankan **sekali per deploy** di folder release
baru sebagai user app dengan env app, **sebelum** versi baru aktif (versi lama masih melayani). Batas waktu 10 menit
(keputusan saya). Gagal atau lewat batas waktu: deploy dibatalkan, release baru dihapus, app dan worker lama tetap
jalan; outputnya tampil di log GitHub Actions. Catatan di README: perintah `release` (mis. migrasi) tidak dibatalkan
oleh rollback, jadi perubahan database harus tetap cocok dengan versi sebelumnya.

**Urutan deploy baru:** paket → `prepareRelease` → DNS → **`release`** → `activate` (ganti `current`, restart app,
health check) → **restart worker**, masing-masing harus tetap `active` tanpa restart selama 10 detik → selesai.
Worker gagal = deploy gagal, dan `restore` mengembalikan app **dan** worker ke release sebelumnya.

**Perintah yang ikut berubah:**

- `rollback`, `restart`: app dan semua workernya.
- `status`: daftar worker beserta statusnya. `logs <nama> --worker <worker>`: log worker.
- `remove`: menghentikan dan membersihkan unit worker.
- `exec`: `php` dipetakan ke PHP CLI versi app (seperti `node`/`python` sekarang).
- Agent panel tetap jalan; menampilkan worker di panel bukan tujuan v1.9.

### Swap dan pengamanan

- Swap: `none` = tidak membuat `/swapfile`; swap yang sudah ada tidak dihapus (keputusan saya: bootstrap tidak
  mencopot hal yang dibuat orang lain). `vm.swappiness=10` hanya ditulis kalau platform yang membuat swap.
- User harian (keputusan saya, supaya `--ssh-password no` dan setup tanpa terminal tidak mengunci atau macet):
  - Kalau `~<user>/.ssh/authorized_keys` belum ada, bootstrap menyalin key dari `/root/.ssh/authorized_keys`
    (dan dari user `ubuntu` kalau ada), karena provider biasanya menaruh key di sana dan root tidak bisa login
    lagi setelah bootstrap.
  - Password sudo hanya diminta lewat terminal (`adduser` / `passwd` seperti sekarang). Tanpa terminal dan user
    belum punya password: bootstrap berhenti di **pemeriksaan awal**, sebelum update sistem, user, SSH, atau
    pengamanan disentuh, dengan pesan "buat user dan passwordnya dulu, atau jalankan dari terminal". Satu-satunya
    perubahan sebelum pemeriksaan awal: kalau user sudah ada dan belum punya key yang bisa dipakai, key dari
    `root`/`ubuntu` disalin ke user itu (supaya hitungan key benar). Tidak ada opsi password di baris perintah (terlihat di `ps`
    dan riwayat shell) dan tidak ada sudo tanpa password.
- `--ssh-password no`: `PasswordAuthentication no`; ditolak kalau setelah langkah di atas
  `~<user>/.ssh/authorized_keys` tetap kosong.
- `--firewall no`, `--fail2ban no`, `--auto-updates no`: langkah itu dilewati (tidak mencopot yang sudah ada).
- `--timezone keep`: zona waktu tidak diubah.

### Kompatibilitas server lama (urutan update)

1. `git pull && sudo bash setup/install.sh`: tanpa pertanyaan; membuat `setup.json` dengan `node:24,python:3.12`;
   memasang `/opt/runtimes/node/24`; `/usr/bin/node` dan Python tetap.
2. App yang sudah jalan tetap memakai `/usr/bin/node` sampai deploy berikutnya (drop-in lama tidak disentuh).
3. Deploy berikutnya menulis drop-in baru dengan `/opt/runtimes/node/24/bin/node`.
4. Workflow GitHub `@main` untuk app node/python/static harus menghasilkan paket yang sama persis seperti sekarang.
5. App tanpa `workers` dan `release` (semua app pemilik sekarang) berjalan dengan urutan deploy yang sama seperti
   sekarang; tidak ada unit worker yang dibuat.

### Pengujian

- Unit test (`node --test`, pola sistem palsu yang sudah ada):
  - `manifest.js`: tipe `php` dan `binary` (field wajib/terlarang, path `start` binary, `root`, versi PHP).
  - `deploy.js`: pesan runtime belum ada; ExecStart per tipe; app node lama tanpa
    perubahan `deploy.json` tetap valid.
  - Runtime: add (checksum salah ditolak), list, update (restart + health check; gagal → symlink kembali),
    remove ditolak kalau dipakai.
  - `setup.json`: tidak ada → default lama; dibaca install.sh.
  - `workers`/`release` di manifest: nama, jumlah maksimal, aturan `start`, tidak boleh untuk `static`.
  - Deploy: `release` gagal / lewat batas waktu → versi lama tetap jalan, release baru dihapus; worker gagal
    → app dan worker kembali ke release sebelumnya; worker yang dihapus dari `deploy.json` dihentikan; rollback
    dan restart ikut worker; app tanpa worker tidak berubah perilakunya.
  - Saran swap dari RAM (beberapa ukuran RAM) dan pembacaan baris kepala (os-release, nproc, meminfo palsu).
- Skrip setup (bash): test untuk penguraian opsi dan default non-interaktif (mis. `bats` tidak ada; builder
  memilih cara uji yang tidak menambah dependency, misalnya fungsi penguraian opsi dipisah dan diuji dengan
  bash murni di CI).
- Uji manual sebelum dianggap selesai: VM baru (atau container Ubuntu 24.04 untuk bagian yang tidak butuh
  systemd) dengan `--runtime php:8.6 --swap none --ssh-password no`; deploy contoh app PHP dan Go; update
  platform di server pemilik dan deploy ulang lajur.

### Dokumentasi

- README: bagian "Pilihan setup", "Runtime" (`app runtime …`), tipe `php` dan `binary`, `workers` dan `release`
  (termasuk catatan migrasi vs rollback), cara pasang di server produksi tanpa bootstrap.
- `templates/deploy.php.json`, `templates/deploy.binary.json`.

## Keputusan yang saya ambil (bisa dikoreksi pemilik)

- Default semua opsi = perilaku sekarang (bootstrap lama tetap menghasilkan server yang sama).
- PHP lewat FrankenPHP, bukan PHP-FPM (FrankenPHP berbicara HTTP di satu port seperti app lain; FPM butuh
  FastCGI dan health check berbeda).
- Deploy tidak memasang runtime sendiri; hanya memberi perintahnya.
- Runtime Node app dari tarball resmi per versi, bukan NodeSource (NodeSource hanya bisa satu versi per server).
- `NODE_ENV=production` tetap di template `app@.service` untuk semua tipe, supaya app Node lama tidak kehilangannya.
- `install.sh --runtime` hanya menambah runtime, tidak pernah mencopot.
- `app runtime remove` menolak runtime yang dipakai release aktif **atau release sebelumnya** (supaya rollback
  tetap jalan), dan menolak Python bawaan Ubuntu.
- Action GitHub baru (`setup-php`, `setup-go`) dikunci ke commit tertentu.
- `bootstrap/cache` Laravel ikut rilis, tidak di-share; user harian mendapat key SSH dari root; server khusus
  platform (detail di bagian masing-masing).
- Versi: v1.9.
- Tampilan setup dengan bash murni (bukan `whiptail` atau `gum`); log installer ke `/var/log/server-platform/setup.log`.
- Ukuran swap default disarankan dari RAM (SwapFaq Ubuntu), bukan lagi selalu 2G.
- Worker: maksimal 5 per app, jadwal sebagai worker yang terus jalan (bukan timer systemd), harus tetap hidup 10
  detik setelah restart; `release` dengan batas waktu 10 menit.

## Diserahkan ke builder

Semua butir di bawah sudah dijawab saat membangun: lihat "Catatan pelaksanaan (v1.9)", `lib/runtimes.txt` (versi yang
didukung), dan `lib/workers.js` (unit worker dan cara menjalankan `release`).

- **Sumber FrankenPHP per versi PHP:** apakah paket apt resmi FrankenPHP bisa memasang beberapa versi PHP
  berdampingan, atau binary statis per rilis (yang mengikat satu versi PHP). Kalau tidak ada cara yang andal
  untuk beberapa versi, v1.9 mendukung satu versi PHP per server dan ini ditulis di README.
- Daftar ekstensi PHP yang tersedia dan cara menambah ekstensi (kalau sumbernya mendukung).
- Cara FrankenPHP dijalankan tanpa HTTPS dan tanpa admin API yang bentrok dengan Caddy utama (port admin
  2019 sudah dipakai Caddy sistem).
- Sumber Python selain 3.12 (PPA Canonical vs deadsnakes) setelah dicek status keduanya.
- Struktur kode untuk logika runtime (file baru di `lib/`, mis. `lib/runtime.js`).
- Apakah server-panel perlu penyesuaian kecil supaya tipe `php`/`binary` dan app dengan worker tampil benar.
- Nama unit template worker dan cara menjalankan `release` (mis. `systemd-run` seperti `app exec`).
- Daftar versi yang didukung per bahasa.

## Catatan pelaksanaan (v1.9)

Keputusan saat membangun yang berbeda dari atau melampaui spesifikasi di atas:

- **PHP satu versi per server: 8.6.** FrankenPHP hanya menyediakan satu versi PHP per rilis (binary statis, dan
  paket apt tidak bisa berdampingan), jadi `runtimes.txt` berisi `php 8.6` dan contoh `8.4`/`8.3` di spesifikasi
  diganti 8.6.
- **FrankenPHP dikunci v1.14.0 dengan sha256.** Aset rilis terbaru dibangun ulang tiap hari sehingga hash-nya tidak
  stabil. Patch PHP/FrankenPHP datang lewat update platform (`git pull && sudo bash setup/install.sh`), lalu
  `sudo app runtime update php 8.6`.
- **Config FrankenPHP:** alamat situs `http://:<port>` dengan `bind 127.0.0.1`. Bentuk `http://127.0.0.1:<port>`
  menjadi pencocok Host, sehingga permintaan nyata dari Caddy (Host domain) dijawab 200 kosong sementara health
  check lolos.
- **Python:** 3.12 dari Ubuntu, 3.13 dari PPA resmi Canonical (`python-backports`), bukan deadsnakes. Canonical
  menyarankan menghapus PPA itu sebelum upgrade rilis Ubuntu. Ekstensi PHP = bawaan binary statis; tidak bisa
  ditambah tanpa build FrankenPHP sendiri.
- **`setup.json`** mencatat pilihan pemilik; `app runtime list` menunjukkan yang terpasang. Entri tercatat yang
  sudah tidak didukung dilewati dengan peringatan `!` (cara menghapusnya disebut), tidak menggagalkan `install.sh`.
- **Contoh Go:** `"go": "1.27"` di `templates/deploy.binary.json`.
- **Keamanan bootstrap (melampaui spesifikasi):** `--user root` ditolak; akun sistem (UID < 1000 atau shell
  nologin/false) ditolak; key SSH disalin hanya kalau user belum punya key yang bisa dipakai dan key ber-`command=`
  (cloud-init) tidak pernah disalin; `--ssh-password no` tanpa key berhenti di pemeriksaan awal,
  sebelum update sistem, user, SSH, atau pengamanan disentuh (satu-satunya perubahan sebelum pemeriksaan awal: kalau
  user sudah ada dan belum punya key yang bisa dipakai, key dari `root`/`ubuntu` disalin ke user itu); ufw membuka
  semua port yang benar-benar didengarkan sshd; swap hanya dibuat kalau belum ada.
- **`install.sh`** menolak berjalan kalau selain caddy ada di :80/:443.
- **PHP CLI = pembungkus `<runtimes>/php/<full>/php`** (`frankenphp php-cli "$@"`, 755): dipakai perintah `"php"`
  dan diisi ke `PHP_BINARY` (app, worker, release, exec) lewat symlink versi, karena `PHP_BINARY` bawaan FrankenPHP
  (binary frankenphp) menolak `<file>.php`, sehingga `schedule:work`/`queue:listen` Laravel gagal diam-diam.
- **Program app `binary` harus executable untuk "lainnya"** (`o+x`; skrip `#!` juga `o+r`): release milik root,
  jadi 0700 dulu lolos cek lalu gagal 203/EXEC; deploy kini menolaknya dengan pesan `chmod 755`.
