// @ts-check
// Sumber runtime app (riset 2026-12-09). Semua unduhan dicek sha256 sebelum dipakai atau dijalankan.
//
// Node (Ruling: tarball resmi nodejs.org):
//   https://nodejs.org/dist/latest-v<mayor>.x/SHASUMS256.txt memuat baris "<sha256>  node-v<versi>-linux-x64.tar.gz"
//   (dicek untuk 22 dan 24: v22.24.0, v24.24.0). Tarball diunduh dari /dist/v<versi>/ (tidak berpindah saat
//   rilis patch baru), sha256-nya dicocokkan dengan baris itu. Isi tarball: satu folder node-v<versi>-linux-x64/
//   (bin/, lib/, include/, share/), jadi diekstrak dengan --strip-components=1.
//
// PHP (Ruling: FrankenPHP rilis resmi, satu versi PHP per server):
//   - github.com/php/frankenphp/releases hanya punya SATU binary statis linux x86_64 per rilis
//     (frankenphp-linux-x86_64), terikat ke satu versi PHP (v1.14.0 dan v1.14.1: PHP 8.6.0). Tidak ada build per
//     versi PHP. Paket deb/rpm dari maintainer (pkg.henderkes.com, PHP 8.2–8.5) satu repo apt per versi dengan nama
//     paket yang sama (frankenphp) dan libphp bersama, jadi tidak bisa dipasang berdampingan di /opt/runtimes.
//     Maka runtimes.txt `php` = versi PHP dari binary rilis terbaru (8.6).
//   - Binary di rilis TERBARU dibangun ulang setiap hari dengan nama yang sama, jadi sha256-nya berubah tiap hari
//     (docs/production.md "Standalone binary updates"); binary rilis yang lebih lama tidak dibangun ulang. Yang
//     dikunci di sini = rilis terbaru yang sudah beku. Naikkan ke v1.14.1 setelah v1.14.2 terbit.
//   - sha256 = digest aset rilis GitHub, dicocokkan dengan sha256sum unduhan sendiri.
//   - `full` = versi PHP + versi FrankenPHP, supaya rilis FrankenPHP baru dengan PHP yang sama tetap jadi folder
//     baru (`app runtime update php 8.6` memindahkan symlink ke sana).
//   - Dicek dengan binary ini: `frankenphp php-cli -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;'` → 8.6;
//     config dari renderFrankenphpConfig (admin off, auto_https off, persist_config off, frankenphp, bind,
//     php_server) lolos `frankenphp validate`, `frankenphp run` menjawab index.php, port 2019 tertutup.
//
// Python (Ruling: 3.12 dari Ubuntu, versi lain dari PPA Canonical):
//   3.12 = python3.12 bawaan Ubuntu 24.04. Versi lain tidak ada di arsip Ubuntu noble (termasuk noble-backports);
//   PPA resmi Canonical "Python Backports for Ubuntu LTS" (launchpad.net/~canonical-python-maintainers/
//   +archive/ubuntu/python-backports) menyediakan 3.13 dan 3.14 untuk noble (best-effort sampai Juni 2029).
//   deadsnakes tidak dipakai: deskripsinya sendiri menyebut tanpa jaminan update keamanan tepat waktu.
//   Integritas paket apt dijamin apt (Release bertanda tangan + sha256 per paket), bukan oleh kode ini.

export const NODE_DIST = "https://nodejs.org/dist";

/** @typedef {{ url: string, sha256: string, full: string }} PhpBuild */

/** @type {Record<string, PhpBuild>} versi PHP mayor.minor → binary FrankenPHP statis linux x86_64 */
export const PHP_BUILDS = {
  "8.6": {
    // FrankenPHP v1.14.0 (Caddy v2.11.9), PHP 8.6.0, 171603304 byte.
    url: "https://github.com/php/frankenphp/releases/download/v1.14.0/frankenphp-linux-x86_64",
    sha256: "b6cb8617a176387e6b7f1020a776de549e994373b0107b01ba26afad969eb309",
    full: "8.6.0-frankenphp1.14.0",
  },
};

/** Python bawaan Ubuntu 24.04 (paket python3.12); tidak bisa dihapus lewat `app runtime remove`. */
export const SYSTEM_PYTHON = "3.12";

/** PPA untuk Python selain SYSTEM_PYTHON (paket python3.<minor>). */
export const PYTHON_PPA = "ppa:canonical-python-maintainers/python-backports";
