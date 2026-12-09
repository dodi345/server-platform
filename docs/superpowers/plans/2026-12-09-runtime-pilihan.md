# Setup sesuai kebutuhan: pilihan bahasa, worker, swap, tampilan setup (v1.9): rencana implementasi

> **Untuk agen pelaksana:** WAJIB memakai superpowers:subagent-driven-development (disarankan) atau
> superpowers:executing-plans untuk menjalankan rencana ini task demi task. Langkah memakai checkbox (`- [ ]`).

**Tujuan:** setup server memasang hanya bahasa yang dipilih (Node, PHP, Python, Go) dengan tampilan terminal
yang bersih. Satu server bisa menjalankan app berbagai bahasa dan versi. Ada tipe app `php` (FrankenPHP) dan
`binary`, proses pendamping (`workers`), dan perintah `release`. Swap dan langkah pengamanan jadi pilihan.

**Arsitektur:**
- Satu katalog versi (`lib/runtimes.txt`) dibaca JS dan bash.
- `lib/runtime.js`: resolusi perintah (`node`/`python`/`php`/file program → path absolut) dan `setup.json`.
  `lib/runtime-install.js`: pasang/perbarui/hapus runtime di `/opt/runtimes`. `lib/workers.js`: unit worker,
  perintah `release`, `systemd-run` sebagai user app.
- `deploy.js` memanggil ketiganya.
- Setup: `setup/lib/choices.sh` (deteksi sistem, opsi, default) dan `setup/lib/ui.sh` (menu, progres, log),
  dipakai `bootstrap.sh` dan `install.sh`. Runtime dipasang lewat `app runtime ensure`, jadi logika pasang hanya ada
  di JS.

**Tech stack:** Node ≥ 24 (ESM, `// @ts-check`, `fetch` bawaan, `node:crypto`), `node:test`, bash, systemd,
FrankenPHP. Tanpa dependency npm.

**Spec:** `docs/superpowers/specs/2026-12-09-runtime-pilihan-design.md`. Baca spec dulu; rencana ini hanya mencatat
keputusan yang tidak bisa ditebak dari spec.

## Batasan global

- **JANGAN commit apa pun sampai Task 10 selesai** (termasuk spec dan rencana ini). Lalu satu commit di `main`
  tanpa branch, **tanpa push**. Pesan commit bahasa Indonesia, gaya `v1.9: …` seperti `git log`, diakhiri baris
  atribusi yang berlaku di sesi.
- **IP server sungguhan tidak boleh ditulis di file repo mana pun.** Test hanya memakai IP RFC 5737 (`203.0.113.10`).
- Tanpa dependency npm baru. Semua file JS `// @ts-check`, gaya dan bahasa pesan mengikuti file sekitarnya.
- Skrip bash lulus `shellcheck` (CI menjalankan `shellcheck setup/*.sh setup/lib/*.sh bin/app-deploy-ssh`; ubah
  baris CI itu). Kalau `shellcheck` tidak ada di mesin, minimal `bash -n` lulus dan catat di ledger.
- **Unduhan runtime dicek sha256 sebelum dipakai atau dijalankan.** Gagal cek = tidak ada file tersisa.
- **App pemilik yang sudah ada** (node `lajur`/`panel`, python `grammar`/`tools`, static `portfolio`) harus tetap
  valid tanpa mengubah `deploy.json`. Satu-satunya perubahan hasil render untuk mereka: ExecStart app node
  memakai `/opt/runtimes/node/<mayor>/bin/node`, bukan `/usr/bin/node`.
- `Environment=NODE_ENV=production` **tetap** di `systemd/app@.service` (spec, keputusan saat merencanakan).
- Password, token, dan isi `.env` tidak pernah dicetak atau masuk log setup.
- Menjalankan test: `npm test` (baseline: **186 lulus**). Satu file: `node --test --disable-warning=ExperimentalWarning test/<file>`.

## Fokus review

Lima kondisi yang tersirat di spec tapi mudah lolos. Masing-masing punya test di task pemiliknya.

1. **Server lama tanpa `setup.json` di-update.** `install.sh` harus memasang `node:24` dan mencatat
   `node:24,python:3.12` tanpa bertanya, dan app lama tetap jalan. Server baru dengan `--runtime none` tidak boleh
   ikut mendapat default lama. (Task 6)
2. **Runtime dihapus padahal release sebelumnya masih memakainya,** sehingga rollback rusak. `runtime remove` harus
   menolak. (Task 6)
3. **Worker menulis ke SQLite saat backup restore.** Restore harus menghentikan worker juga, lalu menyalakannya
   lagi kalau restore gagal. (Task 5)
4. **Bootstrap tanpa terminal untuk user tanpa password, atau `--ssh-password no` tanpa key.** Bootstrap harus
   berhenti sebelum mengubah apa pun. (Task 8, Task 9)
5. **File program `binary` kehilangan bit executable atau berupa symlink ke luar release.** Deploy harus ditolak
   dengan pesan jelas, bukan app crash. (Task 4)

---

### Task 1: Manifest: tipe `php`, `binary`, `workers`, `release`

**Files:**
- Modify: `lib/manifest.js`
- Test: `test/manifest.test.js`

**Interfaces:**
- Produces:
  - `parseManifest` menerima `type` `"node" | "python" | "php" | "binary" | "static"`.
  - `isService(m)` true untuk node, python, php, binary.
  - `export const WORKER_NAME_RE = /^[a-z][a-z0-9-]{0,20}$/`, `export const MAX_WORKERS = 5`.
  - Typedef `Worker = { name: string, start: string[], memory: string }`.
  - Semua manifest service mendapat `workers: Worker[]` (urut nama, default `[]`) dan `release: string[] | null`.
  - `PhpManifest`: `type: "php"`, `php: string` (`/^8\.\d$/`), `root: string | null`, `start: string[] | null`
    (tepat satu terisi), `php_ini: string | null` (folder di paket), `node: string | null` (build saja), plus
    field service.
  - `BinaryManifest`: `type: "binary"`, `start: string[]` (`start[0]` path relatif, awalan `./` dibuang),
    `go: string | null` (`/^1\.\d{1,2}(\.\d+)?$/`, build saja), `node: string | null`, plus field service.
  - `ServiceManifest = NodeManifest | PythonManifest | PhpManifest | BinaryManifest`.

Aturan `start` per tipe ada di satu helper internal `startProblems(type, start, field): string[]`, dipakai untuk
`start`, `workers.<n>.start`, dan `release`:
- node: `start[0] === "node"`;
- python: aturan sekarang (`-m` butuh nama modul);
- php: `start[0] === "php"`, minimal 2 elemen;
- binary: `start[0]` lolos `REL_PATH_RE` (setelah `./` dibuang), bukan `.`.

Semua argumen lolos `ARG_RE`.

Pesan error yang dipakai test berikutnya:
- `php: isi tepat satu dari "root" atau "start"`;
- `workers: maks 5 worker`.

- [ ] **Step 1: Tulis test yang gagal** di `test/manifest.test.js`:
  - `it("app php mode root: versi, root, default health, tanpa worker")`: parse contoh `php` dari spec (`root:
    "public"`). Hasil: `type === "php"`, `root === "public"`, `start === null`, `health === "/"`, `workers` `[]`,
    `release === null`.
  - `it("app php: root dan start sekaligus, atau tanpa keduanya, ditolak")`: `throws /tepat satu dari "root" atau "start"/`.
  - `it("app php mode start: start[0] harus php")`: `["node","server.js"]` → throws `/start/`; `["php","server.php"]` lolos.
  - `it("app php: versi PHP harus 8.x")`: `php: "7.4"` dan `php: "8"` ditolak.
  - `it("app binary: ./ di depan dibuang, path keluar release ditolak")`: `["./api","--port","4900"]` →
    `start[0] === "api"`; `["../api"]`, `["/usr/bin/api"]`, `["."]` ditolak.
  - `it("workers: nama, jumlah, start mengikuti tipe app, memory default dari app")`:
    - 6 worker → `/maks 5 worker/`;
    - nama `"Queue"` ditolak;
    - worker app php dengan start `["node","x.js"]` ditolak;
    - worker tanpa `memory` mendapat `memory` app;
    - urutan hasil = urut nama;
    - key selain `start`/`memory` di worker ditolak.
  - `it("release: aturan start tipe app; tidak dikenal di situs statis")`: app node `release: ["node","migrate.js"]`
    lolos; situs statis dengan `release` → `/release: field tidak dikenal/`.
  - `it("app node dan python lama tanpa field baru tetap valid")`: `nodeManifest`/`pythonManifest` dari helpers
    diparse; hasilnya sama dengan sebelumnya, ditambah `workers: []` dan `release: null` (`deepEqual` dengan objek
    yang ditulis di test).
  - `it("conflicts: port app php dan binary bentrok dengan app lain")`.
- [ ] **Step 2: Jalankan, pastikan gagal.** `node --test --disable-warning=ExperimentalWarning test/manifest.test.js`
  → FAIL (type php/binary ditolak).
- [ ] **Step 3: Implementasikan** di `lib/manifest.js` sesuai Interfaces. `allowed` keys per tipe:
  - php: `SERVICE_KEYS` + `["php", "root", "php_ini"]`;
  - binary: `SERVICE_KEYS` + `["go"]`;
  - semua service: `SERVICE_KEYS` + `["workers", "release"]`.

  Untuk php, `start` dan `port` mengikuti aturan service; `start` opsional kalau ada `root`. Perbarui juga
  typedef dan JSDoc.
- [ ] **Step 4: Jalankan `npm test`** → semua lulus (186 + test baru).

---

### Task 2: Katalog runtime, resolusi perintah, `setup.json`

**Files:**
- Create: `lib/runtimes.txt`, `lib/runtime.js`
- Modify: `lib/system.js` (path baru), `lib/errors.js` (`RuntimeError`)
- Test: `test/runtime.test.js`

**Interfaces:**
- Consumes: tipe manifest dari Task 1.
- Produces:
  - `lib/runtimes.txt`: sumber tunggal versi yang didukung, dibaca JS dan bash. Satu baris per bahasa:
    `<bahasa> <versi…>`. Versi terakhir = default. `go` ditulis `go -` (tanpa runtime). Isi awal:
    `node 22 24`, `php 8.4`, `python 3.12 3.13`, `go -`. Task 6 boleh mengubah daftar php/python setelah riset sumber.
  - `platformPaths()` menambah `runtimes: at("opt", "runtimes")` dan
    `setupConfig: at("etc", "server-platform", "setup.json")`. `nodeBin` tetap `/usr/bin/node` (Node platform).
  - `errors.js`: `export class RuntimeError extends Error` (pola kelas error yang sudah ada).
  - `runtime.js` exports:
    - `readCatalog(): Record<"node"|"php"|"python"|"go", string[]>` (membaca `runtimes.txt` di sebelah file ini).
    - `RuntimeSpec = { lang: "node"|"php"|"python"|"go", version: string | null }` (go: `null`).
    - `parseRuntimeList(text: string): RuntimeSpec[]`:
      - `"none"` atau `""` → `[]`;
      - ganda digabung;
      - error (`RuntimeError`): `bahasa tidak dikenal: ruby`,
        `Node 18 tidak didukung (pilihan: 22, 24)`, `versi wajib untuk node, mis. node:24`, `go ditulis tanpa versi`.
    - `formatRuntime(spec): string` → `"node:24"` / `"go"`.
    - `runtimeLabel(spec): string` → `"Node 24"`, `"PHP 8.4"`, `"Python 3.12"`, `"Go"`.
    - `runtimeHome(paths, lang, version): string` → `${paths.runtimes}/${lang}/${version}` (node, php).
    - `runtimeOf(manifest): RuntimeSpec | null` → node/python/php dari field versinya; binary/static → `null`.
    - `resolveCommand(paths, appDir: string, manifest: ServiceManifest, command: string[]): string[]`:

      | `command[0]` | Kondisi | Hasil |
      |---|---|---|
      | `"node"` | app node | `${runtimeHome(node, m.node)}/bin/node`, sisa argumen |
      | `"node"` | tipe lain | `paths.nodeBin` |
      | `"python"` | app python | `${paths.pythonPrefix}${m.python}` |
      | `"php"` | app php | `[${runtimeHome(php, m.php)}/frankenphp, "php-cli", …sisa]` |
      | path relatif (tanpa `/` di depan; `./` dibuang) | app binary | `${appDir}/${path}` |
      | lainnya | — | tidak diubah |

    - `serviceArgv(paths, appDir, manifest): string[]`:
      - php dengan `root`: `[${runtimeHome(php, m.php)}/frankenphp, "run", "--config",
        "${appDir}/.server-platform/frankenphp.caddy", "--adapter", "caddyfile"]`;
      - selain itu: `resolveCommand(paths, appDir, m, m.start)`.
    - `readSetup(paths): { runtimes: RuntimeSpec[], exists: boolean }`. File tidak ada →
      `{ runtimes: [], exists: false }`. Default lama diputuskan Task 6 (`ensureRuntimes`), bukan di sini.
    - `writeSetup(paths, runtimes: RuntimeSpec[]): void`:
      - isi `{ "runtimes": ["node:24", …] }`, urut, tulis atomik (tmp + rename);
      - mode `0600`, folder induk dibuat `0700`.

- [ ] **Step 1: Tulis test yang gagal** di `test/runtime.test.js`:
  - `it("parseRuntimeList: daftar, none, ganda, dan pesan error")`: kasus di Interfaces, dengan pesan persisnya.
  - `it("readCatalog sama dengan isi lib/runtimes.txt")`: `node` = `["22","24"]`, `go` = `[]`.
  - `it("resolveCommand: runtime per tipe app")`: enam baris tabel di atas, dengan `createTestEnv().paths`. Contoh:
    binary `["./api","--port","4900"]` + appDir `/srv/apps/api/current` → `["/srv/apps/api/current/api","--port","4900"]`.
  - `it("serviceArgv: php mode root menjalankan frankenphp run dengan config di release")`.
  - `it("setup.json: tidak ada = exists false; tulis lalu baca sama; mode 600")`.
- [ ] **Step 2: Jalankan, pastikan gagal** (modul belum ada).
- [ ] **Step 3: Implementasikan** `lib/runtimes.txt`, `lib/runtime.js`, path di `system.js`, dan `RuntimeError`.
- [ ] **Step 4: `npm test`** → lulus.

---

### Task 3: Render systemd, config FrankenPHP, template worker

**Files:**
- Modify: `lib/render.js`, `systemd/app@.service` (komentar saja: "semua app service")
- Create: `systemd/app-worker@.service`
- Test: `test/render.test.js`

**Interfaces:**
- Consumes: `serviceArgv`, `resolveCommand` (Task 2); `Worker`, `PhpManifest` (Task 1).
- Produces:
  - `renderSystemdDropIn(manifest, argv: string[], app: { shared: string, current: string }): string`.
    Signature lama `(manifest, bin)` diganti; `runtimeBin` dihapus dari `render.js` (pemakainya diubah di
    Task 4). Isi: header, `[Service]`, `ExecStart=<argv dipisah spasi>`, baris env per tipe, `MemoryMax=`.
    - python: baris env sekarang, persis.
    - php mode root: `Environment=XDG_CONFIG_HOME=<shared>/.frankenphp XDG_DATA_HOME=<shared>/.frankenphp`.
    - php dengan `php_ini`: tambah `Environment=PHP_INI_SCAN_DIR=:<current>/<php_ini>` (awalan `:` menjaga folder
      ini bawaan).
    - node, binary: tanpa baris env.
  - `renderWorkerDropIn(manifest, worker: Worker, argv: string[], app: AppPaths): string`: header lalu
    `[Service]` berisi `User=`/`Group=` `app.user`, `WorkingDirectory=app.current`, `EnvironmentFile=app.env`,
    `ReadWritePaths=app.shared`, `ExecStart=`, baris env yang sama dengan app, dan `MemoryMax=worker.memory`.
  - `renderFrankenphpConfig(manifest: PhpManifest, appDir: string): string`:
    ```
    # (header)
    {
    	admin off
    	auto_https off
    	persist_config off
    	frankenphp
    }

    http://127.0.0.1:<port> {
    	root * <appDir>/<root>
    	php_server
    }
    ```
    Direktif ini diverifikasi terhadap versi FrankenPHP terpilih di Task 6. Kalau berbeda, ubah di sini dan catat
    ruling.
  - `systemd/app-worker@.service`: salinan pengamanan `app@.service`, dengan perbedaan:
    - `Description=Worker %i (server-platform)`;
    - `Restart=always`, `RestartSec=5`; batas start sama;
    - `User=nobody` dan `Group=nogroup` sebagai cadangan aman (drop-in menimpanya);
    - tanpa `ExecStart`, `WorkingDirectory`, `EnvironmentFile`, `ReadWritePaths` (semua dari drop-in);
    - tetap `Environment=NODE_ENV=production`.

- [ ] **Step 1: Tulis test yang gagal** di `test/render.test.js`:
  - `it("drop-in app node memakai runtime di /opt/runtimes")`: `ExecStart=/opt/runtimes/node/24/bin/node dist/server.js` dengan `platformPaths("/")`.
  - `it("drop-in app python tidak berubah")`: env persis seperti sebelumnya, ExecStart `/usr/bin/python3.12 -m gunicorn …`.
  - `it("drop-in app php mode root: frankenphp run + XDG di shared")`.
  - `it("drop-in app php dengan php_ini: PHP_INI_SCAN_DIR")`.
  - `it("drop-in app binary: path absolut di current")`.
  - `it("drop-in worker: user, folder kerja, env, shared, memory worker")`.
  - `it("config FrankenPHP: tanpa admin, tanpa HTTPS, root di current")`: berisi `admin off`, `auto_https off`,
    `http://127.0.0.1:4800 {`, `root * /srv/apps/toko/current/public`.
  - `it("template app-worker@.service: Restart=always, user cadangan nobody, tanpa ExecStart")`: baca file, cek
    `Restart=always`, `User=nobody`, `ProtectSystem=strict`, `NODE_ENV=production`, dan tidak ada `^ExecStart=`.
  - `it("template app@.service tetap memberi NODE_ENV=production")`.
- [ ] **Step 2: Jalankan, pastikan gagal.**
- [ ] **Step 3: Implementasikan.**
- [ ] **Step 4: Jalankan test render** → lulus. (`npm test` boleh masih merah di deploy/cli sampai Task 4; catat di
  ledger.)

---

### Task 4: Deploy app `php` dan `binary`, cek runtime, `exec`

**Files:**
- Modify: `lib/deploy.js` (`prepareRelease`, `checkRuntime`, `activate`), `lib/cli.js` (`execArgs`), `test/helpers.js`
- Test: `test/deploy.test.js`, `test/cli.test.js`

**Interfaces:**
- Consumes: `runtimeOf`, `runtimeHome`, `runtimeLabel`, `serviceArgv`, `resolveCommand` (Task 2);
  `renderSystemdDropIn`, `renderFrankenphpConfig` (Task 3).
- Produces:
  - `checkRuntime(paths, sys, manifest)`:
    - binary: dilewati;
    - node: `<home>/bin/node --version`, mayor harus cocok;
    - php: `<home>/frankenphp php-cli -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;'`, harus sama;
    - python: seperti sekarang.

    Kalau tidak ada atau tidak cocok:
    `DeployError("server belum punya <Label>. Jalankan: sudo app runtime add <lang> <versi>")`, mis.
    `server belum punya PHP 8.4. Jalankan: sudo app runtime add php 8.4`.
  - `entryProblem(dir: string, manifest, command: string[]): string | null` (internal):
    - node/php: file `command[1]` ada;
    - python: aturan sekarang;
    - binary: `command[0]` adalah file biasa yang executable (`mode & 0o111`), dan `realpathSync.native`-nya di
      dalam release.

    Dipakai untuk `start` (kalau ada), setiap `workers[].start`, dan `release`. Pesan:
    - `file start "api" tidak bisa dijalankan (bukan file executable di paket)`;
    - `file start "api" menunjuk ke luar paket`;
    - untuk worker/release, kata `start` diganti `workers.<nama>` / `release`.
  - `prepareRelease`, tambahan:
    - Semua app service: paket tidak boleh berisi `.server-platform` → `".server-platform" dipakai platform, tidak
      boleh ada di paket`.
    - php mode root: `<root>/index.php` harus ada → `tidak ada <root>/index.php di paket`. Lalu tulis
      `<release>/.server-platform/frankenphp.caddy` = `renderFrankenphpConfig(manifest, app.current)`.
    - php `php_ini`: folder harus ada di paket.
  - `activate`: `renderSystemdDropIn(manifest, serviceArgv(paths, app.current, manifest), app)`.
  - `execArgs`: `bin…` dari `resolveCommand(paths, app.current, manifest, command)`. Env tambahan php:
    `--setenv=PHP_INI_SCAN_DIR=…` kalau ada `php_ini`.
  - `test/helpers.js`:
    - `makeArchive(dir, manifest, files, links = {}, modes = {})`: `modes` = path → mode, di-`chmod` sebelum tar.
    - `phpManifest(name, overrides)`: contoh spec; port 4800.
    - `binaryManifest(name, overrides)`: start `["./api","--port","4900"]`, port 4900, `health: "/health"`.
    - `PHP_FILES = { "public/index.php": "<?php echo 'ok';\n", "artisan": "<?php\n" }`, `BINARY_FILES = { "api": "#!/bin/sh\n" }`.
    - `fakeSystem` options:
      - `nodeVersion: string | null` (null = 127);
      - `phpVersion?: string | null` (jawaban `…/frankenphp php-cli`, default `"8.4"`, null = 127).

- [ ] **Step 1: Ubah test lama** di `deploy.test.js`:
  - `ExecStart=/usr/bin/node` → `` `ExecStart=${env.paths.runtimes}/node/24/bin/node dist/server.js` `` (cek dengan `includes`).
  - Test versi Node tidak cocok sekarang mengharapkan `/server belum punya Node 24\. Jalankan: sudo app runtime add node 24/`.
- [ ] **Step 2: Tulis test baru yang gagal:**
  - `describe("deploy app php")`:
    - `it("mode root: config FrankenPHP di release, ExecStart frankenphp run")`: file
      `.server-platform/frankenphp.caddy` ada di release aktif, dan drop-in berisi `frankenphp run --config`.
    - `it("tanpa public/index.php ditolak")`.
    - `it("PHP belum terpasang → pesan berisi perintah runtime add")`: `phpVersion: null`.
  - `describe("deploy app binary")`:
    - `it("file program executable: ExecStart path absolut di current")`: modes `{ api: 0o755 }`.
    - `it("file program tanpa bit executable ditolak")`.
    - `it("file program symlink ke luar paket ditolak")`: `links { api: "/bin/sh" }`.
    - `it("tidak memeriksa runtime")`: tidak ada panggilan `--version`.
  - `it("paket berisi .server-platform ditolak")` (app node).
  - `cli.test.js`: `it("exec app php: php → frankenphp php-cli versi app")`, dengan `execArgs` di-assert.
- [ ] **Step 3: Jalankan, pastikan gagal karena fitur belum ada.**
- [ ] **Step 4: Implementasikan.**
- [ ] **Step 5: `npm test`** → semua lulus.

---

### Task 5: Worker dan perintah `release`

**Files:**
- Create: `lib/workers.js`
- Modify: `lib/deploy.js` (`deploy`, `activate`, `snapshot`, `restore`, `restartApp`), `lib/cli.js`
  (`execArgs` → pakai `appRunArgs`, `remove`, `status`/`appInfo`, `logs --worker`, help), `lib/backup.js`
  (`restoreBackup`, `undoRestore`), `test/helpers.js`
- Test: `test/deploy.test.js`, `test/cli.test.js`, `test/backup.test.js`

**Interfaces:**
- Consumes: `resolveCommand` (Task 2), `renderWorkerDropIn` (Task 3), `entryProblem` (Task 4).
- Produces (`lib/workers.js`):
  - `workerUnit(name, worker): string` → `app-worker@<name>:<worker>.service`.
  - `workerDropIn(paths, name, worker): string` → `<systemdDir>/app-worker@<name>:<worker>.service.d/10-deploy.conf`.
  - `installedWorkers(paths, name): string[]`: nama worker dari folder drop-in yang ada, urut.
  - `snapshotWorkers(paths, name): Record<string, string>`: isi drop-in per worker.
  - `applyWorkers(ctx, manifest: Manifest | null): Promise<void>`:
    1. Tulis drop-in setiap worker manifest; matikan (`disable --now`) dan hapus folder drop-in worker yang tidak
       ada lagi.
    2. Satu kali `daemon-reload`.
    3. Per worker: `enable --quiet`, `reset-failed`, `restart`.
    4. `waitWorkersStable`.

    `manifest` null atau static = hapus semua.
  - `waitWorkersStable(ctx, name, workers: string[])`: sekali `sys.sleep(ctx.workerStableMs ?? 10_000)`, lalu tiap
    unit harus `is-active` = `active` dan `NRestarts` 0. Kalau tidak:
    `DeployError("worker <w> berhenti setelah start (sudo app logs <name> --worker <w>)")`.
  - `restoreWorkers(ctx, name, saved: Record<string,string>, start: boolean)`: kembalikan drop-in persis seperti
    `saved` (hapus yang lain), `daemon-reload`, restart semuanya kalau `start`.
  - `stopWorkers(sys, paths, name)` / `startWorkers(sys, paths, name)`: untuk backup restore.
  - `appRunArgs(paths, name, manifest, workDir, command, opts: { tty: boolean, timeoutSec?: number }): string[]`:
    argumen `systemd-run` yang sekarang ada di `execArgs`, dengan `WorkingDirectory=workDir`, argv dari
    `resolveCommand(paths, workDir, manifest, command)`, dan `--property RuntimeMaxSec=<timeoutSec>` kalau diisi.
    `execArgs(paths, name, command, tty)` di `cli.js` tetap ada dan memanggil ini dengan `app.current`.
  - `runRelease(ctx, manifest, releaseDir): void`:
    - kalau `manifest.release` null: tidak melakukan apa-apa;
    - kalau ada: log `[release] $ <perintah>`, `sys.run("systemd-run", appRunArgs(…, { tty: false, timeoutSec:
      ctx.releaseTimeoutSec ?? 600 }))`, lalu log output (stdout+stderr, 50 baris terakhir, tiap baris diawali
      `[release] `);
    - status ≠ 0: `DeployError("perintah release gagal (kode <n>); versi lama tetap jalan")`.
  - `DeployOptions` mendapat `releaseTimeoutSec?: number` dan `workerStableMs?: number`.
- Alur di `deploy.js`:
  - `deploy()`: `runRelease` dijalankan setelah `renameSync(tmp, dir)` dan **sebelum** `snapshot`/`activate`. Kalau
    gagal: hapus `dir`, tulis history `failed`, lempar. App lama tidak disentuh (tidak ada `restore`).
  - `activate()`: setelah `applyCaddy`, panggil `await applyWorkers(ctx, manifest)`.
  - `Snapshot` mendapat `workers: Record<string,string>`. `restore()` memanggil
    `restoreWorkers(ctx, name, before.workers, before.release !== null)`, dan mencetak 40 baris log journal setiap
    worker yang gagal.
  - `restartApp()`: setelah `waitHealthy`, restart semua worker manifest dan `waitWorkersStable`.
  - `rollback()`: tidak berubah (lewat `activate`).
- CLI:
  - `remove`: hentikan dan hapus semua worker sebelum unit app.
  - `appInfo`: tambah `workers: { name, status }[]` dari `systemctl is-active`.
  - `logs <app> --worker <w>`: `w` harus ada di manifest aktif atau `installedWorkers`; pakai `journalctl -u <workerUnit>`.
  - Help menyebut `--worker`.
- Backup:
  - `restoreBackup`: setelah `systemctl stop <unit>`, panggil `stopWorkers`.
  - `undoRestore`: setelah unit app dinyalakan lagi, panggil `startWorkers`.
  - Jalur sukses sudah lewat `restartApp`, yang kini ikut me-restart worker.
- `fakeSystem` (helpers):
  - `restarts` dan `activeState` menerima nama unit (`(unit) => …`); pemanggil lama tetap jalan;
  - tambah `runHook?: (cmd, args) => RunResult | undefined` untuk memaksa hasil perintah tertentu
    (mis. `systemd-run` status 1).

- [ ] **Step 1: Tulis test yang gagal**, `describe("workers dan release")` di `deploy.test.js`:
  - `it("worker dipasang: drop-in per worker, enable, restart, user app")`: drop-in berisi `User=app-toko` dan
    `ExecStart=<runtimes>/php/8.4/frankenphp php-cli artisan queue:work --max-time=3600`; `calls` berisi
    `systemctl restart app-worker@toko:queue.service`.
  - `it("worker yang dihapus dari deploy.json dihentikan dan drop-in-nya dibuang")`.
  - `it("worker mati setelah start → app dan worker kembali ke release sebelumnya")`: `restarts: (u) =>
    u.startsWith("app-worker@") ? 1 : 0` pada deploy kedua; `current` = release lama; drop-in worker = isi lama.
  - `it("release dijalankan sebelum versi baru aktif, di folder release baru")`: indeks panggilan `systemd-run`
    lebih kecil dari `systemctl restart app@toko.service`; argumennya memuat `WorkingDirectory=…/releases/<baru>`
    dan `RuntimeMaxSec=600`.
  - `it("release gagal → deploy dibatalkan, app lama tidak disentuh")`: `runHook` systemd-run status 1. Hasil:
    reject `/perintah release gagal \(kode 1\); versi lama tetap jalan/`, `current` tidak berubah, tidak ada
    `systemctl restart app@`, jumlah release tetap, history terakhir `failed`.
  - `it("rollback mengembalikan daftar worker release sebelumnya")`: v1 `{queue}`, v2 `{queue, mail}`, rollback →
    drop-in `mail` hilang.
  - `it("restart app menyalakan ulang worker")`.
  - `it("app tanpa workers dan release tidak memanggil systemd-run maupun app-worker")`: deploy app node biasa.

  Di `cli.test.js`:
  - `it("remove menghentikan dan membersihkan worker")`;
  - `it("logs --worker memakai unit worker; worker tak dikenal ditolak")`;
  - `it("status menampilkan worker")`.

  Di `backup.test.js`:
  - `it("restore menghentikan worker; restore gagal menyalakan worker lagi")`.
- [ ] **Step 2: Jalankan, pastikan gagal.**
- [ ] **Step 3: Implementasikan** `lib/workers.js` dan perubahannya.
- [ ] **Step 4: `npm test`** → semua lulus.

---

### Task 6: Pasang, perbarui, hapus runtime (`app runtime …`)

**Files:**
- Create: `lib/runtime-install.js`, `lib/runtime-sources.js`
- Modify: `lib/cli.js` (`case "runtime"`, help, `CliContext.fetch`), `lib/runtimes.txt` (kalau riset mengubah daftar)
- Test: `test/runtime-install.test.js`, `test/cli.test.js`

**Interfaces:**
- Consumes: `readCatalog`, `parseRuntimeList`, `runtimeHome`, `runtimeOf`, `runtimeLabel`, `readSetup`, `writeSetup`
  (Task 2); `restartApp` (Task 4/5); `listAppNames`, `readState`, `readManifestIn`, `appPaths` (registry).
- Produces (`lib/runtime-install.js`), dengan `RuntimeContext = DeployOptions & { fetch?: typeof fetch }`:
  - `runtimeUsers(paths, spec): { app: string, where: "aktif" | "sebelumnya" }[]`: dari manifest release
    `state.current` dan `state.previous` tiap app.
  - `addRuntime(ctx, spec): Promise<{ full: string, already: boolean }>`:
    - **node:**
      1. Unduh `${NODE_DIST}/latest-v<mayor>.x/SHASUMS256.txt`.
      2. Ambil baris `^([0-9a-f]{64})  node-v(<mayor>\.\d+\.\d+)-linux-x64\.tar\.gz$`.
      3. Kalau `<home>/../<full>` sudah ada → `already`.
      4. Unduh tarball ke `<runtimes>/.download/`, cek sha256 (`node:crypto`), ekstrak ke `<runtimes>/node/<full>.tmp`
         dengan `tar -xzf … --strip-components=1`, lalu rename.
      5. Symlink `<runtimes>/node/<mayor>` → `<full>` secara atomik (symlink sementara + rename).
      6. Cek `bin/node --version` = `v<full>`.
    - **php:** dari `PHP_BUILDS[version]` (`{ url, sha256, full }`); file disimpan
      `<runtimes>/php/<full>/frankenphp` mode 755, symlink `php/<versi>` → `<full>`; cek `php-cli` = versi.
    - **python:** 3.12 cukup `/usr/bin/python3.12 --version`, kalau tidak ada `apt-get install -y python3.12`. Versi
      lain lewat sumber hasil riset Step 1.
    - **go:** tidak memasang apa pun.
    - Berhasil → `writeSetup` dengan spec ini ditambahkan.
    - Gagal di tengah → folder `.tmp` dan unduhan dihapus, `setup.json` tidak berubah, `RuntimeError` dengan pesan
      jelas (mis. `checksum Node 24.11.1 tidak cocok; tidak dipasang`).
  - `updateRuntime(ctx, spec): Promise<{ from: string, to: string, restarted: string[] }>`, node/php saja (python →
    `RuntimeError("Python diperbarui lewat apt (sudo apt upgrade)")`):
    1. Pasang versi lengkap terbaru.
    2. Pindahkan symlink.
    3. `restartApp` setiap app di `runtimeUsers` (yang `aktif`) satu per satu.
    4. Kalau ada yang gagal: symlink dikembalikan, app yang sudah di-restart di-restart lagi (sebisanya), lalu
       `RuntimeError("… gagal di app <x>; dikembalikan ke <from>")`.

    Folder versi lama disimpan (1 versi sebelumnya); yang lebih tua dihapus.
  - `removeRuntime(ctx, spec): void`:
    - dipakai → `RuntimeError("PHP 8.4 masih dipakai: toko (aktif), lama (sebelumnya)")`;
    - `python:3.12` → `RuntimeError("Python 3.12 bawaan Ubuntu tidak bisa dihapus")`;
    - selain itu: hapus folder dan symlink, perbarui `setup.json`.
  - `listRuntimes(ctx): { spec, full: string | null, apps: string[] }[]`, dari `setup.json` + isi `/opt/runtimes`.
  - `ensureRuntimes(ctx, given: RuntimeSpec[] | null): Promise<string[]>`:
    - `setup.json` ada → gabungan isi file + `given`;
    - tidak ada + `given !== null` → tepat `given` (boleh kosong, untuk `--runtime none`);
    - tidak ada + `given === null` → `node:24,python:3.12` (server lama atau `install.sh` polos).

    Semua yang belum terpasang lalu di-`addRuntime`. Tidak pernah mencopot. Kembalian = label yang baru dipasang.
- CLI `sudo app runtime …`:
  - `list`: tabel `bahasa  versi  terpasang  dipakai`;
  - `add <lang> <versi>` / `update` / `remove`;
  - `ensure [--runtime <daftar>]`: dipakai `install.sh`.

  Output memakai simbol ✓/✗ (`✓ Node 24.11.1 terpasang`, `✓ PHP 8.4 sudah ada`). `remove` tidak meminta konfirmasi
  (aman karena ditolak kalau dipakai).

- [ ] **Step 1: Riset sumber (tanpa kode produksi). Hasilnya dicatat sebagai `Ruling:` di ledger dan sebagai
  komentar di `lib/runtime-sources.js`:**
  - **FrankenPHP:**
    - Pertanyaan: apakah rilis resmi menyediakan binary statis linux x86_64 per versi PHP?
    - Kalau ya: isi `PHP_BUILDS` untuk versi yang tersedia (≥ 8.3).
    - Kalau tidak: hanya versi PHP dari binary rilis terbaru yang didukung (satu versi per server), `runtimes.txt`
      `php` = versi itu, dan README menyebutnya.
    - Untuk setiap build, catat versi FrankenPHP, URL aset, dan sha256. Sha256 diambil dari digest aset rilis
      GitHub, lalu dicocokkan dengan unduhan sendiri (`sha256sum`).
    - Verifikasi direktif config Task 3 (`admin off`, `auto_https off`, `persist_config off`, `frankenphp`,
      `php_server`) dan subperintah `php-cli` dengan menjalankan binary itu di folder scratch:
      `frankenphp run --config <file> --adapter caddyfile`, lalu `curl 127.0.0.1:<port>` ke `index.php` contoh.
      Port admin 2019 tidak boleh terbuka.
  - **Python selain 3.12:** cek PPA backport resmi Canonical untuk noble. Kalau tidak ada versi yang dibutuhkan,
    pakai deadsnakes. Kalau keduanya tidak layak, `python` di `runtimes.txt` jadi `3.12` saja.
  - **Node:** pastikan `https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt` memuat baris `linux-x64.tar.gz`.
- [ ] **Step 2: Tulis test yang gagal** di `test/runtime-install.test.js`. Pakai `fetch` palsu (peta URL →
  `Response`) dan tarball Node palsu buatan `tar` sungguhan berisi `bin/node`:
  - `it("add node: unduh, cek sha256, symlink mayor, catat di setup.json")`.
  - `it("add node: checksum salah ditolak, tidak ada folder atau unduhan tersisa")`.
  - `it("add yang sudah terpasang tidak mengunduh lagi")`: `fetch` hanya dipanggil untuk SHASUMS.
  - `it("add php: binary dari PHP_BUILDS, mode 755, symlink versi")`: tambahkan entri test lewat parameter atau
    `PHP_BUILDS` yang bisa diganti di context. Builder memilih caranya, tanpa mengubah tabel produksi di test.
  - `it("update node: patch baru, app pemakai di-restart")`.
  - `it("update node: health gagal → symlink kembali ke versi lama")`.
  - `it("remove ditolak kalau dipakai release aktif atau release sebelumnya")`.
  - `it("remove python 3.12 ditolak")`.
  - `it("ensure tanpa setup.json dan tanpa daftar: node:24 dan python:3.12 (server lama)")`.
  - `it("ensure tanpa setup.json dengan daftar kosong: tidak memasang apa pun (--runtime none)")`.
  - `it("ensure tidak mencopot runtime yang tidak disebut")`.
  - `it("list: versi lengkap dan app pemakai")`.

  Di `cli.test.js`: `it("runtime add dengan bahasa tak dikenal → pesan error dan kode 1")`.
- [ ] **Step 3: Jalankan, pastikan gagal.**
- [ ] **Step 4: Implementasikan.**
- [ ] **Step 5: `npm test`** → semua lulus.

---

### Task 7: Workflow GitHub: `setup-php`, `setup-go`

**Files:**
- Modify: `.github/workflows/deploy.yml`, `.github/workflows/ci.yml` (shellcheck `setup/lib/*.sh`)
- Create: `templates/deploy.php.json` (contoh `php` dari spec), `templates/deploy.binary.json` (contoh `binary` dari
  spec, plus `"go": "1.23"`)
- Test: `test/workflow.test.js`

**Interfaces:**
- Produces: langkah "Baca deploy.json" juga memvalidasi `php` (`/^8\.\d$/`) dan `go` (`/^1\.\d{1,2}(\.\d+)?$/`).
  - Output diperluas: `node=…\npython=…\nphp=…\ngo=…\n`.
  - Langkah baru, dikunci ke SHA 40 karakter dengan komentar tag:
    - `shivammathur/setup-php@<sha> # <tag>`, `if: steps.manifest.outputs.php != ''`, dengan `php-version`,
      `tools: composer`, `coverage: none`;
    - `actions/setup-go@<sha> # <tag>`, `if: steps.manifest.outputs.go != ''`, dengan `go-version`.
  - SHA dicari dengan `gh api repos/<owner>/<repo>/git/ref/tags/<tag>` (tag rilis terbaru) dan dicatat di ledger.
  - Langkah lain tidak berubah.

- [ ] **Step 1: Tulis test yang gagal** di `test/workflow.test.js`. Ambil skrip node inline langkah "Baca
  deploy.json" dari YAML (teks di antara `node --input-type=module -e '` dan `'` penutup), lalu jalankan dengan
  `node --input-type=module -e` di folder sementara berisi `deploy.json` contoh dan `GITHUB_OUTPUT`:
  - `it("app node lama: output persis node=24, sisanya kosong")`: dengan `templates/deploy.node.json` →
    `"node=24\npython=\nphp=\ngo=\n"`.
  - `it("app python: python=3.12")`: `templates/deploy.python.json`.
  - `it("app php: php=8.4")`: `templates/deploy.php.json`.
  - `it("app binary: go=1.23")`: `templates/deploy.binary.json`.
  - `it("versi php tidak valid → gagal")`: `php: "7"` → exit ≠ 0.
  - `it("action baru dikunci ke commit")`: baris `uses: shivammathur/setup-php@` dan `uses: actions/setup-go@` cocok
    dengan `/@[0-9a-f]{40} # v/`.
  - `it("template contoh lolos parseManifest")`: kelima `templates/deploy.*.json`.
- [ ] **Step 2: Jalankan, pastikan gagal.**
- [ ] **Step 3: Implementasikan.**
- [ ] **Step 4: `npm test`** → lulus.

---

### Task 8: Pustaka setup bash: pilihan, deteksi sistem, tampilan

**Files:**
- Create: `setup/lib/choices.sh`, `setup/lib/ui.sh`
- Test: `test/setup.test.js` (menjalankan `bash -c 'source …; …'` dengan `spawnSync`, `NO_COLOR=1`, tanpa TTY)

**Interfaces (`setup/lib/choices.sh`):**
- `SP_VERSION="1.9"`.
- Variabel override untuk test (default di kurung):
  - `SP_OS_RELEASE` (`/etc/os-release`), `SP_MEMINFO` (`/proc/meminfo`);
  - `SP_ARCH` (`uname -m`), `SP_NPROC` (`nproc`);
  - `SP_BOOTSTRAP_CONF` (`/etc/server-platform/bootstrap.conf`), `SP_SETUP_JSON` (`/etc/server-platform/setup.json`);
  - `SP_CATALOG` (`<repo>/lib/runtimes.txt`);
  - `SP_KEY_SOURCES` (`/root/.ssh/authorized_keys /home/ubuntu/.ssh/authorized_keys`);
  - `SP_PASSWD_STATUS` (kosong = dari `passwd -S <user>`; `none` = user belum ada).
- `sp_detect_system`: mengisi `SYS_OS_ID`, `SYS_OS_VERSION`, `SYS_OS_PRETTY`, `SYS_ARCH`, `SYS_CPUS`, `SYS_RAM_MB`
  (MemTotal kB / 1024, dibulatkan ke bawah).
- `sp_check_supported`: Ubuntu 24.04 x86_64 → 0. Selain itu → pesan ke stderr
  `server-platform hanya untuk Ubuntu 24.04 x86_64; server ini <pretty> <arch>`, return 1.
- `sp_ram_label MB`:
  - di bawah 768 → `"<MB> MB"`;
  - selain itu dibulatkan ke 0,5 GB terdekat, tanpa `.0` (960 → `1 GB`, 1990 → `2 GB`, 1500 → `1.5 GB`).
- `sp_swap_suggestion MB`: `G = max(1, round(MB/1024))`. Kalau `G ≤ 1` → `1G`, selain itu `round(sqrt(G))G`
  (SwapFaq Ubuntu tanpa hibernasi).
- `sp_runtime_versions LANG`: versi dari katalog dipisah spasi. `sp_runtime_default LANG`: versi terakhir.
- `sp_parse_args "$@"`:
  - Mengisi `OPT_USER`, `OPT_RUNTIME`, `OPT_SWAP`, `OPT_SSH_PASSWORD`, `OPT_FIREWALL`, `OPT_FAIL2BAN`,
    `OPT_AUTO_UPDATES`, `OPT_TIMEZONE`, `OPT_YES` (kosong = tidak diberikan).
  - Validasi format:
    - swap `^([1-9][0-9]{0,4}M|[1-9][0-9]?G|none)$`;
    - yes/no;
    - timezone `keep` atau `^[A-Za-z_]+(/[A-Za-z0-9_+-]+)*$`;
    - runtime `none` atau daftar `bahasa[:versi]` yang bahasa dan versinya ada di katalog;
    - user `^[a-z][a-z0-9_-]{1,31}$`, bukan `deploy`/`app-*`.
  - Opsi salah: pesan `opsi tidak valid: --swap 2T (mis. 2G, 512M, atau none)`, exit 2.
  - Opsi tidak dikenal: exit 2.
- `sp_load_defaults`: mengisi `CH_RUNTIME`, `CH_SWAP`, `CH_SSH_PASSWORD`, `CH_FIREWALL`, `CH_FAIL2BAN`,
  `CH_AUTO_UPDATES`, `CH_TIMEZONE`. Urutan prioritas: `OPT_*` > `SP_BOOTSTRAP_CONF` (kalau ada) > default bawaan:
  - runtime `node:24,python:3.12`;
  - swap `sp_swap_suggestion SYS_RAM_MB`;
  - ssh-password `yes`, firewall/fail2ban/auto-updates `yes`;
  - timezone `Asia/Jakarta`.
- `sp_save_choices FILE`: tulis `CH_*` sebagai `KUNCI=nilai` (nilai sudah tervalidasi), mode 600. `sp_load_defaults`
  membaca file itu dengan memvalidasi tiap baris lagi (**tidak** `source`).
- `sp_port_conflicts`: membaca output `ss -H -ltnp` dari stdin dan mencetak nama proses (unik) yang mendengarkan port
  `:80`/`:443` selain `caddy`.
- `sp_preflight USER IS_TTY PASSWD_STATUS KEY_COUNT SSH_PASSWORD`: fungsi murni, mencetak pesan dan return 1 kalau
  bootstrap harus berhenti.
  - `IS_TTY=0` dan (user belum ada atau `PASSWD_STATUS` ≠ `P`) → `user <u> belum punya password: buat user dan
    passwordnya dulu, atau jalankan dari terminal`.
  - `SSH_PASSWORD=no` dan `KEY_COUNT=0` → `--ssh-password no butuh key SSH: tidak ada key di /root/.ssh/authorized_keys
    atau milik <u>; tambahkan key dulu supaya tidak terkunci`.
- `sp_count_keys USER`: jumlah key unik di `authorized_keys` user (kalau ada) ditambah `SP_KEY_SOURCES`.
- `sp_runtime_summary LIST`: teks ringkasan (`PHP 8.4`, `Node 24 · Python 3.12`, `tidak ada`).

**Interfaces (`setup/lib/ui.sh`):**
- `ui_init`:
  - `UI_FANCY=1` kalau stdin dan stdout TTY, `NO_COLOR` kosong, dan `TERM` ≠ `dumb`; selain itu 0;
  - `UI_LOG` (default `/var/log/server-platform/setup.log`, override `SP_LOG`), dibuat dengan folder 700 dan
    file 600.
- `ui_header TITLE SUBTITLE`, `ui_rule TITLE`, `ui_kv LABEL VALUE` (label rata kiri lebar 12).
- `ui_multiselect VAR TITLE ITEM…` dan `ui_select VAR TITLE DEFAULT_KEY ITEM…`:
  - `ITEM` = `key|label|hint|on` (`on`/`off` untuk multiselect);
  - hasil ke `VAR` (multiselect: key dipisah koma);
  - mode tidak fancy: tidak dipanggil (bootstrap memakai default).
- `ui__apply_key KIND COUNT KEY`: fungsi murni atas `UI_CURSOR` dan array `UI_ON`.
  - `KIND` = `multi`/`single`; `KEY` = `up`/`down`/`space`/`enter`.
  - Kursor berputar di ujung. `space` membalik (multi) atau memilih (single). `enter` mengisi `UI_DONE=1`.
- `ui_input VAR TITLE DEFAULT REGEX HINT`: ulangi sampai cocok.
- `ui_confirm PROMPT` → 0 untuk ya (default ya).
- `ui_step LABEL -- CMD…`:
  - Output CMD ditambahkan ke `UI_LOG`, tidak ke layar.
  - Fancy: animasi `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`, lalu `✓ LABEL` + lama waktu di kolom 40.
  - Plain: `==> LABEL` lalu `   ok (12s)`.
  - Gagal: `✗ LABEL` (plain: `   GAGAL (kode N)`), 20 baris terakhir log diindentasi, `Log lengkap: <UI_LOG>`,
    lalu return kode CMD.
- `ui_duration SECONDS` → `42s` / `3m 12s`.
- `ui_done START_EPOCH NEXT_LINE…` → `✓ Selesai dalam <durasi>` lalu blok "Langkah berikutnya".

- [ ] **Step 1: Tulis test yang gagal** di `test/setup.test.js`, dengan fixture di folder sementara:
  - `it("deteksi sistem: Ubuntu 24.04, 1 CPU, MemTotal 983040 kB → 960 MB, label 1 GB, saran swap 1G")`.
  - `it("saran swap mengikuti SwapFaq")`: 960→1G, 2000→1G, 3000→2G, 3900→2G, 7900→3G, 16000→4G. Label 460 →
    `460 MB`, 1500 → `1.5 GB`.
  - `it("bukan Ubuntu 24.04 x86_64 ditolak dengan pesan")`: Debian 12, Ubuntu 22.04, `SP_ARCH=aarch64`.
  - `it("opsi salah ditolak dengan exit 2")`: `--swap 2T`, `--ssh-password maybe`, `--runtime ruby:3`,
    `--runtime php:7.4`, `--user deploy`, `--bogus`.
  - `it("default: bawaan, lalu bootstrap.conf, lalu opsi")`.
  - `it("simpan pilihan: mode 600, dibaca lagi sama; baris aneh di file diabaikan")`: baris `CH_SWAP=$(rm -rf /)`
    tidak dieksekusi dan tidak dipakai.
  - `it("konflik port: nginx di :80 terdeteksi, caddy tidak")`: fixture `ss` dua baris.
  - `it("preflight: tanpa terminal dan tanpa password → berhenti; ssh-password no tanpa key → berhenti")`.
  - `it("ui_step plain: sukses ok, output masuk log; gagal tampilkan 20 baris terakhir dan kode")`: `SP_LOG` ke file
    sementara; stdout tidak berisi output CMD saat sukses.
  - `it("ui__apply_key: pindah, pilih, berputar di ujung")`.
  - `it("katalog dibaca bash sama dengan JS")`: `sp_runtime_versions node` = `22 24`.
- [ ] **Step 2: Jalankan, pastikan gagal.**
- [ ] **Step 3: Implementasikan** kedua file (`# shellcheck shell=bash` di atas). Loop baca tombol untuk menu:
  `read -rsn1` plus urutan escape panah. Kursor disembunyikan selama menu (`tput civis`/`cnorm`) dan dipulihkan lewat
  `trap` di `EXIT`/`INT`.
- [ ] **Step 4: Jalankan test setup** → lulus; `bash -n setup/lib/*.sh` (dan `shellcheck` kalau ada).

---

### Task 9: `bootstrap.sh` dan `install.sh` memakai pilihan dan tampilan baru

**Files:**
- Modify: `setup/bootstrap.sh`, `setup/install.sh`
- Test: `test/setup.test.js` (tambahan)

**Interfaces:**
- Consumes: semua fungsi Task 8; `app runtime ensure --runtime <daftar>` (Task 6); `systemd/app-worker@.service` (Task 3).
- Produces:
  - `bootstrap.sh`, urutan baru:
    1. `ui_init`. Judul `ui_header`: "Setup server baru", atau "Update platform" kalau `SP_SETUP_JSON` ada. Subjudul
       `<pretty OS> · <n> CPU · <sp_ram_label> RAM`.
    2. `sp_parse_args`.
    3. `sp_detect_system` + `sp_check_supported`. Gagal = keluar sebelum apa pun.
    4. Cek root.
    5. `sp_load_defaults`.
    6. Kalau `UI_FANCY` dan bukan `--yes`: menu untuk pilihan yang tidak diberikan di baris perintah:
       - bahasa: multiselect, lalu `ui_select` versi kalau katalog punya lebih dari satu;
       - swap: select `none`, saran, `2G`, `Ukuran lain…` → `ui_input`;
       - pengamanan: multiselect 4 item;
       - zona waktu: `ui_input`.
    7. Ringkasan (`ui_rule "Ringkasan"` + `ui_kv`: Bahasa, Swap, SSH, Keamanan, Zona waktu, lalu
       `Platform    Caddy · Node 24 (untuk perintah app)`) dan `ui_confirm "Lanjut?"`. Tanpa terminal: ringkasan dicetak,
       tanpa tanya.
    8. Salin key SSH (`/root/.ssh/authorized_keys`, `/home/ubuntu/.ssh/authorized_keys` → user, tanpa duplikat,
       600). Dilakukan sebelum preflight supaya `KEY_COUNT` dihitung setelah salin; ini satu-satunya perubahan
       sebelum preflight, dan hanya untuk user yang sudah ada.
    9. `sp_preflight`.
    10. Langkah `ui_step`:
        - Update sistem;
        - Zona waktu (kecuali `keep`);
        - User (`adduser --disabled-password --gecos ""` kalau belum ada, `usermod -aG sudo`, salin key).
          `passwd` dijalankan **di luar** `ui_step`, langsung di terminal, hanya kalau perlu;
        - SSH (`PasswordAuthentication` dari pilihan; `sshd -t`; restart);
        - fail2ban / Firewall ufw / update otomatis, hanya kalau dipilih. Yang tidak dipilih tidak disentuh;
        - Swap: hanya kalau bukan `none` dan belum ada swap. `vm.swappiness=10` hanya kalau swap dibuat di sini;
        - Batas log journald.
    11. `sp_save_choices`.
    12. `bash install.sh --runtime "$CH_RUNTIME"`.
    13. `ui_done` dengan langkah berikutnya: tes login SSH di terminal lain, reboot kalau perlu,
        `sudo app register <nama-app>`.
  - `SP_DRY_RUN=1` (seam test, tidak didokumentasikan sebagai fitur): jalankan langkah 1–7 dan 9 tanpa cek root dan
    tanpa perubahan, lalu cetak daftar judul langkah yang akan dijalankan dan perintah `install.sh` terakhir.
  - `install.sh`:
    - menerima `--runtime <daftar>`;
    - `ui_init`, judul `ui_header` "Update platform" kalau `SP_SETUP_JSON` ada, selain itu "Pasang platform";
    - **cek port 80/443 di awal**: kalau `ss -H -ltnp | sp_port_conflicts` mencetak sesuatu → pesan `port 80/443
      dipakai <nama>; server-platform butuh server khusus (lihat README)`, exit 1;
    - langkah lama dibungkus `ui_step`. Langkah "Python 3 (paket Ubuntu)" **dihapus** (Python dipasang lewat runtime);
    - pasang `systemd/app-worker@.service`;
    - langkah terakhir: `app runtime ensure` (+ `--runtime "$RUNTIME"` kalau diberikan), outputnya ditampilkan
      apa adanya.
    - `SP_DRY_RUN=1`: cetak rencana langkah saja.

- [ ] **Step 1: Tulis test yang gagal** di `test/setup.test.js`:
  - `it("bootstrap dry-run: --runtime php:8.4 --swap none --ssh-password no --yes")`. Fixture Ubuntu 24.04, 1 GB,
    `SP_KEY_SOURCES` ke file berisi satu key, dan `SP_PASSWD_STATUS=P`. Ringkasan berisi `Bahasa      PHP 8.4`, `Swap        tanpa swap`, `SSH         key saja`.
    Daftar langkah tidak memuat `Swap` tapi memuat `Firewall ufw`. Baris terakhir `install.sh --runtime php:8.4`.
  - `it("bootstrap dry-run: bukan Ubuntu → berhenti di awal, exit 1")`.
  - `it("bootstrap dry-run tanpa terminal: default dipakai, tidak bertanya")`: stdin `/dev/null`, selesai < 5 detik.
  - `it("install dry-run: nginx di port 80 → berhenti")`: `ss` palsu lewat `PATH` di folder sementara.
  - `it("install dry-run di server lama (tanpa setup.json, tanpa --runtime): ensure tanpa --runtime")`.
- [ ] **Step 2: Jalankan, pastikan gagal.**
- [ ] **Step 3: Implementasikan.**
- [ ] **Step 4: `npm test`**, `bash -n setup/*.sh setup/lib/*.sh` (dan `shellcheck` kalau ada) → lulus.

---

### Task 10: Dokumentasi, versi, pemeriksaan akhir

**Files:**
- Modify: `README.md`, `templates/caller-workflow.yml` (komentar, kalau perlu), spec (`Status:` → selesai dibangun)

- [ ] **Step 1: README:**
  - **Server baru:** perintah bootstrap tetap sama, contoh layar dari spec, tabel opsi (`--runtime`, `--swap`,
    `--ssh-password`, `--firewall`, `--fail2ban`, `--auto-updates`, `--timezone`, `--yes`).
  - **Server produksi tanpa bootstrap:** `install.sh --runtime …`; butuh server khusus (port 80/443).
  - **Runtime:** `sudo app runtime list|add|update|remove`; satu server banyak versi; daftar versi yang didukung
    (dari `runtimes.txt`, termasuk batas PHP hasil riset Task 6).
  - **Tipe `php`:**
    - mode `root`/`start`; `shared: ["storage"]`;
    - `bootstrap/cache` ikut rilis; `route:cache`/`view:cache` di `build`, bukan `config:cache`;
    - daftar ekstensi PHP;
    - `php_ini` (folder).
  - **Tipe `binary`:** Go/Rust/Zig, Deno `compile`, Bun `--compile`; harus executable; arsitektur x86_64.
  - **`workers` dan `release`:** contoh Laravel (`queue:work`, `schedule:work`, `migrate --force`) dan catatan bahwa
    migrasi tidak ikut dibatalkan oleh rollback. Juga `sudo app logs <app> --worker <w>`.
  - **Framework buatan sendiri:** satu paragraf dari spec ("Framework tidak penting bagi platform").
  - **Bagian update platform:** `install.sh` tidak bertanya; app node pindah ke `/opt/runtimes` saat deploy berikutnya.
- [ ] **Step 2: Ubah `Status:` spec** jadi `selesai dibangun 2026-12-xx (v1.9)`.
- [ ] **Step 3: Pemeriksaan akhir:**
  - `npm test` → semua lulus (catat jumlah);
  - `bash -n setup/*.sh setup/lib/*.sh`;
  - `grep -rnE '\b([0-9]{1,3}\.){3}[0-9]{1,3}\b' lib setup test templates README.md docs` → hanya IP RFC 5737,
    `127.0.0.1`, dan `0.0.0.0`.
- [ ] **Step 4: Review akhir seluruh perubahan** (sesuai skill pelaksana). Perbaiki temuan penting dengan test lebih
  dulu.
- [ ] **Step 5: Satu commit di `main`** (tanpa push):

```bash
git add -A lib setup systemd test templates .github README.md docs/superpowers/specs/2026-12-09-runtime-pilihan-design.md docs/superpowers/plans/2026-12-09-runtime-pilihan.md
git commit   # pesan "v1.9: setup sesuai kebutuhan (bahasa, worker, swap, tampilan)" + ringkasan per bagian
```

## Uji manual sesudahnya (oleh pemilik, bukan pelaksana)

1. **Server sekarang:** `cd /opt/server-platform && sudo git pull && sudo bash setup/install.sh`.
   - Tidak ada pertanyaan.
   - `sudo app runtime list` menampilkan Node 24 dan Python 3.12.
   - Semua app tetap jalan.
2. **Deploy ulang lajur:** `systemctl cat app@lajur` menunjukkan `/opt/runtimes/node/24/bin/node`.
3. **VM baru** (atau VM uji): `bootstrap.sh --user <u>` lewat terminal, pilih PHP 8.4, tanpa swap, SSH key saja.
   Lalu deploy contoh app PHP (dengan worker antrian) dan contoh app Go.
