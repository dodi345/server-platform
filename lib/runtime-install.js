// @ts-check
// Runtime app di /opt/runtimes/<bahasa>/<versi lengkap> + symlink versi (`app runtime …`). Setiap unduhan dicek
// sha256 sebelum dipakai atau dijalankan; gagal = tidak ada file tersisa dan setup.json tidak berubah.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { restartApp } from "./deploy.js";
import { RuntimeError } from "./errors.js";
import { appPaths, listAppNames, readManifestIn, readState } from "./registry.js";
import { NODE_DIST, PHP_BUILDS, PYTHON_PPA, SYSTEM_PYTHON } from "./runtime-sources.js";
import { checkSupported, readSetup, runtimeHome, runtimeLabel, runtimeOf, writeSetup } from "./runtime.js";
import { must } from "./system.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./runtime.js").RuntimeSpec} RuntimeSpec */
/** @typedef {import("./runtime-sources.js").PhpBuild} PhpBuild */
/**
 * @typedef {import("./deploy.js").DeployOptions & {
 *   fetch?: typeof fetch,
 *   phpBuilds?: Record<string, PhpBuild>,
 * }} RuntimeContext phpBuilds: pengganti PHP_BUILDS (test)
 */
/** @typedef {{ app: string, where: "aktif" | "sebelumnya" }} RuntimeUser */

/** Yang dipasang install.sh sebelum v1.9: dipakai server lama yang belum punya setup.json. */
/** @type {RuntimeSpec[]} */
const OLD_SERVER_RUNTIMES = [
  { lang: "node", version: "24" },
  { lang: "python", version: SYSTEM_PYTHON },
];
const LANG_ORDER = ["node", "php", "python", "go"];
/** Batas waktu satu unduhan (binary FrankenPHP ±170 MB). */
const DOWNLOAD_TIMEOUT_MS = 20 * 60_000;
/** Sama dengan cek runtime saat deploy (lib/deploy.js). */
const PHP_VERSION_CODE = 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;';
/**
 * `<runtimes>/php/<full>/php` (lib/runtime.js phpBinary): PHP CLI untuk app dan PHP_BINARY. Dipanggil lewat symlink
 * versi (`php/8.6/php`), jadi dirname "$0" = folder versi itu dan frankenphp di sebelahnya yang dijalankan.
 */
const PHP_WRAPPER = '#!/bin/sh\nexec "$(dirname "$0")/frankenphp" php-cli "$@"\n';

/** @param {RuntimeSpec} a */
const same = (a) => (/** @type {RuntimeSpec} */ b) => a.lang === b.lang && a.version === b.version;

/** @param {unknown} error */
function errorText(error) {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message;
}

/** @param {string} dir */
const listDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

/**
 * App yang release aktif atau release sebelumnya memakai runtime ini (release sebelumnya dibutuhkan rollback).
 * @param {PlatformPaths} paths
 * @param {RuntimeSpec} spec
 * @returns {RuntimeUser[]}
 */
export function runtimeUsers(paths, spec) {
  /** @type {RuntimeUser[]} */
  const users = [];
  for (const name of listAppNames(paths)) {
    const app = appPaths(paths, name);
    const state = readState(app, name);
    /** @type {[RuntimeUser["where"], import("./registry.js").ReleaseRef | null][]} */
    const refs = [
      ["aktif", state.current],
      ["sebelumnya", state.previous],
    ];
    for (const [where, ref] of refs) {
      if (ref === null) continue;
      const manifest = readManifestIn(path.join(app.releases, ref.release));
      const used = manifest === null ? null : runtimeOf(manifest);
      if (used !== null && same(spec)(used)) users.push({ app: name, where });
    }
  }
  return users;
}

/**
 * File yang menandai runtime terpasang. PHP: pembungkus php (dibuat setelah frankenphp lolos cek sha256).
 * @param {string} lang
 * @param {string} dir folder versi
 */
const binaryIn = (lang, dir) => (lang === "node" ? path.join(dir, "bin", "node") : path.join(dir, "php"));

/**
 * Tulis pembungkus php (755, milik root karena dijalankan root) di folder runtime PHP, atomik.
 * @param {string} dir
 */
function writePhpWrapper(dir) {
  const file = path.join(dir, "php");
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, PHP_WRAPPER, { mode: 0o755 });
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, file);
}

/**
 * Versi lengkap yang terpasang (target symlink versi, atau versi python3.x), null kalau belum. Go selalu null.
 * @param {RuntimeContext} ctx
 * @param {RuntimeSpec} spec
 * @returns {string | null}
 */
function installedFull(ctx, spec) {
  const { paths, sys } = ctx;
  if (spec.version === null) return null;
  if (spec.lang === "python") {
    const result = sys.run(`${paths.pythonPrefix}${spec.version}`, ["--version"]);
    const full = /^Python (\d+\.\d+\.\d+)/.exec(result.stdout.trim())?.[1] ?? null;
    return result.status === 0 && full?.startsWith(`${spec.version}.`) ? full : null;
  }
  const home = runtimeHome(paths, spec.lang, spec.version);
  if (!fs.existsSync(binaryIn(spec.lang, home))) return null;
  try {
    return path.basename(fs.readlinkSync(home));
  } catch {
    return spec.version; // folder biasa, bukan symlink
  }
}

/**
 * @param {RuntimeContext} ctx
 * @param {string} url
 * @param {number} timeoutMs
 */
async function request(ctx, url, timeoutMs) {
  /** @type {Response} */
  let res;
  try {
    res = await (ctx.fetch ?? fetch)(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new RuntimeError(`${url} tidak bisa diunduh: ${errorText(error)}`);
  }
  if (!res.ok || res.body === null) {
    await res.body?.cancel();
    throw new RuntimeError(`${url} tidak bisa diunduh (HTTP ${res.status})`);
  }
  return res;
}

/**
 * Unduh ke file sambil menghitung sha256 (tanpa menampung seluruh isi di memori).
 * @param {RuntimeContext} ctx
 * @param {string} url
 * @param {string} file
 * @returns {Promise<string>} sha256 hex
 */
async function download(ctx, url, file) {
  const res = await request(ctx, url, DOWNLOAD_TIMEOUT_MS);
  const hash = crypto.createHash("sha256");
  const tap = new Transform({
    transform(chunk, _encoding, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    const body = /** @type {import("node:stream/web").ReadableStream} */ (res.body);
    await pipeline(Readable.fromWeb(body), tap, fs.createWriteStream(file, { mode: 0o600 }));
  } catch (error) {
    throw new RuntimeError(`${url} gagal diunduh: ${errorText(error)}`);
  }
  return hash.digest("hex");
}

/**
 * Unduh ke <runtimes>/.download, cek sha256, siapkan isi di <dir>.tmp, lalu rename ke <dir>. Gagal di langkah
 * mana pun: unduhan dan <dir>.tmp dihapus, <dir> tidak dibuat. Isi unduhan baru disentuh setelah sha256 cocok.
 * @param {RuntimeContext} ctx
 * @param {{ url: string, sha256: string, what: string, dir: string, unpack: (file: string, tmp: string) => void }} job
 */
async function installVerified(ctx, job) {
  fs.mkdirSync(path.dirname(job.dir), { recursive: true, mode: 0o755 });
  const downloads = path.join(ctx.paths.runtimes, ".download");
  fs.mkdirSync(downloads, { recursive: true, mode: 0o700 });
  const file = path.join(downloads, path.basename(new URL(job.url).pathname));
  const tmp = `${job.dir}.tmp`;
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    ctx.sys.log(`Mengunduh ${job.what}: ${job.url}`);
    if ((await download(ctx, job.url, file)) !== job.sha256) {
      throw new RuntimeError(`checksum ${job.what} tidak cocok; tidak dipasang`);
    }
    fs.mkdirSync(tmp, { mode: 0o755 });
    job.unpack(file, tmp);
    fs.renameSync(tmp, job.dir);
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Pastikan patch terbaru Node mayor ini ada di <runtimes>/node/<full> (symlink mayor tidak disentuh).
 * @param {RuntimeContext} ctx
 * @param {string} major
 * @returns {Promise<string>} versi lengkap
 */
async function installNode(ctx, major) {
  const { paths, sys } = ctx;
  const shasums = `${NODE_DIST}/latest-v${major}.x/SHASUMS256.txt`;
  const text = await (await request(ctx, shasums, 60_000)).text();
  const line = new RegExp(`^([0-9a-f]{64})  node-v(${major}\\.\\d+\\.\\d+)-linux-x64\\.tar\\.gz$`);
  const match = text
    .split("\n")
    .map((l) => line.exec(l.trim()))
    .find((m) => m !== null);
  if (!match) throw new RuntimeError(`tarball Node ${major} linux-x64 tidak ada di ${shasums}`);
  const [, sha256 = "", full = ""] = match;
  const dir = path.join(paths.runtimes, "node", full);
  if (fs.existsSync(dir)) return full;
  await installVerified(ctx, {
    // Folder per versi, bukan latest-v<mayor>.x yang berpindah saat patch baru terbit.
    url: `${NODE_DIST}/v${full}/node-v${full}-linux-x64.tar.gz`,
    sha256,
    what: `Node ${full}`,
    dir,
    unpack: (file, tmp) => {
      const result = sys.run("tar", ["-xzf", file, "-C", tmp, "--strip-components=1", "--no-same-owner"]);
      if (result.status !== 0) throw new RuntimeError(`tarball Node ${full} gagal diekstrak: ${result.stderr.trim()}`);
      const version = sys.run(path.join(tmp, "bin", "node"), ["--version"]).stdout.trim();
      if (version !== `v${full}`) throw new RuntimeError(`bin/node Node ${full} menjawab "${version}"; tidak dipasang`);
    },
  });
  return full;
}

/**
 * Pastikan binary FrankenPHP untuk versi PHP ini ada di <runtimes>/php/<full>/frankenphp, dengan pembungkus php di
 * sebelahnya (symlink tidak disentuh). Folder yang sudah ada tapi belum punya pembungkus dilengkapi tanpa unduh ulang.
 * @param {RuntimeContext} ctx
 * @param {string} version mayor.minor
 * @returns {Promise<string>} versi lengkap
 */
async function installPhp(ctx, version) {
  const { paths, sys } = ctx;
  const build = (ctx.phpBuilds ?? PHP_BUILDS)[version];
  if (build === undefined) throw new RuntimeError(`tidak ada build FrankenPHP untuk PHP ${version}`);
  const dir = path.join(paths.runtimes, "php", build.full);
  if (fs.existsSync(dir)) {
    if (!fs.existsSync(path.join(dir, "php"))) writePhpWrapper(dir);
    return build.full;
  }
  await installVerified(ctx, {
    url: build.url,
    sha256: build.sha256,
    what: `PHP ${build.full}`,
    dir,
    unpack: (file, tmp) => {
      const bin = path.join(tmp, "frankenphp");
      fs.renameSync(file, bin);
      fs.chmodSync(bin, 0o755);
      writePhpWrapper(tmp);
      // Lewat pembungkus: yang dicek sekaligus jalur yang dipakai app (perintah "php" dan PHP_BINARY).
      const found = sys.run(path.join(tmp, "php"), ["-r", PHP_VERSION_CODE]).stdout.trim();
      if (found !== version) throw new RuntimeError(`binary PHP ${build.full} menjawab versi "${found}", bukan ${version}; tidak dipasang`);
    },
  });
  return build.full;
}

/**
 * Python dari apt: SYSTEM_PYTHON dari arsip Ubuntu, versi lain dari PPA Canonical (lihat runtime-sources.js).
 * @param {RuntimeContext} ctx
 * @param {string} version
 * @returns {string} versi lengkap
 */
function installPython(ctx, version) {
  const { sys } = ctx;
  try {
    if (version !== SYSTEM_PYTHON) must(sys.run, "add-apt-repository", ["-y", PYTHON_PPA]);
    must(sys.run, "apt-get", ["install", "-y", "-q", `python${version}`]);
  } catch (error) {
    throw new RuntimeError(`Python ${version} gagal dipasang: ${errorText(error)}`);
  }
  const full = installedFull(ctx, { lang: "python", version });
  if (full === null) throw new RuntimeError(`python${version} tidak bisa dijalankan setelah apt-get install`);
  return full;
}

/**
 * Arahkan <runtimes>/<bahasa>/<versi> ke folder versi lengkap secara atomik (symlink sementara + rename).
 * @param {PlatformPaths} paths
 * @param {RuntimeSpec} spec
 * @param {string} full
 */
function pointLink(paths, spec, full) {
  const link = runtimeHome(paths, spec.lang, /** @type {string} */ (spec.version));
  const tmp = `${link}.tmp-link`;
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(full, tmp);
  fs.renameSync(tmp, link);
}

/**
 * @param {PlatformPaths} paths
 * @param {RuntimeSpec} spec
 */
function record(paths, spec) {
  const { runtimes } = readSetup(paths);
  if (!runtimes.some(same(spec))) writeSetup(paths, [...runtimes, spec]);
}

/**
 * Pasang runtime lalu catat di setup.json. Yang sudah terpasang tidak diunduh ulang (patch baru: updateRuntime).
 * Versi harus ada di runtimes.txt hanya kalau belum terpasang.
 * @param {RuntimeContext} ctx
 * @param {RuntimeSpec} spec
 * @returns {Promise<{ full: string, already: boolean }>} go: full ""
 */
export async function addRuntime(ctx, spec) {
  const { paths } = ctx;
  if (spec.version === null) {
    const already = readSetup(paths).runtimes.some(same(spec));
    record(paths, spec);
    return { full: "", already };
  }
  const current = installedFull(ctx, spec);
  if (current !== null) {
    record(paths, spec);
    return { full: current, already: true };
  }
  checkSupported(spec);
  /** @type {string} */
  let full;
  if (spec.lang === "python") {
    full = installPython(ctx, spec.version);
  } else {
    full = spec.lang === "node" ? await installNode(ctx, spec.version) : await installPhp(ctx, spec.version);
    pointLink(paths, spec, full);
  }
  record(paths, spec);
  return { full, already: false };
}

/**
 * Pasang patch terbaru, pindahkan symlink, restart app pemakai (release aktif) satu per satu dengan health check.
 * Ada yang gagal: symlink dikembalikan dan app yang sudah di-restart di-restart lagi.
 * @param {RuntimeContext} ctx
 * @param {RuntimeSpec} spec
 * @returns {Promise<{ from: string, to: string, restarted: string[] }>}
 */
export async function updateRuntime(ctx, spec) {
  const { paths, sys } = ctx;
  if (spec.lang === "python") throw new RuntimeError("Python diperbarui lewat apt (sudo apt upgrade)");
  if (spec.version === null) throw new RuntimeError("Go tidak punya runtime di server; tidak ada yang diperbarui");
  const from = installedFull(ctx, spec);
  if (from === null) {
    throw new RuntimeError(`${runtimeLabel(spec)} belum terpasang. Pasang: sudo app runtime add ${spec.lang} ${spec.version}`);
  }
  const to = spec.lang === "node" ? await installNode(ctx, spec.version) : await installPhp(ctx, spec.version);
  if (to === from) return { from, to, restarted: [] };

  pointLink(paths, spec, to);
  const label = runtimeLabel({ lang: spec.lang, version: to });
  const apps = [...new Set(runtimeUsers(paths, spec).filter((u) => u.where === "aktif").map((u) => u.app))];
  /** @type {string[]} */
  const restarted = [];
  for (const name of apps) {
    try {
      await restartApp({ ...ctx, name });
      restarted.push(name);
    } catch (error) {
      sys.log(`✗ ${name} dengan ${label}: ${errorText(error)}`);
      pointLink(paths, spec, from);
      for (const again of [...restarted, name]) {
        try {
          await restartApp({ ...ctx, name: again });
        } catch (second) {
          sys.log(`✗ ${again} gagal di-restart lagi dengan ${from}: ${errorText(second)}`);
        }
      }
      throw new RuntimeError(`${label} gagal di app ${name}; dikembalikan ke ${from}`);
    }
  }

  // Simpan satu versi sebelumnya (kembali cukup dengan memindah symlink); yang lebih tua dihapus.
  const dir = path.join(paths.runtimes, spec.lang);
  for (const name of listDir(dir)) {
    if (!name.startsWith(`${spec.version}.`) || name === from || name === to) continue;
    if (fs.lstatSync(path.join(dir, name)).isSymbolicLink()) continue;
    fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
  return { from, to, restarted };
}

/**
 * Hapus runtime yang tidak dipakai release aktif maupun sebelumnya.
 * @param {RuntimeContext} ctx
 * @param {RuntimeSpec} spec
 */
export function removeRuntime(ctx, spec) {
  const { paths, sys } = ctx;
  const label = runtimeLabel(spec);
  if (spec.lang === "python" && spec.version === SYSTEM_PYTHON) throw new RuntimeError(`${label} bawaan Ubuntu tidak bisa dihapus`);
  const users = runtimeUsers(paths, spec);
  if (users.length > 0) {
    const active = users.filter((u) => u.where === "aktif");
    const previous = users.filter((u) => u.where === "sebelumnya" && !active.some((a) => a.app === u.app));
    throw new RuntimeError(`${label} masih dipakai: ${[...active, ...previous].map((u) => `${u.app} (${u.where})`).join(", ")}`);
  }
  const { runtimes } = readSetup(paths);
  const recorded = runtimes.some(same(spec));
  let removed = false;
  if (spec.lang === "node" || spec.lang === "php") {
    const dir = path.join(paths.runtimes, spec.lang);
    for (const name of listDir(dir)) {
      if (name !== spec.version && !name.startsWith(`${spec.version}.`)) continue;
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      removed = true;
    }
  } else if (spec.lang === "python" && installedFull(ctx, spec) !== null) {
    try {
      must(sys.run, "apt-get", ["remove", "-y", "-q", `python${spec.version}`]);
    } catch (error) {
      throw new RuntimeError(`${label} gagal dihapus: ${errorText(error)}`);
    }
    removed = true;
  }
  if (!recorded && !removed) throw new RuntimeError(`${label} tidak terpasang`);
  if (recorded) writeSetup(paths, runtimes.filter((r) => !same(spec)(r)));
}

/**
 * Runtime dari setup.json + symlink versi di /opt/runtimes, dengan versi lengkap dan app pemakainya.
 * @param {RuntimeContext} ctx
 * @returns {{ spec: RuntimeSpec, full: string | null, apps: string[] }[]}
 */
export function listRuntimes(ctx) {
  const { paths } = ctx;
  const specs = [...readSetup(paths).runtimes];
  /** @type {("node" | "php")[]} */
  const linked = ["node", "php"];
  for (const lang of linked) {
    for (const name of listDir(path.join(paths.runtimes, lang))) {
      if (name.includes(".tmp") || !fs.lstatSync(path.join(paths.runtimes, lang, name)).isSymbolicLink()) continue;
      /** @type {RuntimeSpec} */
      const spec = { lang, version: name };
      if (!specs.some(same(spec))) specs.push(spec);
    }
  }
  specs.sort(
    (a, b) =>
      LANG_ORDER.indexOf(a.lang) - LANG_ORDER.indexOf(b.lang) ||
      (a.version ?? "").localeCompare(b.version ?? "", "en", { numeric: true }),
  );
  return specs.map((spec) => {
    const users = runtimeUsers(paths, spec);
    const apps = [...new Set(users.map((u) => u.app))].map((app) =>
      users.some((u) => u.app === app && u.where === "aktif") ? app : `${app} (sebelumnya)`,
    );
    return { spec, full: installedFull(ctx, spec), apps };
  });
}

/**
 * Untuk install.sh: catat runtime yang diminta di setup.json, lalu pasang yang belum terpasang. Tidak pernah mencopot.
 * - setup.json ada → isinya + `given`;
 * - tidak ada, `given` diberikan → tepat `given` (boleh kosong: --runtime none);
 * - tidak ada, tanpa `given` → node:24 + python:3.12 (server lama / install.sh polos).
 * Entri lama (bukan dari `given`) yang belum terpasang dan sudah tidak ada di runtimes.txt hanya diberi peringatan,
 * supaya update platform yang mengganti daftar versi tidak membuat install.sh gagal terus.
 * @param {RuntimeContext} ctx
 * @param {RuntimeSpec[] | null} given
 * @returns {Promise<string[]>} label runtime yang baru dipasang
 */
export async function ensureRuntimes(ctx, given) {
  const { paths, sys } = ctx;
  const setup = readSetup(paths);
  /** @type {RuntimeSpec[]} */
  const wanted = setup.exists ? [...setup.runtimes] : given === null ? [...OLD_SERVER_RUNTIMES] : [];
  for (const spec of given ?? []) if (!wanted.some(same(spec))) wanted.push(spec);
  // Dicatat dulu: kalau pemasangan gagal (mis. jaringan), install.sh berikutnya mencoba lagi.
  writeSetup(paths, wanted);
  /** @type {string[]} */
  const installed = [];
  for (const spec of wanted) {
    if (spec.version === null || installedFull(ctx, spec) !== null) continue;
    if (!(given ?? []).some(same(spec))) {
      try {
        checkSupported(spec);
      } catch (error) {
        if (!(error instanceof RuntimeError)) throw error;
        sys.log(
          `! ${runtimeLabel(spec)} tercatat tapi tidak terpasang dan tidak didukung lagi; dilewati. ` +
            `Hapus: sudo app runtime remove ${spec.lang} ${spec.version}`,
        );
        continue;
      }
    }
    await addRuntime(ctx, spec);
    installed.push(runtimeLabel(spec));
  }
  return installed;
}
