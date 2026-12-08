# DNS Cloudflare otomatis (v1.8): rencana implementasi

> **Untuk agen pelaksana:** WAJIB memakai superpowers:subagent-driven-development (disarankan) atau
> superpowers:executing-plans untuk menjalankan rencana ini task demi task. Langkah memakai checkbox
> (`- [ ]`).

**Tujuan:** setiap deploy membuat dan merapikan record DNS Cloudflare untuk domain di `deploy.json`.
Bentuknya CNAME ke `origin.<zone>`, dan IP server hanya disimpan di record origin itu. Ditambah empat
perintah admin: `dns-setup`, `dns-status`, `dns-sync`, `dns-origin`.

**Arsitektur:** dua modul baru.
- `lib/cloudflare.js`: klien HTTP API v4 tipis, dengan `fetch` yang bisa diganti di test (pola
  `lib/s3.js`).
- `lib/dns.js`: aturan DNS. Fungsi murninya adalah `findZone` dan `decideRecord`. Orkestrasinya adalah
  `ensureAppDns` (sebelum `activate`) dan `pruneAppDns` (setelah deploy berhasil dan saat `remove`).

`deploy.js` dan `cli.js` hanya memanggil `dns.js`. Test memakai klien Cloudflare palsu di memori dari
`test/helpers.js`.

**Tech stack:** Node ≥ 24 (ESM, `// @ts-check`, `fetch` bawaan), `node:test`, tanpa dependency npm.

**Spec:** `docs/superpowers/specs/2026-12-08-dns-cloudflare-otomatis-design.md`. Baca spec dulu; rencana
ini hanya mencatat keputusan yang tidak bisa ditebak dari spec.

## Batasan global

- **JANGAN commit apa pun sampai Task 6 selesai.** Commit langsung di `main` tanpa branch, dan tanpa
  push. Ini instruksi pemilik dan berlaku untuk spec, rencana, dan kode.
- **IP server sungguhan tidak boleh ditulis di file repo mana pun.** Test hanya memakai IP dari RFC 5737:
  - server ini: `203.0.113.10`;
  - server lain: `198.51.100.20`.
- **Output deploy** (`sys.log` di jalur deploy, termasuk langkah `[dns]`) **tidak boleh berisi** IP dari
  `dns.json`, isi record A/AAAA, maupun token. IP boleh tampil hanya di output `dns-setup`,
  `dns-status`, dan `dns-origin`.
- **Penanda kepemilikan** (kolom `comment`, dibandingkan persis):
  - `server-platform: origin`;
  - `server-platform: app <nama>`.

  Record tanpa salah satu penanda itu tidak pernah diubah atau dihapus. Satu-satunya pengecualian adalah
  "ambil alih" di `decideRecord`.
- **Record dengan tipe selain A, AAAA, dan CNAME** (TXT, MX, dll.) di nama yang sama selalu diabaikan
  dan tidak pernah disentuh.
- **Semua record buatan platform proxied** (`proxied: true`).
- **Mengganti tipe record A → CNAME hanya lewat endpoint batch.** Update (PUT/PATCH) tidak boleh mengubah
  tipe.
- **Error dibedakan per kelas:**
  - `CloudflareError` (tidak terhubung, timeout, non-2xx, atau `success:false`) di jalur deploy menjadi
    peringatan;
  - bentrok aturan menjadi `DeployError`, artinya deploy ditolak.
- **Pesan dan komentar kode** dalam bahasa Indonesia, mengikuti gaya file sekitarnya.
- **Menjalankan test:** `node --test --disable-warning=ExperimentalWarning <file>`. Baseline: 97 test
  lulus.

## Fokus review

Lima kondisi yang tersirat di spec tapi mudah lolos. Masing-masing sudah punya test di task pemiliknya.

1. **TXT/MX di nama yang sama dengan domain app.** Contohnya apex `stackfolio.web.id`, yang punya TXT
   `brevo-code` dan `google-site-verification`. Kondisi ini tidak boleh dianggap bentrok, dan tidak boleh
   ikut terhapus saat ambil alih. Diuji di Task 2 dan Task 3.
2. **Domain yang sama persis dengan nama zone (apex), dan zone yang menjadi akhiran zone lain**, misalnya
   zone `stackfolio.web.id` dan zone `blog.stackfolio.web.id`. `findZone` harus memilih zone terpanjang.
   Diuji di Task 2.
3. **Hasil list lebih dari satu halaman**, baik zone maupun record. Klien harus mengikuti
   `result_info.total_pages`. Diuji di Task 1.
4. **HTTP 200 dengan `success:false`** dari Cloudflare harus dianggap error. Diuji di Task 1.
5. **CNAME milik app yang di-toggle ke DNS-only di dashboard** harus dikembalikan ke proxied pada deploy
   berikutnya. Diuji di Task 3.

---

### Task 1: Klien API Cloudflare

**File:**
- Buat: `lib/cloudflare.js`
- Test: `test/cloudflare.test.js`

**Interface:**
- Memakai: tidak ada.
- Menghasilkan:
  - `class CloudflareError extends Error` dengan `status: number`. Nilai `0` berarti tidak terhubung atau
    timeout.
  - Tipe:
    - `@typedef {{ id: string, name: string, status: string }} Zone`
    - `@typedef {{ id: string, type: string, name: string, content: string, proxied: boolean, comment: string | null }} DnsRecord`
    - `@typedef {{ type: "A" | "CNAME", name: string, content: string, proxied: boolean, comment: string }} NewRecord`
  - `createCloudflare(apiToken: string, deps?: { fetch?: typeof fetch, baseUrl?: string, timeoutMs?: number })`.
    Default `baseUrl` adalah `"https://api.cloudflare.com/client/v4"`, default `timeoutMs` 15000. Tanpa
    retry. Method-nya:

| Method | Request |
|---|---|
| `listZones(): Promise<Zone[]>` | `GET /zones?per_page=50&page=N` |
| `sslMode(zoneId): Promise<string>` | `GET /zones/{id}/settings/ssl`, kembalikan `result.value` |
| `listRecords(zoneId, filter: { name?: string, comment?: string }): Promise<DnsRecord[]>` | `GET /zones/{id}/dns_records?per_page=100&page=N`, plus `name.exact=` dan/atau `comment.exact=` |
| `createRecord(zoneId, record: NewRecord): Promise<DnsRecord>` | `POST /zones/{id}/dns_records` |
| `updateRecord(zoneId, recordId, patch: { content?: string, proxied?: boolean, comment?: string }): Promise<void>` | `PATCH /zones/{id}/dns_records/{rid}` |
| `deleteRecord(zoneId, recordId): Promise<void>` | `DELETE /zones/{id}/dns_records/{rid}` |
| `replaceRecords(zoneId, deleteIds: string[], posts: NewRecord[]): Promise<void>` | `POST /zones/{id}/dns_records/batch`, body `{ deletes: [{ id }], posts }` |

  - `@typedef {ReturnType<typeof createCloudflare>} CloudflareClient`
  - `detectPublicIp(fetchFn?: typeof fetch): Promise<string>`: `GET https://1.1.1.1/cdn-cgi/trace`,
    timeout 10 detik, ambil baris `ip=`. Melempar `CloudflareError` kalau hasilnya bukan IPv4.

- [ ] **Langkah 1: tulis test yang gagal**

Fake fetch mencatat `{ method, url, headers, body }` dan menjawab dari antrean. Token test adalah
`"cf-token-rahasia-123"`.
- `kirim token sebagai Bearer dan pakai baseUrl`: header `authorization` sama dengan
  `"Bearer cf-token-rahasia-123"`; URL `listZones` diawali `https://api.cloudflare.com/client/v4/zones?`.
- `listZones mengikuti semua halaman`: halaman 1 berisi `total_pages: 2`. Hasilnya 3 zone dari 2
  request.
- `listRecords memakai filter exact`: URL memuat `name.exact=lajur.stackfolio.web.id` dan
  `comment.exact=server-platform%3A+app+lajur` (atau bentuk `%20`; assert lewat
  `new URL(url).searchParams.get("comment.exact")` sama dengan `"server-platform: app lajur"`).
- `replaceRecords mengirim satu request batch`: method `POST`, path diakhiri `/dns_records/batch`, body
  sama dengan `{ deletes: [{ id: "r1" }], posts: [ { type: "CNAME", … } ] }`.
- `success:false dengan HTTP 200 dianggap error`: melempar `CloudflareError`, dan `message` memuat pesan
  `errors[0].message`.
- `HTTP 403`: `CloudflareError` dengan `status === 403`.
- `fetch melempar (jaringan)`: `CloudflareError` dengan `status === 0`, dan pesannya diawali
  `"Cloudflare tidak bisa dihubungi"`.
- `token tidak pernah muncul di pesan error`: fake mengembalikan pesan error yang memuat token itu
  sendiri. Assert `!err.message.includes("cf-token-rahasia-123")`.
- `detectPublicIp membaca baris ip=`: teks `"fl=1\nip=203.0.113.10\nts=1\n"` menghasilkan
  `"203.0.113.10"`. Teks dengan `ip=2001:db8::1` melempar `CloudflareError`.

- [ ] **Langkah 2: jalankan, pastikan gagal.** `node --test test/cloudflare.test.js` → gagal karena modul
  tidak ditemukan.
- [ ] **Langkah 3: implementasikan `lib/cloudflare.js`** sesuai Interface. Sembunyikan token dari setiap
  pesan dengan fungsi `hide` seperti di `s3.js`. Bentuk pesan non-2xx:
  `Cloudflare menolak <METHOD> (<status>): <errors[0].message>`.
- [ ] **Langkah 4: jalankan, pastikan lulus.**

### Task 2: Config DNS dan aturan murni

**File:**
- Buat: `lib/dns.js` (bagian murni)
- Buat: `lib/errors.js`. Pindahkan `class DeployError` dari `lib/deploy.js` ke file ini, lalu di
  `deploy.js` tulis `export { DeployError } from "./errors.js";` (plus import untuk dipakai sendiri).
  Dengan begitu import lama tetap jalan, dan `dns.js` tidak perlu mengimpor `deploy.js`, sehingga tidak
  ada import melingkar.
- Ubah: `lib/system.js`. Tambahkan ke `platformPaths()`:
  - `dnsConfig: at("etc", "server-platform", "dns.json")`;
  - `caddyCertificates: at("var", "lib", "caddy", ".local", "share", "caddy", "certificates")`. Ini
    storage paket Caddy Ubuntu; cek lagi di server saat Task 6.
- Test: `test/dns.test.js`

**Interface:**
- Memakai: `Zone` dan `DnsRecord` dari Task 1; `DeployError` dari `lib/errors.js`.
- Menghasilkan:
  - `ORIGIN_COMMENT = "server-platform: origin"`
  - `appComment(name: string): string` → `` `server-platform: app ${name}` ``
  - `originName(zoneName: string): string` → `` `origin.${zoneName}` ``
  - `@typedef {{ apiToken: string, originIp: string }} DnsConfig`
  - `readDnsConfig(paths): DnsConfig | null`. Mengembalikan `null` kalau file tidak ada. Melempar
    `DeployError("config DNS rusak: … (sudo app dns-setup)")` kalau field kosong atau `originIp` bukan
    IPv4.
  - `writeDnsConfig(paths, config: DnsConfig): void`. Mode `0600`, ditulis lewat tmp lalu rename.
  - `isIpv4(text: string): boolean`. Empat oktet 0–255, tanpa nol di depan.
  - `findZone(zones: Zone[], domain: string): Zone | null`. Cocok persis atau akhiran `.<zone>`, dan
    zone terpanjang yang menang.
  - `@typedef {{ kind: "ok" } | { kind: "create" } | { kind: "fix", id: string } | { kind: "adopt", deleteIds: string[] } | { kind: "conflict", reason: string }} RecordDecision`
  - `decideRecord(input: { app: string, zoneName: string, records: DnsRecord[], originIp: string }): RecordDecision`.
    `records` berisi semua record di nama domain itu, dengan tipe apa pun. `originIp` adalah isi record
    origin yang ada, atau IP dari config kalau origin akan dibuat. Urutan aturannya:
    1. Saring hanya tipe A/AAAA/CNAME. Kalau kosong: `create`.
    2. Ada record dengan `appComment(app)`, dan itu satu-satunya record: kalau CNAME ke
       `originName(zoneName)` dan proxied, `ok`; selain itu, `fix` (id-nya).
    3. Ada record dengan penanda app lain: `conflict`, reason `dipakai app "<lain>"`.
    4. Tanpa penanda, tepat satu A dengan `content === originIp`, tanpa record lain: `adopt` (id A
       itu).
    5. Selain itu: `conflict`, reason `sudah punya record <tipe-tipe, dipisah "+"> yang tidak dibuat platform`.
       **Reason tidak pernah memuat isi record.**
  - `missingCertificates(paths, domains: string[]): string[]`. Domain yang tidak punya file
    `<caddyCertificates>/<issuer apa pun>/<domain>/<domain>.crt`.

- [ ] **Langkah 1: tulis test yang gagal** (`describe("aturan DNS")`):
  - `findZone`:
    - apex `stackfolio.web.id` → zone `stackfolio.web.id`;
    - `www.stackfolio.web.id` → zone yang sama;
    - dengan zone `stackfolio.web.id` dan `blog.stackfolio.web.id`, `a.blog.stackfolio.web.id` → zone
      `blog…`;
    - `xstackfolio.web.id` → `null`.
  - `decideRecord`, satu test per baris:
    - kosong → `create`;
    - hanya TXT `brevo-code` → `create` (fokus review 1);
    - CNAME milik `lajur` yang benar → `ok`;
    - CNAME milik `lajur` dengan `proxied:false` → `fix`;
    - CNAME milik `words` → `conflict` yang memuat `"words"`;
    - A tanpa penanda ke `203.0.113.10` ditambah dua TXT → `adopt` dengan `deleteIds` hanya id A itu;
    - A tanpa penanda ke `198.51.100.20` → `conflict`, dan reason tidak memuat `"198.51.100.20"`;
    - A + AAAA tanpa penanda → `conflict` dengan reason memuat `"A+AAAA"`;
    - CNAME tanpa penanda ke `example.net` → `conflict`.
  - `readDnsConfig`: file tidak ada → `null`. `originIp: "999.1.1.1"` → melempar `DeployError`.
  - `writeDnsConfig`: mode file `0o600`, lalu dibaca balik sama.
  - `missingCertificates`: buat
    `<caddyCertificates>/acme-v02.api.letsencrypt.org-directory/lajur.stackfolio.web.id/lajur.stackfolio.web.id.crt`.
    Hasil untuk `["lajur…", "panel…"]` adalah `["panel.stackfolio.web.id"]`.
- [ ] **Langkah 2: jalankan, pastikan gagal.**
- [ ] **Langkah 3: implementasikan** bagian murni `lib/dns.js` dan dua path di `lib/system.js`.
- [ ] **Langkah 4: jalankan, pastikan lulus.** Jalankan juga suite penuh; pastikan tetap 97+ lulus.

### Task 3: `ensureAppDns` dan `pruneAppDns`, plus Cloudflare palsu

**File:**
- Ubah: `lib/dns.js` (orkestrasi)
- Ubah: `test/helpers.js` (tambahkan `fakeCloudflare`, `stackfolioRecords`)
- Test: `test/dns.test.js`

**Interface:**
- Memakai: semua yang dihasilkan Task 1 dan Task 2.
- Menghasilkan:
  - `@typedef {{ paths: PlatformPaths, sys: System, cloudflare?: (apiToken: string) => CloudflareClient }} DnsContext`
  - `ensureAppDns(ctx: DnsContext, name: string, domains: string[]): Promise<boolean>`
    - Mengembalikan `true` kalau DNS diperiksa atau diterapkan.
    - Mengembalikan `false` kalau config tidak ada; satu baris
      `[dns] DNS otomatis belum diatur (sudo app dns-setup)` dicetak.
    - Mengembalikan `false` kalau terjadi `CloudflareError`; peringatan
      `[dns] ⚠ <pesan>. DNS tidak diperiksa; ulangi dengan sudo app dns-sync <nama>` dicetak.
    - Melempar `DeployError` yang berisi daftar semua bentrok.
  - `pruneAppDns(ctx: DnsContext, name: string, keepDomains: string[]): Promise<boolean>`. Config tidak
    ada → `false` tanpa log. `CloudflareError` → peringatan, lalu `false`.
  - `test/helpers.js`:
    - `fakeCloudflare(opts?: { zones?: Zone[], records?: (DnsRecord & { zoneId: string })[], ssl?: Record<string, string>, down?: boolean })`
      mengembalikan `{ factory: (apiToken) => CloudflareClient, records, calls: string[] }`.
      - Default zone: `{ id: "z1", name: "stackfolio.web.id", status: "active" }`.
      - Nilai `ssl` `"unreadable"` membuat `sslMode` melempar `CloudflareError` 403.
      - `down: true` membuat semua method melempar `CloudflareError` dengan status 0.
      - `createRecord` menolak (`CloudflareError` 400) kalau CNAME akan berdampingan dengan A/AAAA di
        nama yang sama. Ini meniru aturan Cloudflare.
      - `replaceRecords` menerapkan delete dulu, lalu post.
    - `stackfolioRecords()`: record email dan verifikasi milik zone `z1`:
      - `brevo1._domainkey` CNAME `b1.example-dkim.test`, proxied false;
      - `_dmarc` TXT;
      - apex TXT `brevo-code:uji`;
      - apex TXT `google-site-verification=uji`.

**Alur `ensureAppDns`, dalam dua fase supaya penolakan terjadi sebelum ada yang ditulis:**

1. **Fase baca.**
   - `listZones()` sekali.
   - Per domain: cari zone dengan `findZone`. Kalau tidak ketemu: bentrok "zone belum ada di akun
     Cloudflare…".
   - Per zone, sekali:
     - Status bukan `active`: peringatan.
     - `sslMode`: `off`/`flexible` bentrok; `full` atau nilai lain peringatan; `CloudflareError` dari
       `sslMode` saja menjadi peringatan "mode SSL tidak bisa dibaca".
     - Record origin: tidak ada → rencanakan pembuatan; tepat satu A dengan `ORIGIN_COMMENT` → ok, dan
       kalau isinya bukan `config.originIp`, peringatan "mengarah ke server lain" **tanpa IP**; selain itu
       bentrok.
   - Domain sama dengan `originName(zone)`: bentrok.
   - `decideRecord` untuk setiap domain.
2. **Kalau ada bentrok,** lempar `DeployError("DNS ditolak:\n  - …")`.
3. **Fase tulis,** dengan urutan:
   1. buat origin (A, `config.originIp`, proxied, `ORIGIN_COMMENT`);
   2. `create` → `createRecord` CNAME;
   3. `fix` → `updateRecord` dengan `{ content: originName, proxied: true }`;
   4. `adopt` → `replaceRecords`.

   Setiap perubahan dicetak sebagai satu baris `[dns] <domain>: dibuat|diperbaiki|diambil alih`.

**Alur `pruneAppDns`:**
- Untuk setiap zone, ambil record dengan `comment = appComment(name)` yang namanya tidak ada di
  `keepDomains`.
- Hapus hanya kalau origin milik platform di zone itu berisi `config.originIp`.
- Kalau tidak, cetak peringatan `[dns] ⚠ <domain> tidak dihapus: server ini bukan origin aktif zone <zone>`.

- [ ] **Langkah 1: tulis test yang gagal** (`describe("ensureAppDns / pruneAppDns")`).
  - **Persiapan tiap test:** `writeDnsConfig` dengan `{ apiToken: "cf-token-rahasia-123", originIp: "203.0.113.10" }`,
    lalu fake berisi `stackfolioRecords()`.
  - **Pengecekan di setiap test:** snapshot record email dan verifikasi tidak berubah (`deepEqual`).
    Semua log tidak memuat `"203.0.113.10"`, `"198.51.100.20"`, maupun token.
  - **Kasus:**
    - zone kosong dari record A:
      - membuat origin A proxied `ORIGIN_COMMENT` dan CNAME `lajur` → `origin.stackfolio.web.id`,
        proxied, `appComment("lajur")`;
      - hasilnya `true`.
    - A manual `lajur` ke `203.0.113.10`, origin sudah ada ke IP yang sama:
      - diambil alih lewat **satu** panggilan `replaceRecords` (cek `calls`), bukan
        `deleteRecord`/`createRecord`.
    - apex `stackfolio.web.id` dengan A manual ditambah TXT:
      - diambil alih; kedua TXT apex tetap ada.
    - fokus review 5: CNAME milik `lajur` dengan `proxied:false` → menjadi `true`.
    - origin milik platform berisi `198.51.100.20`:
      - origin tidak diubah, CNAME tetap dibuat;
      - log memuat `"server lain"`.
    - origin ada tapi tanpa penanda → `DeployError`; tidak ada record yang dibuat.
    - SSL `flexible` → `DeployError` yang memuat `"Flexible"` (case-insensitive); tidak ada record yang
      dibuat.
    - SSL `full` → `true` dengan peringatan.
    - SSL `unreadable` → `true` dengan peringatan.
    - domain `lajur.contoh.test` → `DeployError` yang memuat `"zone belum ada"`.
    - zone `pending` → `true` dengan peringatan.
    - domain `origin.stackfolio.web.id` → `DeployError`.
    - dua domain bentrok sekaligus → satu `DeployError` yang memuat keduanya; tidak ada yang ditulis.
    - fake `down` → `false`, log memuat `"sudo app dns-sync lajur"`, tanpa lemparan.
    - tanpa `dns.json` → `false` dan satu log `"belum diatur"`; fake tidak dipanggil sama sekali.
    - prune:
      - dengan record milik `lajur` untuk `lama.stackfolio.web.id`, `pruneAppDns(ctx, "lajur", ["lajur.stackfolio.web.id"])`
        menghapus `lama`;
      - record milik `words` tetap ada.
    - prune ketika origin berisi `198.51.100.20` → tidak ada yang terhapus; peringatan
      `"bukan origin aktif"`.
- [ ] **Langkah 2: jalankan, pastikan gagal.**
- [ ] **Langkah 3: implementasikan** orkestrasi di `lib/dns.js` dan fake di `test/helpers.js`. Pakai
  `(ctx.cloudflare ?? createCloudflare)(config.apiToken)`.
- [ ] **Langkah 4: jalankan, pastikan lulus.** Jalankan juga suite penuh.

### Task 4: Integrasi ke deploy dan rollback

**File:**
- Ubah: `lib/deploy.js`
  - `DeployOptions` mendapat `@property {(apiToken: string) => CloudflareClient} [cloudflare]`.
  - `deploy()`: setelah `prepareRelease`.
  - `rollback()`.
- Test: `test/deploy.test.js`

**Interface:**
- Memakai: `ensureAppDns` dan `pruneAppDns` dari Task 3; `fakeCloudflare` dari helpers.
- Menghasilkan: tidak ada yang baru untuk task lain, kecuali `DeployOptions.cloudflare`, yang dipakai
  Task 5 lewat `CliContext`.

**Penempatan:**
- `await ensureAppDns(ctx, name, manifest.domains)` diletakkan **di dalam blok `try` pertama**, tepat
  setelah `prepareRelease(...)` dan sebelum `chown`. Dengan begitu, penolakan DNS ikut membersihkan
  folder tmp, dan app yang sedang jalan tidak tersentuh.
- `await pruneAppDns(ctx, name, manifest.domains)` diletakkan setelah `writeState` yang sukses dan
  sebelum `pruneReleases`.
- `rollback()`:
  - Baca `readActiveManifest(paths, name)` sebelum `activate`.
  - Setelah sukses, kalau `fs.existsSync(paths.dnsConfig)` dan manifest tujuan punya domain yang tidak ada
    di manifest lama, cetak
    `[dns] domain <a, b> kembali dipakai; jalankan sudo app dns-sync <nama> kalau record-nya sudah terhapus`.
  - **Tidak ada panggilan Cloudflare.**

- [ ] **Langkah 1: tulis test yang gagal** (`describe("deploy + DNS")`). Gunakan helper `run(...)` yang
  diperluas dengan parameter `cloudflare`.
  - **deploy pertama:**
    - CNAME `words.stackfolio.web.id` dibuat;
    - app aktif;
    - log memuat `"[dns] words.stackfolio.web.id: dibuat"`;
    - `fake.logs.join("\n")` tidak memuat `"203.0.113.10"` maupun token.
  - **SSL flexible:**
    - deploy melempar `DeployError`;
    - `systemctl restart` tidak dipanggil;
    - tidak ada folder release baru;
    - deploy sebelumnya (kalau ada) tetap aktif.
  - **Cloudflare `down`:** deploy sukses, dan log memuat `"dns-sync words"`.
  - **Tanpa `dns.json`:** deploy sukses seperti v1.7; log memuat `"belum diatur"`.
  - **Deploy kedua dengan domain dikurangi:** record domain yang dibuang terhapus.
  - **Deploy yang gagal health check setelah DNS dibuat:**
    - record yang baru dibuat tetap ada;
    - record lama milik app tidak terhapus (prune tidak jalan).
  - **Rollback ke release yang punya domain tambahan:**
    - `fake.calls` dari Cloudflare tidak bertambah;
    - log memuat `"sudo app dns-sync words"`.
- [ ] **Langkah 2: jalankan, pastikan gagal.**
- [ ] **Langkah 3: implementasikan** perubahan di `lib/deploy.js`. Teruskan `ctx` (yang sudah membawa
  `cloudflare`) ke `ensureAppDns` dan `pruneAppDns`.
- [ ] **Langkah 4: jalankan, pastikan lulus.** Jalankan juga suite penuh, karena test deploy lama
  memakai test env tanpa `dns.json` dan harus tetap lulus.

### Task 5: Perintah CLI

**File:**
- Ubah: `lib/cli.js`
  - `CliContext` mendapat `cloudflare?: (apiToken: string) => CloudflareClient` dan
    `detectIp?: () => Promise<string>`.
  - `USAGE` mendapat bagian baru "DNS Cloudflare otomatis".
  - `main()` mendapat case baru, dan `valueFlags` mendapat `"--ip"`.
  - `remove()` diubah.
- Ubah: `lib/dns.js` (helper untuk `dns-status` dan `dns-origin`)
- Test: `test/cli.test.js`

**Interface:**
- Memakai: Task 1–3.
- Menghasilkan, di `lib/dns.js`:
  - `@typedef {{ zoneId: string, zone: string, recordId: string, from: string, to: string }} OriginMove`
  - `planOriginMoves(ctx: DnsContext): Promise<OriginMove[]>`: origin milik platform yang isinya bukan
    `config.originIp`.
  - `dnsStatusLines(ctx: DnsContext): Promise<string[]>`:
    - per zone yang dipakai app aktif: `origin.<zone>: <ip> (server ini|server lain|belum ada) · SSL <mode> · zone <status>`;
    - per domain app: `ok`, `belum ada`, `manual (bisa diambil alih)`, `perlu diperbaiki`, atau
      `bentrok: <reason>`, memakai `decideRecord`.

**Perilaku per perintah:**

- **`dns-setup [--ip <ipv4>]`**
  1. Token dibaca lewat `ctx.readSecret("Token API Cloudflare (tidak tampil; kosong = pakai yang lama): ")`.
     Input kosong tanpa config lama → gagal.
  2. Verifikasi token dengan `listZones()`. Error atau daftar kosong → gagal dengan pesan yang jelas.
     Kalau berhasil, cetak nama dan status setiap zone.
  3. Tentukan IP dari `--ip` (divalidasi dengan `isIpv4`), atau dari `(ctx.detectIp ?? detectPublicIp)()`.
     Kalau dari deteksi, tampilkan IP-nya lalu `ask`: `ya` → pakai; IPv4 valid lain → pakai itu; selain
     itu → gagal "dibatalkan".
  4. Panggil `writeDnsConfig`.
  5. Cetak langkah berikutnya (`dns-sync`, `dns-origin`).
  6. **Tidak ada record yang ditulis.**
- **`dns-status`**
  - Config tidak ada → gagal `DNS otomatis belum diatur: sudo app dns-setup`.
  - Selain itu, cetak `dnsStatusLines`.
- **`dns-sync [nama]`**
  - Untuk satu app, atau semua app yang punya manifest aktif: `ensureAppDns` lalu `pruneAppDns`.
  - `DeployError` per app dicatat sebagai `✗ <nama>: …` dan app lain tetap diproses.
  - Exit `1` kalau ada app yang ditolak atau ada `ensureAppDns` yang mengembalikan `false`.
- **`dns-origin [--force]`**
  1. Ambil `planOriginMoves`. Kosong → cetak `Semua origin sudah mengarah ke server ini.` dan exit 0.
  2. Kalau tanpa `--force`, cek `missingCertificates` untuk domain app aktif di zone yang akan dipindah.
     Ada yang hilang → gagal; daftar domainnya ditampilkan bersama saran menyalin storage sertifikat Caddy
     dari server lama.
  3. Cetak setiap `origin.<zone>: <from> → <to>`.
  4. `ask` harus `PINDAH`; selain itu gagal "dibatalkan".
  5. Panggil `updateRecord(zoneId, recordId, { content: to })` untuk setiap move.
  6. `must(sys.run, "systemctl", ["reload", "caddy"])`.
- **`remove`:** setelah konfirmasi cocok, panggil `await pruneAppDns(ctx, appName, [])` sebelum langkah
  hapus lokal.

- [ ] **Langkah 1: tulis test yang gagal** (`describe("perintah DNS")`).
  - **`dns-setup`:**
    - `--ip 203.0.113.10` → `dns.json` mode 600 berisi token dan IP; fake tidak mendapat panggilan
      `createRecord`.
    - Tanpa `--ip`, `detectIp` → `"203.0.113.10"` lalu `ask` → `"ya"` → tersimpan.
    - `ask` → `"tidak"` → exit 1 dan config tidak ditulis.
    - Token salah (fake `down`) → exit 1.
  - **`dns-status`:** log memuat `origin.stackfolio.web.id: 203.0.113.10 (server ini)` dan
    `manual (bisa diambil alih)` untuk A manual.
  - **`dns-sync`:**
    - mengambil alih A manual untuk dua app;
    - satu app bentrok → exit 1, dan app lainnya tetap diproses.
  - **`dns-origin`:**
    - Origin berisi `198.51.100.20`, sertifikat ada, `ask` → `"PINDAH"`: origin menjadi `203.0.113.10`,
      `systemctl reload caddy` dipanggil, dan record app tidak berubah.
    - Sertifikat tidak ada → exit 1 dan origin tidak berubah.
    - Dengan `--force` → origin pindah.
    - `ask` → `"pindah"` (huruf kecil) → exit 1.
  - **`remove`:**
    - Menghapus CNAME milik app saat origin berisi IP server ini.
    - Origin berisi `198.51.100.20` → record tetap ada, dan app tetap dihapus secara lokal (exit 0).
- [ ] **Langkah 2: jalankan, pastikan gagal.**
- [ ] **Langkah 3: implementasikan.** Gunakan pola konfirmasi dan `readSecret` yang sudah ada di
  `backupSetup` dan `remove`.
- [ ] **Langkah 4: jalankan, pastikan lulus.** Jalankan juga suite penuh.

### Task 6: README, verifikasi akhir, commit

**File:**
- Ubah: `README.md`

- [ ] **Langkah 1: perbarui README** sesuai bagian "Dokumentasi" di spec:
  - Bagian 1: ganti `A *` dengan langkah membuat token (izin `Zone: Read`, `DNS: Edit`,
    `Zone Settings: Read`; *All zones* atau zone tertentu beserta konsekuensinya), lalu
    `sudo app dns-setup` dan `sudo app dns-sync`.
  - Bagian 2: alur domain baru.
  - Bagian 4: empat perintah baru.
  - Bagian 5: bullet keamanan (v1.8): token, penanda, IP tidak pernah muncul di output deploy, dan hanya
    origin aktif yang boleh menghapus.
  - Bagian 9: baris error 526 diganti; tambah baris untuk pesan tolak dan peringatan `[dns]`.
  - Catatan migrasi singkat: `dns-origin` dan salin storage sertifikat Caddy.
- [ ] **Langkah 2: suite penuh.** `node --test --disable-warning=ExperimentalWarning` → 0 gagal, dan
  jumlah test > 97.
- [ ] **Langkah 3: cek kebocoran IP.** Jalankan
  `grep -rnE "([0-9]{1,3}\.){3}[0-9]{1,3}" lib test docs README.md`. Hasilnya hanya boleh berisi:
  - `127.0.0.1`;
  - `1.1.1.1`;
  - IP RFC 5737 (`192.0.2.*`, `198.51.100.*`, `203.0.113.*`);
  - IP yang sudah ada di commit terakhir. Cek dengan
    `git grep -nE "([0-9]{1,3}\.){3}[0-9]{1,3}" HEAD -- lib test README.md`.
- [ ] **Langkah 4: shellcheck tetap bersih.** `shellcheck setup/*.sh bin/app-deploy-ssh` (tidak ada
  file shell yang berubah, tapi CI menjalankannya).
- [ ] **Langkah 5: commit sekali di `main`.** Ini satu-satunya commit, dan baru boleh setelah semua
  langkah di atas lulus. Tanpa push.

```bash
git add lib/cloudflare.js lib/dns.js lib/errors.js lib/deploy.js lib/cli.js lib/system.js \
  test/cloudflare.test.js test/dns.test.js test/helpers.js test/deploy.test.js test/cli.test.js \
  README.md docs/superpowers/specs/2026-12-08-dns-cloudflare-otomatis-design.md \
  docs/superpowers/plans/2026-12-08-dns-cloudflare-otomatis.md
git commit -m "v1.8: DNS Cloudflare otomatis saat deploy (CNAME ke origin per zone, dns-setup/status/sync/origin)"
```

Akhiri pesan commit dengan baris atribusi yang berlaku di sesi.
