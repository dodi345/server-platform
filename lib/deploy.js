// @ts-check
// Inti deploy: paket build (tar.gz dari GitHub Actions) → release baru → config Caddy + systemd
// → restart → health check. Gagal di tengah jalan = semua dikembalikan ke kondisi sebelumnya.
import fs from "node:fs";
import path from "node:path";
import { ensureAppDns, pruneAppDns } from "./dns.js";
import { missingEnv } from "./envfile.js";
import { DeployError } from "./errors.js";
import { conflicts, isService, ManifestError, parseManifest } from "./manifest.js";
import {
  appPaths,
  currentRelease,
  isRegistered,
  listAppNames,
  readActiveManifest,
  readManifestIn,
  readState,
  writeState,
} from "./registry.js";
import { renderCaddySite, renderFrankenphpConfig, renderSystemdDropIn } from "./render.js";
import { phpBinary, runtimeHome, runtimeLabel, runtimeOf, serviceArgv } from "./runtime.js";
import { must } from "./system.js";
import {
  applyWorkers,
  installedWorkers,
  restartWorkers,
  restoreWorkers,
  runRelease,
  snapshotWorkers,
  workerHealthy,
  workerUnit,
} from "./workers.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./registry.js").AppPaths} AppPaths */
/** @typedef {import("./manifest.js").Manifest} Manifest */

export const SHA_RE = /^[0-9a-f]{7,40}$/;
/** Release yang disimpan (selain current dan previous). */
export const KEEP_RELEASES = 3;
/** Folder milik platform di dalam release (config yang dibuat saat deploy). */
const PLATFORM_DIR = ".server-platform";

export { DeployError };

/**
 * @typedef {object} DeployOptions
 * @property {PlatformPaths} paths
 * @property {System} sys
 * @property {number} [healthTimeoutMs] batas tunggu health check (default 60 detik)
 * @property {number} [stableMs] jeda cek ulang setelah sehat (default 5 detik)
 * @property {number} [releaseTimeoutSec] batas waktu perintah release (default 600 detik)
 * @property {number} [workerStableMs] jeda cek ulang worker setelah start (default 10 detik)
 * @property {(apiToken: string) => import("./cloudflare.js").CloudflareClient} [cloudflare] klien Cloudflare (diganti di test)
 */

/**
 * Nama folder release: waktu UTC + sha, sehingga urutan nama = urutan waktu.
 * @param {Date} date
 * @param {string} sha
 */
export function releaseName(date, sha) {
  const stamp = date.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `${stamp}-${sha.slice(0, 12)}`;
}

/**
 * @template T
 * @param {string} file
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withLock(file, fn) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      try {
        return await fn();
      } finally {
        fs.rmSync(file, { force: true });
      }
    } catch (error) {
      if (!(error instanceof Error) || /** @type {NodeJS.ErrnoException} */ (error).code !== "EEXIST") {
        throw error;
      }
      const pid = Number(fs.readFileSync(file, "utf8"));
      if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) {
        throw new DeployError("deploy lain untuk app ini sedang berjalan; coba lagi nanti");
      }
      fs.rmSync(file, { force: true }); // sisa proses yang sudah mati
    }
  }
  throw new DeployError("tidak bisa mengambil kunci deploy");
}

/** @param {number} pid */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** @param {string} file */
function readOrNull(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * @param {string} file
 * @param {string | null} content null = hapus
 */
function writeOrRemove(file, content) {
  if (content === null) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

/**
 * Ganti symlink current secara atomik (null = hapus).
 * @param {AppPaths} app
 * @param {string | null} release
 */
function pointCurrent(app, release) {
  if (release === null) {
    fs.rmSync(app.current, { force: true });
    return;
  }
  const tmp = `${app.current}.tmp`;
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(path.join("releases", release), tmp);
  fs.renameSync(tmp, app.current);
}

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 */
function activeManifestsOfOthers(paths, name) {
  /** @type {Manifest[]} */
  const result = [];
  for (const other of listAppNames(paths)) {
    if (other === name) continue;
    const manifest = readActiveManifest(paths, other);
    if (manifest !== null) result.push(manifest);
  }
  return result;
}

/**
 * Siapkan release di folder sementara: cek manifest, bentrok, env, versi Node/Python, folder shared.
 * @param {DeployOptions & { name: string, app: AppPaths, dir: string }} ctx
 * @returns {Manifest}
 */
function prepareRelease(ctx) {
  const { paths, sys, name, app, dir } = ctx;
  let manifest;
  try {
    manifest = parseManifest(JSON.parse(fs.readFileSync(path.join(dir, "deploy.json"), "utf8")));
  } catch (error) {
    if (error instanceof ManifestError) throw new DeployError(error.message);
    throw new DeployError("deploy.json tidak ada atau bukan JSON valid di paket");
  }
  if (manifest.name !== name) {
    throw new DeployError(`deploy.json berisi name "${manifest.name}", padahal key deploy ini untuk app "${name}"`);
  }
  const clash = conflicts(manifest, activeManifestsOfOthers(paths, name));
  if (clash.length > 0) throw new DeployError(`bentrok dengan app lain:\n  - ${clash.join("\n  - ")}`);

  if (isService(manifest)) {
    if (fs.existsSync(path.join(dir, PLATFORM_DIR)) || isLink(path.join(dir, PLATFORM_DIR))) {
      throw new DeployError(`"${PLATFORM_DIR}" dipakai platform, tidak boleh ada di paket`);
    }
    /** @type {[string, string[]][]} */
    const commands = [
      ...(manifest.start === null ? [] : [/** @type {[string, string[]]} */ (["start", manifest.start])]),
      ...manifest.workers.map((w) => /** @type {[string, string[]]} */ ([`workers.${w.name}`, w.start])),
      ...(manifest.release === null ? [] : [/** @type {[string, string[]]} */ (["release", manifest.release])]),
    ];
    for (const [label, command] of commands) {
      const problem = entryProblem(dir, manifest, command, label, app.user);
      if (problem !== null) throw new DeployError(problem);
    }
    if (manifest.type === "php") {
      if (manifest.root !== null && !fs.existsSync(path.join(dir, manifest.root, "index.php"))) {
        throw new DeployError(`tidak ada ${manifest.root}/index.php di paket`);
      }
      if (manifest.php_ini !== null && !fs.statSync(path.join(dir, manifest.php_ini), { throwIfNoEntry: false })?.isDirectory()) {
        throw new DeployError(`php_ini "${manifest.php_ini}" tidak ada di paket (harus folder)`);
      }
    }
    const envText = readOrNull(app.env) ?? "";
    const missing = missingEnv(envText, manifest.required_env);
    if (missing.length > 0) {
      throw new DeployError(`env belum diisi: ${missing.join(", ")} (sudo app env ${name})`);
    }
    checkRuntime(paths, sys, manifest);
    if (manifest.type === "php" && manifest.root !== null) {
      const folder = path.join(dir, PLATFORM_DIR);
      fs.mkdirSync(folder, { mode: 0o755 });
      const config = path.join(folder, "frankenphp.caddy");
      fs.writeFileSync(config, renderFrankenphpConfig(manifest, app.current));
      fs.chmodSync(config, 0o644);
    }
    for (const shared of manifest.shared) {
      const inRelease = path.join(dir, shared);
      if (fs.existsSync(inRelease)) {
        throw new DeployError(`folder "${shared}" ada di paket, padahal itu folder shared (data)`);
      }
      const target = path.join(app.shared, shared);
      if (!fs.existsSync(target)) {
        fs.mkdirSync(target, { recursive: true });
        must(sys.run, "chown", [`${app.user}:${app.user}`, target]);
        fs.chmodSync(target, 0o750);
      }
      fs.symlinkSync(path.join("..", "..", "shared", shared), inRelease);
    }
  } else {
    checkStaticSymlinks(dir);
    const root = manifest.root === "." ? dir : path.join(dir, manifest.root);
    if (!fs.existsSync(path.join(root, "index.html"))) {
      throw new DeployError(`tidak ada ${manifest.root}/index.html di paket`);
    }
  }
  return manifest;
}

/**
 * Situs statis: setiap symlink di paket harus menunjuk ke dalam release. Caddy file_server mengikuti
 * symlink, jadi symlink ke luar bisa menyajikan file apa pun yang bisa dibaca user caddy (mis.
 * private key TLS semua domain). Dicek dengan path asli (realpath), karena symlink berantai bisa
 * keluar lewat ".." walau teks path-nya terlihat di dalam. Pakai realpath native (libc), bukan
 * fs.realpathSync versi JS yang menormalkan ".." di target symlink secara tekstual. Symlink rusak
 * juga ditolak.
 * @param {string} dir folder release (belum aktif)
 */
function checkStaticSymlinks(dir) {
  const root = fs.realpathSync.native(dir);
  /** @type {string[]} */
  const bad = [];
  /** @param {string} rel */
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const relPath = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        let target = null;
        try {
          target = fs.realpathSync.native(path.join(dir, relPath));
        } catch {
          target = null;
        }
        if (target === null || (target !== root && !target.startsWith(`${root}${path.sep}`))) bad.push(relPath);
      } else if (entry.isDirectory()) {
        walk(relPath);
      }
    }
  };
  walk("");
  if (bad.length > 0) {
    const shown = bad.slice(0, 10).join("\n  - ");
    throw new DeployError(`symlink ke luar paket (atau rusak) tidak diizinkan di situs statis:\n  - ${shown}`);
  }
}

/** @param {string} file */
function isLink(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

/**
 * Cek file yang dijalankan perintah (start, worker, release). `label` dipakai di pesan:
 * "start", "workers.<nama>", atau "release". Mengembalikan pesan masalah, null = lolos.
 * @param {string} dir folder release (belum aktif)
 * @param {import("./manifest.js").ServiceManifest} manifest
 * @param {string[]} command
 * @param {string} label
 * @param {string} user user app (app-<nama>) yang menjalankan perintah
 * @returns {string | null}
 */
function entryProblem(dir, manifest, command, label, user) {
  if (manifest.type === "binary") {
    const file = command[0] ?? "";
    const stat = fs.statSync(path.join(dir, file), { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      return `file ${label} "${file}" tidak bisa dijalankan (bukan file executable di paket)`;
    }
    const root = fs.realpathSync.native(dir);
    const real = fs.realpathSync.native(path.join(dir, file));
    if (!real.startsWith(`${root}${path.sep}`)) return `file ${label} "${file}" menunjuk ke luar paket`;
    // Release milik root:root (chown -R saat deploy), jadi user app hanya mendapat izin "lainnya". Skrip #! juga
    // dibaca interpreternya, jadi butuh r selain x.
    const mode = stat.mode & 0o777;
    const script = startsWithShebang(real);
    const need = script ? 0o005 : 0o001;
    if ((mode & need) !== need) {
      const rule = script ? "skrip #! harus bisa dibaca dan dijalankan" : "file harus bisa dijalankan";
      return (
        `file ${label} "${file}" tidak bisa dijalankan user ${user} (izin ${mode.toString(8).padStart(3, "0")}): ` +
        `release milik root, jadi ${rule} semua user; tambahkan "chmod 755 ${file}" di build`
      );
    }
    return null;
  }
  const entry = command[1] ?? "";
  // python -m <modul>: modul dicari Python di vendor/ dan folder release, tidak dicek di sini.
  if (manifest.type === "python" && entry === "-m") return null;
  if (!fs.existsSync(path.join(dir, entry))) {
    return `file ${label} "${entry}" tidak ada di paket (cek "package" di deploy.json)`;
  }
  return null;
}

/** @param {string} file */
function startsWithShebang(file) {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(2);
    return fs.readSync(fd, head, 0, 2, 0) === 2 && head.toString("latin1") === "#!";
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Versi runtime di server harus sama dengan deploy.json (Node: mayor; PHP dan Python: mayor.minor,
 * karena wheel di vendor/ dibangun untuk satu versi Python). App binary tidak butuh runtime.
 * @param {PlatformPaths} paths
 * @param {System} sys
 * @param {import("./manifest.js").ServiceManifest} manifest
 */
function checkRuntime(paths, sys, manifest) {
  const spec = runtimeOf(manifest);
  if (spec === null || spec.version === null) return;
  const home = runtimeHome(paths, spec.lang, spec.version);
  /** @type {string} */
  let found = "";
  if (spec.lang === "node") {
    const version = sys.run(`${home}/bin/node`, ["--version"]).stdout.trim();
    found = /^v(\d+)\./.exec(version)?.[1] ?? "";
  } else if (spec.lang === "php") {
    // Lewat pembungkus php yang dipakai ExecStart/worker/release dan PHP_BINARY: tanpa pembungkus = belum terpasang.
    found = sys.run(phpBinary(paths, spec.version), ["-r", 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;']).stdout.trim();
  } else {
    const version = sys.run(`${paths.pythonPrefix}${spec.version}`, ["--version"]).stdout.trim();
    found = /^Python (\d+\.\d+)\./.exec(version)?.[1] ?? "";
  }
  if (found !== spec.version) {
    throw new DeployError(`server belum punya ${runtimeLabel(spec)}. Jalankan: sudo app runtime add ${spec.lang} ${spec.version}`);
  }
}

/**
 * Tunggu aplikasi menjawab health check, lalu pastikan masih hidup beberapa detik kemudian
 * (menangkap error yang datang belakangan, mis. 409 dari Telegram).
 * @param {DeployOptions & { app: AppPaths }} ctx
 * @param {import("./manifest.js").ServiceManifest} manifest
 */
async function waitHealthy(ctx, manifest) {
  const { sys, app } = ctx;
  const url = `http://127.0.0.1:${manifest.port}${manifest.health}`;
  const timeoutMs = ctx.healthTimeoutMs ?? 60_000;
  const deadline = sys.now().getTime() + timeoutMs;
  const ok = (/** @type {number} */ status) => status >= 200 && status < 400;
  const active = () => sys.run("systemctl", ["is-active", app.unit]).stdout.trim();
  // Restart otomatis oleh systemd = proses crash (systemd menahan state "activating" di antaranya).
  const restarts = () => Number(sys.run("systemctl", ["show", "-p", "NRestarts", "--value", app.unit]).stdout.trim()) || 0;

  while (sys.now().getTime() < deadline) {
    if (active() === "failed" || restarts() > 0) throw new DeployError(`${app.unit} crash saat start`);
    if (ok(await sys.httpStatus(url, 3_000))) {
      await sys.sleep(ctx.stableMs ?? 5_000);
      if (active() !== "active" || restarts() > 0) throw new DeployError(`${app.unit} berhenti setelah sempat sehat`);
      if (!ok(await sys.httpStatus(url, 3_000))) throw new DeployError(`${url} berhenti menjawab`);
      sys.log(`[deploy] sehat: ${url}`);
      return;
    }
    await sys.sleep(1_000);
  }
  throw new DeployError(`${url} tidak menjawab dalam ${Math.round(timeoutMs / 1000)} detik`);
}

/**
 * Tulis config Caddy app, validasi seluruh config, lalu reload Caddy tanpa downtime.
 * @param {DeployOptions & { app: AppPaths }} ctx
 * @param {Manifest} manifest
 */
function applyCaddy(ctx, manifest) {
  const { paths, sys, app } = ctx;
  writeOrRemove(app.site, renderCaddySite(manifest, app.current));
  must(sys.run, "caddy", ["validate", "--config", paths.caddyfile, "--adapter", "caddyfile"]);
  must(sys.run, "systemctl", ["reload", "caddy"]);
}

/**
 * Jadikan release aktif: symlink current, systemd (node/python), health check, Caddy.
 * @param {DeployOptions & { app: AppPaths, name: string }} ctx
 * @param {Manifest} manifest
 * @param {string} release
 */
async function activate(ctx, manifest, release) {
  const { paths, sys, app } = ctx;
  pointCurrent(app, release);
  if (isService(manifest)) {
    writeOrRemove(app.dropIn, renderSystemdDropIn(manifest, serviceArgv(paths, app.current, manifest), app, paths));
    must(sys.run, "systemctl", ["daemon-reload"]);
    must(sys.run, "systemctl", ["enable", "--quiet", app.unit]);
    sys.log(`[deploy] restart ${app.unit}`);
    // Batas start systemd (5x/5 menit) dari crash sebelumnya tidak boleh memblokir versi ini.
    sys.run("systemctl", ["reset-failed", app.unit]);
    must(sys.run, "systemctl", ["restart", app.unit]);
    await waitHealthy(ctx, manifest);
  } else {
    // Situs statis tidak punya service; kalau sebelumnya app node/python, matikan service-nya.
    if (fs.existsSync(app.dropIn)) {
      sys.run("systemctl", ["disable", "--now", "--quiet", app.unit]);
      writeOrRemove(app.dropIn, null);
      must(sys.run, "systemctl", ["daemon-reload"]);
    }
  }
  applyCaddy(ctx, manifest);
  await applyWorkers(ctx, manifest);
}

/**
 * @typedef {object} Snapshot
 * @property {string | null} release
 * @property {Manifest | null} manifest
 * @property {string | null} dropIn
 * @property {Record<string, string>} workers isi drop-in per worker
 * @property {string | null} site
 */

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {AppPaths} app
 * @returns {Snapshot}
 */
function snapshot(paths, name, app) {
  const release = currentRelease(app);
  return {
    release,
    manifest: release === null ? null : readManifestIn(path.join(app.releases, release)),
    dropIn: readOrNull(app.dropIn),
    workers: snapshotWorkers(paths, name),
    site: readOrNull(app.site),
  };
}

/**
 * Kembalikan kondisi sebelum activate(). Error di sini hanya dicatat, supaya error aslinya
 * tetap yang dilaporkan.
 * @param {DeployOptions & { app: AppPaths, name: string }} ctx
 * @param {Snapshot} before
 */
async function restore(ctx, before) {
  const { sys, app, paths, name } = ctx;
  const attempt = async (/** @type {string} */ label, /** @type {() => unknown} */ fn) => {
    try {
      await fn();
    } catch (error) {
      sys.log(`[deploy] pemulihan (${label}) gagal: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  if (isService(before.manifest) || fs.existsSync(app.dropIn)) {
    sys.log(`[deploy] log terakhir ${app.unit}:`);
    const logs = sys.run("journalctl", ["-u", app.unit, "-n", "40", "--no-pager", "-o", "cat"]);
    if (logs.stdout.trim()) sys.log(logs.stdout.trimEnd());
  }
  await attempt("current", () => pointCurrent(app, before.release));
  await attempt("systemd", () => {
    writeOrRemove(app.dropIn, before.dropIn);
    must(sys.run, "systemctl", ["daemon-reload"]);
    if (before.dropIn !== null && before.release !== null) {
      sys.run("systemctl", ["reset-failed", app.unit]);
      must(sys.run, "systemctl", ["restart", app.unit]);
    } else {
      sys.run("systemctl", ["disable", "--now", "--quiet", app.unit]);
    }
  });
  // Worker: log yang gagal dicetak dulu (sebelum drop-in-nya diganti), lalu daftar lama dikembalikan.
  for (const worker of installedWorkers(paths, name)) {
    const unit = workerUnit(name, worker);
    if (workerHealthy(sys, unit)) continue;
    sys.log(`[deploy] log terakhir ${unit}:`);
    const logs = sys.run("journalctl", ["-u", unit, "-n", "40", "--no-pager", "-o", "cat"]);
    if (logs.stdout.trim()) sys.log(logs.stdout.trimEnd());
  }
  await attempt("worker", () => restoreWorkers(ctx, name, before.workers, before.release !== null));
  await attempt("caddy", () => {
    writeOrRemove(app.site, before.site);
    must(sys.run, "caddy", ["validate", "--config", paths.caddyfile, "--adapter", "caddyfile"]);
    must(sys.run, "systemctl", ["reload", "caddy"]);
  });
  sys.log(before.release === null ? "[deploy] dikembalikan: app tidak aktif (deploy pertama gagal)" : `[deploy] dikembalikan ke release ${before.release}`);
}

/**
 * Hapus release lama; current, previous, dan KEEP_RELEASES terbaru tetap ada.
 * @param {AppPaths} app
 * @param {string[]} protect
 */
function pruneReleases(app, protect) {
  const releases = fs
    .readdirSync(app.releases)
    .filter((entry) => !entry.endsWith(".tmp"))
    .sort();
  const keep = new Set([...releases.slice(-KEEP_RELEASES), ...protect]);
  for (const entry of releases) {
    if (!keep.has(entry)) fs.rmSync(path.join(app.releases, entry), { recursive: true, force: true });
  }
}

/**
 * Deploy paket build untuk app terdaftar.
 * @param {DeployOptions & { name: string, sha: string, archive: string, repository?: string }} opts
 */
export async function deploy(opts) {
  const { paths, sys, name, sha, archive } = opts;
  if (!isRegistered(paths, name)) throw new DeployError(`app "${name}" belum terdaftar (sudo app register ${name})`);
  if (!SHA_RE.test(sha)) throw new DeployError("commit sha tidak valid");
  const app = appPaths(paths, name);
  const ctx = { ...opts, app };

  return withLock(app.lock, async () => {
    fs.mkdirSync(app.releases, { recursive: true });
    const release = releaseName(sys.now(), sha);
    const dir = path.join(app.releases, release);
    const tmp = `${dir}.tmp`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp);
    /** @type {Manifest} */
    let manifest;
    try {
      must(sys.run, "tar", ["-xzf", archive, "-C", tmp, "--no-same-owner", "--no-same-permissions"]);
      manifest = prepareRelease({ ...ctx, dir: tmp });
      // DNS sebelum app disentuh: bentrok = deploy ditolak; Cloudflare bermasalah = peringatan saja.
      await ensureAppDns(ctx, name, manifest.domains);
      must(sys.run, "chown", ["-R", "-h", "root:root", tmp]);
      fs.renameSync(tmp, dir);
    } catch (error) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw error;
    }
    sys.log(`[deploy] ${name}: release ${release} (${manifest.type}, ${manifest.domains.join(", ")})`);

    const state = readState(app, name);
    const ref = { release, sha, at: sys.now().toISOString(), ...(opts.repository ? { repository: opts.repository } : {}) };
    // Perintah release (mis. migrasi) jalan di folder release baru sebelum versi lama disentuh.
    try {
      runRelease(ctx, manifest, dir);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sys.log(`[deploy] GAGAL: ${message}`);
      fs.rmSync(dir, { recursive: true, force: true });
      writeState(app, { ...state, history: [...state.history, { ...ref, result: "failed", error: message.slice(0, 300) }] });
      throw error instanceof DeployError ? error : new DeployError(message);
    }
    const before = snapshot(paths, name, app);
    try {
      await activate(ctx, manifest, release);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sys.log(`[deploy] GAGAL: ${message}`);
      await restore(ctx, before);
      fs.rmSync(dir, { recursive: true, force: true });
      writeState(app, { ...state, history: [...state.history, { ...ref, result: "failed", error: message.slice(0, 300) }] });
      throw error instanceof DeployError ? error : new DeployError(message);
    }

    writeState(app, {
      name,
      current: ref,
      previous: before.release === null ? state.previous : state.current,
      history: [...state.history, { ...ref, result: "ok" }],
    });
    await pruneAppDns(ctx, name, manifest.domains);
    const after = readState(app, name);
    pruneReleases(app, [release, after.previous?.release ?? ""].filter(Boolean));
    sys.log(`[deploy] ${name} ${sha.slice(0, 7)} aktif ✅`);
  });
}

/**
 * Restart app aktif lalu tunggu sehat (setelah env diubah). Situs statis: cukup reload Caddy.
 * @param {DeployOptions & { name: string }} opts
 */
export async function restartApp(opts) {
  const { paths, sys, name } = opts;
  if (!isRegistered(paths, name)) throw new DeployError(`app "${name}" belum terdaftar`);
  const app = appPaths(paths, name);
  const manifest = readActiveManifest(paths, name);
  if (manifest === null) throw new DeployError(`app "${name}" belum pernah di-deploy`);
  if (manifest.type === "static") {
    must(sys.run, "systemctl", ["reload", "caddy"]);
    return;
  }
  sys.run("systemctl", ["reset-failed", app.unit]);
  must(sys.run, "systemctl", ["restart", app.unit]);
  await waitHealthy({ ...opts, app }, manifest);
  await restartWorkers(opts, manifest);
}

/**
 * Kembali ke release sebelumnya (state.previous).
 * @param {DeployOptions & { name: string }} opts
 */
export async function rollback(opts) {
  const { paths, sys, name } = opts;
  if (!isRegistered(paths, name)) throw new DeployError(`app "${name}" belum terdaftar`);
  const app = appPaths(paths, name);
  const ctx = { ...opts, app };
  return withLock(app.lock, async () => {
    const state = readState(app, name);
    const target = state.previous;
    if (target === null || !fs.existsSync(path.join(app.releases, target.release))) {
      throw new DeployError("tidak ada release sebelumnya untuk rollback");
    }
    const manifest = readManifestIn(path.join(app.releases, target.release));
    if (manifest === null) throw new DeployError(`deploy.json release ${target.release} rusak`);
    const current = readActiveManifest(paths, name);
    const before = snapshot(paths, name, app);
    try {
      await activate(ctx, manifest, target.release);
    } catch (error) {
      await restore(ctx, before);
      throw error instanceof DeployError ? error : new DeployError(String(error));
    }
    const ref = { ...target, at: sys.now().toISOString() };
    writeState(app, {
      name,
      current: ref,
      previous: state.current,
      history: [...state.history, { ...ref, result: "rollback" }],
    });
    sys.log(`[rollback] ${name} kembali ke ${target.release} ✅`);
    // Rollback tidak memanggil Cloudflare (juga dipakai panel lewat agent); cukup beri saran.
    const back = manifest.domains.filter((d) => !(current?.domains ?? []).includes(d));
    if (back.length > 0 && fs.existsSync(paths.dnsConfig)) {
      sys.log(`[dns] domain ${back.join(", ")} kembali dipakai; jalankan sudo app dns-sync ${name} kalau record-nya sudah terhapus`);
    }
  });
}
