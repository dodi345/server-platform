# DNS Cloudflare otomatis saat deploy (v1.8): desain

Status: draf, menunggu persetujuan.

## Maksud

HTTPS sudah otomatis (Caddy), tapi DNS di Cloudflare masih diisi manual. Sekarang setiap subdomain baru
berarti membuka dashboard Cloudflare dan menambah record A ke IP server (proxied). Yang diinginkan:

- **Cukup tulis domain di `deploy.json` lalu push.** Platform membuat record DNS-nya sendiri. Ini berlaku
  untuk subdomain di zone yang sudah ada (kasus sekarang) dan untuk domain baru.
- **IP server tidak tersebar di banyak record.** Saat pindah VM (provider A ke provider B, lihat rencana
  migrasi), IP yang harus diganti cukup satu per zone, dan menggantinya cukup dengan satu perintah.

## Kondisi sekarang

**Zone `stackfolio.web.id`:**
- Ada 8 record A proxied, semuanya ke IP server yang sama: apex, `www`, `lajur`, `panel`, `tools`,
  `words`, `ai`, `tokenku-ai`.
- 6 di antaranya berasal dari `deploy.json` (`tools`, `grammar`, `lajur`, `portfolio`, `panel`).
- `ai` dan `tokenku-ai` tidak ada di repo mana pun di folder project. Asalnya belum diketahui.
- Ada record email dan verifikasi yang **tidak boleh disentuh**:
  - `brevo1._domainkey` dan `brevo2._domainkey` (CNAME, DNS-only);
  - `_dmarc` (TXT);
  - TXT di apex: `brevo-code` dan `google-site-verification`.
- **Tidak ada record wildcard `*`.** Pemilik mengisi setiap subdomain satu per satu. README bagian 1
  masih menyuruh membuat `A *`; instruksi itu sudah usang dan akan diganti.

**Alur deploy hari ini** (`lib/deploy.js`, `deploy()`). Semua langkah berjalan di dalam lock app:
1. Ekstrak paket.
2. `prepareRelease()`: validasi `deploy.json`, cek bentrok domain/port dengan app lain, build.
3. `activate()`: Caddy + systemd.
4. Health check.
5. Kalau gagal, `restore()`.
6. Tulis `state.json`.

**Pola yang sudah ada dan bisa dipakai ulang:**
- Rahasia server disimpan root-only `0600` di `/etc/server-platform/`, misalnya `backup.json` untuk R2.
- `lib/s3.js` memakai `fetch` bawaan Node yang bisa diganti di test (`deps.fetch`), dan menyembunyikan
  rahasia dari pesan error (`hide`).
- Node ≥ 24, tanpa dependency npm.

**Ke mana output deploy pergi.** Output deploy (`sys.log`) muncul di log GitHub Actions repo app, lewat
forced command SSH. Log itu bisa dibaca siapa pun yang punya akses ke repo, dan oleh siapa saja kalau
repo-nya publik.

## Tujuan

1. Setiap deploy memastikan setiap domain di `deploy.json` punya record di Cloudflare yang mengarah ke
   server ini.
2. IP server hanya disimpan di satu record per zone: `origin.<zone>`.
3. Pindah server cukup satu perintah di server baru. Deploy di server baru **tidak** memindahkan trafik
   sebelum perintah itu dijalankan.
4. Domain baru: langkah manualnya tinggal tiga, yaitu tambah zone di Cloudflare, ganti nameserver di
   registrar, dan pastikan mode SSL tidak Flexible. Sisanya diperiksa platform, dengan pesan yang jelas
   kalau ada yang kurang.
5. Record A yang dulu dibuat manual untuk app platform diambil alih otomatis, tanpa langkah manual.
6. Domain yang dihapus dari `deploy.json`, atau app yang di-`remove`, membuat record milik app itu ikut
   terhapus.

## Bukan tujuan

- AAAA/IPv6.
- Record email/verifikasi (MX, TXT, DKIM). Semua tetap manual.
- Menambah zone, mengganti nameserver, atau mengubah setting SSL lewat API.
- Tampilan DNS di panel. Bisa dibuat nanti; agent tidak berubah.
- DNS di luar Cloudflare, lebih dari satu akun Cloudflare, dan wildcard.
- Menghapus record `origin.<zone>` saat zone tidak dipakai app lagi. Record itu dibiarkan karena tidak
  berbahaya.

## Anti-tujuan

Implementasi dianggap gagal walaupun berjalan kalau salah satu hal ini terjadi:

- Platform mengubah atau menghapus record yang tidak ia buat atau ambil alih, walau sekali. Ini terutama
  berlaku untuk record email/verifikasi.
- IP server tertulis di repo mana pun: kode, test, dokumen, `deploy.json`, workflow.
- **IP server, atau isi record Cloudflare, muncul di output deploy**, karena output itu masuk ke log
  GitHub Actions. IP boleh tampil hanya di perintah admin yang dijalankan langsung di terminal server.
  - Cakupan aturan ini (keputusan saya): IP dari `dns.json` dan isi record yang dibaca dari Cloudflare.
    Langkah DNS tidak pernah mencetak isi record A/AAAA.
  - Output lama yang sudah ada tetap seperti sekarang: URL health check `127.0.0.1`, dan log journal
    app yang dicetak saat deploy gagal. Menyaring seluruh output deploy berada di luar cakupan.
- Token Cloudflare keluar dari server: masuk ke GitHub, repo app, log, panel, atau pesan error.
- Deploy di server baru memindahkan trafik sebelum cutover.
- Cloudflare yang down membuat app tidak bisa di-deploy.
- Record origin dibuat DNS-only, sehingga IP server terbuka di DNS publik.

## Batasan

- **Kolom `comment` record Cloudflare:** maksimal 100 karakter di paket Free, dan tidak boleh ada baris
  baru.
- **Mengganti tipe record** lewat update (PUT/PATCH) sudah deprecated dan tidak didukung setelah 30 Juni
  2026. Penggantinya adalah endpoint batch (`POST /zones/{zone_id}/dns_records/batch`), yang menghapus
  record lama dan membuat record baru dalam satu request.
- A/AAAA tidak bisa berdampingan dengan CNAME di nama yang sama.
- **Cara kerja:**
  - test-first;
  - commit langsung ke `main` tanpa branch baru;
  - push hanya kalau diminta.

## Pendekatan yang dipertimbangkan

1. **Di dalam deploy server-platform** (dipilih). Deploy memastikan record ada sebelum app disentuh.
   Token hanya ada di server.
   - Kelebihan: benar-benar tanpa langkah manual. Konsisten dengan prinsip "semua dari `deploy.json`".
   - Biaya: deploy kini memanggil API luar. Risiko itu dibatasi oleh aturan "Cloudflare down = peringatan,
     bukan gagal" (lihat bawah).
2. **Perintah terpisah `app dns-sync`**, dijalankan manual atau lewat timer. Deploy tidak bergantung
   pada Cloudflare, tetapi ada jeda atau satu langkah tambahan sebelum domain baru bisa diakses.
   Perintah ini tetap dibuat, tapi sebagai alat perbaikan, bukan jalur utama.
3. **Di GitHub Actions** memakai secret `DEPLOY_HOST`. Ditolak karena dua alasan:
   - token Cloudflare tersebar ke setiap repo app;
   - saat migrasi, mengganti `DEPLOY_HOST` lalu deploy ulang langsung memindahkan trafik sebelum data
     dipulihkan.

Cloudflare Tunnel dicoret lebih awal karena mengubah arsitektur (tidak ada lagi port publik, Caddy di
belakang tunnel).

**Pemilik memilih pendekatan 1** ("ikut rekomendasi").

## Desain

### Bentuk record

Per zone:

```
origin.<zone>   A      <IP server>       proxied   comment "server-platform: origin"
<domain app>    CNAME  origin.<zone>     proxied   comment "server-platform: app <nama>"
```

Contoh di `stackfolio.web.id`:

```
lajur.stackfolio.web.id    CNAME → origin.stackfolio.web.id
stackfolio.web.id          CNAME → origin.stackfolio.web.id   (CNAME di apex boleh; Cloudflare meratakannya)
origin.stackfolio.web.id   A     → <IP server>
```

- **Origin per zone, bukan satu origin global.** Pilihan saya. Domain baru tidak bergantung pada
  `stackfolio.web.id`, dan tidak ada CNAME lintas zone. Migrasi tetap satu perintah karena perintah itu
  memperbarui semua record origin milik platform.
- **Origin proxied.** IP server tidak terlihat lewat lookup DNS publik. Membuka `origin.<zone>` langsung
  memberi halaman error Cloudflare karena Caddy tidak punya situs untuknya, dan itu tidak masalah.
- **Penanda kepemilikan ada di kolom `comment`, dengan dua bentuk persis:**
  - `server-platform: origin`;
  - `server-platform: app <nama>`. Nama app maksimal 31 karakter, jadi muat dalam batas 100 karakter.

  Platform hanya mengubah atau menghapus record yang comment-nya persis salah satu dari dua bentuk itu.
  Kalau comment diubah orang di dashboard, record itu dianggap bukan milik platform lagi.
- **`origin.<zone>` adalah nama cadangan.** Domain app yang sama dengan `origin.<zone>` ditolak.

### Konfigurasi: `sudo app dns-setup [--ip <ipv4>]`

**Tempat penyimpanan.** `/etc/server-platform/dns.json`, mode `0600`, berisi token API dan IP origin
server ini. Path-nya ditambahkan ke `platformPaths()` sebagai `dnsConfig`.

**Langkah-langkahnya:**
1. Minta token tanpa menampilkannya (pola `readSecretLine`).
2. Verifikasi token (`GET /user/tokens/verify`), lalu tampilkan daftar zone yang bisa diakses token itu.
3. Deteksi IP publik dari `https://1.1.1.1/cdn-cgi/trace`, baris `ip=`. Alamat literal IPv4 memaksa
   koneksi lewat IPv4, sehingga server yang punya IPv6 tidak menjawab dengan alamat IPv6.
4. Tampilkan IP itu dan minta konfirmasi. Admin juga bisa mengetik IPv4 lain.
   - Dengan `--ip`, langkah deteksi dilewati.
   - Format IPv4 divalidasi.
5. Simpan config. **Tidak ada record yang diubah.** Di akhir, tampilkan langkah berikutnya:
   - `sudo app dns-sync` untuk mengambil alih record yang sudah ada;
   - `sudo app dns-origin` kalau ini server pengganti.

**Token yang dibuat pemilik di dashboard Cloudflare:**
- Izin: `Zone → Zone: Read`, `Zone → DNS: Edit`, `Zone → Zone Settings: Read`.
- Zone Resources: *All zones from an account*. Dengan begitu domain baru langsung bisa dipakai tanpa
  mengedit token.

  Alternatif yang lebih ketat adalah memilih zone tertentu, dengan konsekuensi token harus diedit setiap
  kali ada domain baru. README akan menyebutkan kedua pilihan ini.

**Kalau `dns.json` belum ada**, fitur ini mati. Deploy berjalan persis seperti sekarang, ditambah satu
baris info di output: `DNS otomatis belum diatur (sudo app dns-setup)`.

### Langkah DNS saat deploy

**Pastikan record ada.** Dijalankan di dalam lock, setelah `prepareRelease()` dan sebelum `activate()`.
Pada titik ini manifest sudah valid dan bentrok antar-app sudah dicek, tapi app yang sedang berjalan
belum disentuh. Posisi "sebelum activate" juga membuat percobaan sertifikat pertama Caddy untuk domain
baru berhasil.

Untuk setiap domain di `manifest.domains`:

1. **Cari zone.** Zone adalah akhiran terpanjang dari domain yang terlihat oleh token.
   - Tidak ada zone yang cocok: **tolak** dengan pesan "domain X: zone belum ada di akun Cloudflare.
     Tambahkan domainnya di Cloudflare dan ganti nameserver di registrar".
2. **Status zone.** `pending` (nameserver belum diganti) hanya memberi **peringatan**; record tetap
   dibuat dan akan berlaku setelah nameserver aktif.
3. **Mode SSL zone.** Setting `ssl` dibaca sekali per zone per run.
   - `off` atau `flexible`: **tolak**, karena Caddy mengalihkan HTTP ke HTTPS sehingga terjadi redirect
     loop di Cloudflare.
   - `full`: peringatan, sarankan `strict`.
   - `strict`: OK.
   - Setting tidak bisa dibaca: peringatan.
4. **Nama cadangan.** Domain sama dengan `origin.<zone>`: **tolak**.
5. **Record origin.**
   - Belum ada: buat A ke IP dari config, proxied, dengan penanda origin.
   - Sudah ada dan milik platform: **jangan diubah**, walaupun IP-nya beda dengan config.
     - Kalau beda, beri peringatan: "origin.<zone> mengarah ke server lain; deploy di sini tidak
       memindahkan trafik (sudo app dns-origin untuk memindahkan)".
     - Peringatan ini **tanpa menyebut IP**.
   - Sudah ada tapi bukan milik platform: **tolak**.
6. **Record di nama domain**, dilihat untuk tipe A, AAAA, dan CNAME:

| Yang ditemukan | Tindakan |
|---|---|
| Tidak ada | Buat CNAME ke `origin.<zone>`, proxied, penanda `app <nama>` |
| Milik app ini, sudah benar | Tidak ada |
| Milik app ini, tapi target/proxied berubah | Perbaiki (update CNAME, tipe tidak berubah) |
| Milik app lain | **Tolak** |
| Tanpa penanda; tepat satu record A, isinya sama dengan IP record `origin.<zone>`, tanpa AAAA | **Ambil alih:** satu request batch (hapus A + buat CNAME proxied dengan penanda). Tulis di log "diambil alih" |
| Tanpa penanda; bentuk lain (A ke IP lain, CNAME ke tempat lain, ada AAAA, beberapa A) | **Tolak.** Pesan menyebut tipe record saja, tanpa isinya: "domain X sudah punya record <tipe> yang tidak dibuat platform; hapus atau ubah dulu di Cloudflare" |

**Hapus record usang.** Dijalankan **setelah deploy berhasil**. Hapus record dengan penanda
`server-platform: app <nama>` yang domainnya tidak ada lagi di manifest aktif. Record dicari di semua zone
yang terlihat (filter comment persis), bukan dari catatan lokal, sehingga tetap benar setelah pindah
server.
- Kalau deploy gagal dan dikembalikan, tidak ada yang dihapus.
- Record baru yang terlanjur dibuat dibiarkan. Record itu dipakai lagi di deploy berikutnya, atau dihapus
  oleh langkah ini.
- Penghapusan tunduk pada aturan "hanya origin aktif yang menghapus" di bawah.

**Hanya origin aktif yang menghapus** (keputusan saya). Penanda menyebut app pemilik record, bukan
server pemiliknya. Tanpa aturan ini, `remove` di server lama setelah cutover akan menghapus record yang
sedang melayani server baru, dan `remove` di server baru sebelum cutover akan menghapus record yang masih
melayani server lama.
- **Aturannya:** record app di sebuah zone hanya boleh dihapus kalau `origin.<zone>` mengarah ke IP
  server ini (IP di `dns.json`).
- **Kalau tidak**, record dibiarkan dan muncul peringatan tanpa IP: "record X tidak dihapus: server ini
  bukan origin aktif zone Y".
- Aturan ini berlaku untuk hapus record usang (deploy dan `dns-sync`) dan untuk `remove`.
- Membuat record baru dan memperbaiki CNAME milik app tetap boleh dari server mana pun, karena targetnya
  selalu `origin.<zone>` dan tidak memindahkan trafik.

**Rollback tidak memanggil Cloudflare** (keputusan saya). `rollback()` dipakai bersama oleh CLI dan
agent (panel). Dengan begini rollback tetap cepat dan tetap bisa jalan saat Cloudflare down, dan agent
tidak berubah.
- Kalau manifest release tujuan punya domain yang tidak ada di manifest sekarang, rollback mencetak
  saran: "domain X kembali dipakai; jalankan sudo app dns-sync <nama> kalau record-nya sudah terhapus".

**Cloudflare tidak bisa dihubungi** (jaringan, timeout, 5xx, 429, atau 401/403 dari token):
- Deploy **tetap jalan**.
- Beri peringatan jelas: "[dns] Cloudflare tidak bisa dihubungi: <alasan>. DNS tidak diperiksa; ulangi
  dengan sudo app dns-sync <nama>".
- Token tidak boleh muncul dalam alasan itu.
- Kalau gagal di tengah jalan, record yang sudah dibuat tetap ada.
- Setiap request diberi timeout agar deploy tidak menggantung.

**Ringkasan aturan:** isi DNS yang salah atau bentrok membuat deploy **ditolak**; Cloudflare yang tidak
bisa dihubungi hanya memberi **peringatan**.

### Perintah baru di `app`

- **`dns-setup [--ip <ipv4>]`:** lihat bagian konfigurasi di atas.
- **`dns-status`:** hanya membaca, dan boleh menampilkan IP karena dijalankan di terminal server.
  - Per zone: IP origin dan apakah itu "server ini" atau "server lain", mode SSL, status zone.
  - Per domain app: `ok`, `belum ada`, `manual (bisa diambil alih)`, atau `bentrok: <alasan>`.
- **`dns-sync [nama]`:** menjalankan langkah DNS deploy (pastikan, ambil alih, hapus usang) untuk satu
  app atau semua app yang sudah di-deploy, berdasarkan manifest aktif, tanpa restart app. Dipakai untuk:
  - mengambil alih record lama tepat setelah fitur ini dipasang;
  - mengulang setelah Cloudflare sempat down.
- **`dns-origin [--force]`:** cutover.
  1. Untuk setiap zone yang punya record origin milik platform, tampilkan
     `origin.<zone>: <IP lama> → <IP server ini>`.
  2. **Cek sertifikat** (keputusan saya). Untuk setiap domain app yang sudah di-deploy di server ini
     dan zone-nya akan dipindah, pastikan Caddy di server ini sudah punya sertifikatnya di storage
     Caddy.
     - Alasannya: sebelum cutover, server baru tidak bisa menerbitkan sertifikat, karena challenge
       HTTP-01 dijawab server lama, dan TLS-ALPN tidak tembus proxy Cloudflare. Tanpa sertifikat, semua
       app akan memberi error 526 setelah cutover sampai Caddy berhasil mencoba ulang.
     - Kalau ada yang belum punya sertifikat: **tolak**, dan daftar domainnya ditampilkan bersama saran
       menyalin storage sertifikat Caddy dari server lama.
     - `--force` melewati pengecekan ini.
  3. Minta admin mengetik `PINDAH`.
  4. Perbarui isi record-record origin itu.
  5. Reload Caddy, supaya sertifikat yang belum ada langsung dicoba lagi dan tidak menunggu jeda
     percobaan ulang Caddy.

  Hanya record origin milik platform yang disentuh. Menjalankannya di server lama mengembalikan trafik
  ke server lama.
- **`remove <nama>`:** setelah konfirmasi, hapus juga semua record dengan penanda `app <nama>` di semua
  zone, sesuai aturan "hanya origin aktif yang menghapus". Kalau Cloudflare tidak bisa dihubungi, beri
  peringatan dan lanjutkan penghapusan app.

`list` dan `status` tidak berubah, jadi panel tidak ikut memanggil Cloudflare.

### Alur migrasi (provider A ke provider B)

1. **Server lama**, setelah platform v1.8 dipasang:
   1. Jalankan `sudo app dns-setup`, lalu `sudo app dns-sync`. Semua record A app diambil alih menjadi
      CNAME ke origin.
   2. Urus `ai` dan `tokenku-ai`:
      - kalau keduanya app platform, keduanya ikut diambil alih;
      - kalau bukan, ubah manual sekali menjadi CNAME ke `origin.stackfolio.web.id` tanpa comment.
        Platform tidak akan menyentuhnya, tetapi keduanya ikut pindah saat cutover.
2. **Server baru:**
   1. Install platform, lalu jalankan `dns-setup` (IP baru).
   2. Register dan deploy app. Record sudah ada dan milik platform, jadi tidak berubah. Origin tidak
      disentuh dan muncul peringatan "server lain".
   3. Pulihkan data dari backup R2.
   4. Salin storage sertifikat Caddy dari server lama ke server baru. Sertifikat Let's Encrypt terikat
      ke domain, bukan ke IP, jadi tetap berlaku di server baru. Detailnya masuk runbook migrasi.
3. **Cutover:** jalankan `sudo app dns-origin` di server baru. Perintah ini menolak kalau masih ada
   sertifikat yang belum tersedia.
4. **Batal pindah:** jalankan `sudo app dns-origin` di server lama.

### Alur domain baru

1. Tambahkan domain di Cloudflare (paket Free), lalu ganti nameserver di registrar.
2. Pastikan mode SSL/TLS bukan Flexible/Off. Disarankan Full (strict).
3. Tulis domain di `deploy.json`, lalu push. Deploy membuat `origin.<zone>` dan CNAME-nya.
   - Kalau zone masih `pending`, muncul peringatan.
   - Caddy terus mencoba mengambil sertifikat sampai nameserver aktif.

### Pengujian

- **Fake Cloudflare API di memori.** Diinjeksikan lewat `fetch` seperti pola `lib/s3.js`, dan menyimpan
  zone, record, dan setting.
- **IP di test:** hanya dari rentang dokumentasi RFC 5737 (`192.0.2.0/24`, `198.51.100.0/24`,
  `203.0.113.0/24`).
- **Fixture zone** memuat record email/verifikasi seperti zone asli: DKIM CNAME DNS-only, `_dmarc` TXT,
  dan TXT verifikasi. Setiap test memastikan record-record itu tidak berubah sama sekali.
- **Kasus yang wajib diuji:**
  - buat baru;
  - ambil alih lewat batch;
  - setiap baris tabel tolak;
  - origin belum ada, milik platform, dan bukan milik platform;
  - origin beda IP: tidak diubah, peringatan tanpa IP;
  - SSL `off`/`flexible`/`full`/tidak terbaca;
  - zone tidak ada dan zone `pending`;
  - record usang dihapus hanya setelah deploy berhasil;
  - Cloudflare down: deploy tetap berhasil dan muncul peringatan;
  - fitur mati: perilaku sama seperti v1.7;
  - `dns-origin` hanya menyentuh origin milik platform, dan menolak kalau sertifikat belum ada
    (kecuali `--force`);
  - `remove` menghapus record app tersebut;
  - `remove` dan hapus record usang di server yang bukan origin aktif: tidak ada yang terhapus, dan
    muncul peringatan;
  - rollback ke release dengan domain berbeda: tidak ada panggilan Cloudflare, dan saran `dns-sync`
    tercetak.
- **Pengecekan output deploy:** untuk semua kasus deploy, output tidak boleh berisi IP dari `dns.json`,
  IP dari record di fake API, maupun token.

### Dokumentasi

README diperbarui:
- bagian **1 (Cloudflare sekali)**: instruksi `A *` diganti dengan pembuatan token dan
  `sudo app dns-setup`;
- bagian **perintah**: `dns-setup`, `dns-status`, `dns-sync`, `dns-origin`;
- bagian **keamanan**: token dan scope-nya, aturan penanda, "IP tidak pernah ada di output deploy";
- bagian **domain baru**;
- bagian **troubleshooting**: pesan tolak dan peringatan. Baris "error 526" saat ini menyarankan
  mengubah record ke DNS-only sebentar; baris itu diganti dengan cek `journalctl -u caddy` dan
  `dns-status`. Mengubah record milik platform ke DNS-only akan diperbaiki lagi ke proxied pada deploy
  berikutnya;
- catatan migrasi singkat.

Versi platform naik ke **v1.8**.

## Diserahkan ke builder

- Susunan modul, kemungkinan `lib/cloudflare.js` (klien API) dan `lib/dns.js` (aturan).
- Nama field di `dns.json`.
- Teks pesan persisnya.
- Penanganan pagination.
- Angka timeout dan retry.
- Cara mencari zone.
- Cache per run.
- Lokasi storage sertifikat Caddy di server (paket Caddy Ubuntu) untuk cek sertifikat `dns-origin`;
  pastikan dulu di server.
