// @ts-check
// Proses pendamping (workers) app dan perintah release. Tiap worker = satu unit systemd dari template
// app-worker@.service, instance "<app>:<worker>", dengan drop-in 10-deploy.conf buatan platform.
import fs from "node:fs";
import path from "node:path";
import { DeployError } from "./errors.js";
import { isService } from "./manifest.js";
import { appPaths, readActiveManifest } from "./registry.js";
import { renderWorkerDropIn } from "./render.js";
import { phpBinary, resolveCommand } from "./runtime.js";
import { must } from "./system.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./manifest.js").Manifest} Manifest */

/**
 * @typedef {object} WorkerContext
 * @property {PlatformPaths} paths
 * @property {System} sys
 * @property {string} name nama app
 * @property {number} [workerStableMs] jeda sebelum worker dicek ulang (default 10 detik)
 * @property {number} [releaseTimeoutSec] batas waktu perintah release (default 600 detik)
 */

/**
 * @param {string} name
 * @param {string} worker
 */
export function workerUnit(name, worker) {
  return `app-worker@${name}:${worker}.service`;
}

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {string} worker
 */
export function workerDropIn(paths, name, worker) {
  return path.join(workerDropInDir(paths, name, worker), "10-deploy.conf");
}

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {string} worker
 */
function workerDropInDir(paths, name, worker) {
  return path.join(paths.systemdDir, `${workerUnit(name, worker)}.d`);
}

/**
 * Nama worker yang drop-in-nya terpasang, urut.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {string[]}
 */
export function installedWorkers(paths, name) {
  if (!fs.existsSync(paths.systemdDir)) return [];
  const prefix = `app-worker@${name}:`;
  const suffix = ".service.d";
  return fs
    .readdirSync(paths.systemdDir)
    .filter((entry) => entry.startsWith(prefix) && entry.endsWith(suffix))
    .map((entry) => entry.slice(prefix.length, -suffix.length))
    .filter((worker) => worker !== "")
    .sort();
}

/**
 * Isi drop-in per worker (untuk dikembalikan kalau deploy gagal).
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {Record<string, string>}
 */
export function snapshotWorkers(paths, name) {
  /** @type {Record<string, string>} */
  const saved = {};
  for (const worker of installedWorkers(paths, name)) {
    try {
      saved[worker] = fs.readFileSync(workerDropIn(paths, name, worker), "utf8");
    } catch {
      // folder tanpa 10-deploy.conf: tidak ada yang perlu dikembalikan
    }
  }
  return saved;
}

/**
 * @param {WorkerContext} ctx
 * @param {string} worker
 */
function removeWorker(ctx, worker) {
  ctx.sys.run("systemctl", ["disable", "--now", "--quiet", workerUnit(ctx.name, worker)]);
  fs.rmSync(workerDropInDir(ctx.paths, ctx.name, worker), { recursive: true, force: true });
}

/**
 * Pasang worker sesuai manifest: tulis drop-in, buang worker yang sudah tidak ada, restart, lalu
 * pastikan semuanya bertahan hidup. Manifest null atau static = semua worker dihapus.
 * @param {WorkerContext} ctx
 * @param {Manifest | null} manifest
 */
export async function applyWorkers(ctx, manifest) {
  const { paths, sys, name } = ctx;
  const app = appPaths(paths, name);
  const wanted = manifest !== null && isService(manifest) ? manifest.workers : [];
  const keep = new Set(wanted.map((w) => w.name));
  const removed = installedWorkers(paths, name).filter((w) => !keep.has(w));
  for (const worker of removed) removeWorker(ctx, worker);
  if (manifest !== null && isService(manifest)) {
    for (const worker of wanted) {
      const file = workerDropIn(paths, name, worker.name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, renderWorkerDropIn(manifest, worker, resolveCommand(paths, app.current, manifest, worker.start), app, paths));
    }
  }
  if (wanted.length === 0 && removed.length === 0) return;
  must(sys.run, "systemctl", ["daemon-reload"]);
  for (const worker of wanted) {
    const unit = workerUnit(name, worker.name);
    must(sys.run, "systemctl", ["enable", "--quiet", unit]);
    sys.run("systemctl", ["reset-failed", unit]);
    sys.log(`[deploy] restart ${unit}`);
    must(sys.run, "systemctl", ["restart", unit]);
  }
  await waitWorkersStable(ctx, name, wanted.map((w) => w.name));
}

/**
 * Worker harus masih hidup dan tidak restart sendiri sesudah jeda singkat.
 * @param {WorkerContext} ctx
 * @param {string} name
 * @param {string[]} workers
 */
export async function waitWorkersStable(ctx, name, workers) {
  if (workers.length === 0) return;
  const { sys } = ctx;
  await sys.sleep(ctx.workerStableMs ?? 10_000);
  for (const worker of workers) {
    const unit = workerUnit(name, worker);
    if (!workerHealthy(sys, unit)) {
      throw new DeployError(`worker ${worker} berhenti setelah start (sudo app logs ${name} --worker ${worker})`);
    }
  }
}

/**
 * @param {System} sys
 * @param {string} unit
 */
export function workerHealthy(sys, unit) {
  const active = sys.run("systemctl", ["is-active", unit]).stdout.trim();
  const restarts = Number(sys.run("systemctl", ["show", "-p", "NRestarts", "--value", unit]).stdout.trim()) || 0;
  return active === "active" && restarts === 0;
}

/**
 * Kembalikan drop-in worker persis seperti `saved` (yang lain dihapus), lalu restart kalau `start`.
 * @param {WorkerContext} ctx
 * @param {string} name
 * @param {Record<string, string>} saved
 * @param {boolean} start
 */
export async function restoreWorkers(ctx, name, saved, start) {
  const { paths, sys } = ctx;
  const present = installedWorkers(paths, name);
  if (present.length === 0 && Object.keys(saved).length === 0) return;
  for (const worker of present) {
    if (!(worker in saved)) removeWorker(ctx, worker);
  }
  for (const [worker, content] of Object.entries(saved)) {
    const file = workerDropIn(paths, name, worker);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  must(sys.run, "systemctl", ["daemon-reload"]);
  if (!start) return;
  for (const worker of Object.keys(saved)) {
    const unit = workerUnit(name, worker);
    sys.run("systemctl", ["enable", "--quiet", unit]);
    sys.run("systemctl", ["reset-failed", unit]);
    must(sys.run, "systemctl", ["restart", unit]);
  }
}

/**
 * Hentikan semua worker terpasang; error di worker pertama yang gagal dihentikan (sisanya tidak dicoba).
 * @param {System} sys
 * @param {PlatformPaths} paths
 * @param {string} name
 */
export function stopWorkers(sys, paths, name) {
  for (const worker of installedWorkers(paths, name)) must(sys.run, "systemctl", ["stop", workerUnit(name, worker)]);
}

/**
 * Nyalakan semua worker terpasang (yang gagal tidak menghentikan yang lain).
 * @param {System} sys
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {string[]} nama worker yang gagal dinyalakan
 */
export function startWorkers(sys, paths, name) {
  return installedWorkers(paths, name).filter((worker) => sys.run("systemctl", ["start", workerUnit(name, worker)]).status !== 0);
}

/**
 * Restart semua worker manifest (setelah env diubah) lalu tunggu stabil.
 * @param {WorkerContext} ctx
 * @param {Manifest} manifest
 */
export async function restartWorkers(ctx, manifest) {
  if (!isService(manifest)) return;
  for (const worker of manifest.workers) {
    const unit = workerUnit(ctx.name, worker.name);
    ctx.sys.run("systemctl", ["reset-failed", unit]);
    must(ctx.sys.run, "systemctl", ["restart", unit]);
  }
  await waitWorkersStable(ctx, ctx.name, manifest.workers.map((w) => w.name));
}

/**
 * Argumen systemd-run untuk menjalankan perintah seperti service app: user app-<nama>, env dari
 * shared/.env (dibaca systemd, bukan oleh user), folder kerja = workDir.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {Manifest | null} manifest
 * @param {string} workDir
 * @param {string[]} command
 * @param {{ tty: boolean, timeoutSec?: number, exec?: boolean }} opts exec: perintah ketikan `app exec` (lib/runtime.js resolveCommand)
 * @returns {string[]}
 */
export function appRunArgs(paths, name, manifest, workDir, command, opts) {
  const app = appPaths(paths, name);
  const python = manifest?.type === "python" ? manifest : null;
  const php = manifest?.type === "php" ? manifest : null;
  // "node"/"python"/"php" dipetakan ke runtime versi app (python: dependency dari vendor/ seperti service-nya).
  const [bin, ...args] =
    manifest !== null && isService(manifest)
      ? resolveCommand(paths, workDir, manifest, command, { exec: opts.exec })
      : [command[0] === "node" ? paths.nodeBin : /** @type {string} */ (command[0]), ...command.slice(1)];
  return [
    "--quiet",
    "--wait",
    "--collect",
    opts.tty ? "--pty" : "--pipe",
    `--uid=${app.user}`,
    `--gid=${app.user}`,
    "--property",
    `EnvironmentFile=${app.env}`,
    "--property",
    `WorkingDirectory=${workDir}`,
    ...(opts.timeoutSec === undefined ? [] : ["--property", `RuntimeMaxSec=${opts.timeoutSec}`]),
    "--setenv=NODE_ENV=production",
    ...(python !== null ? ["--setenv=PYTHONPATH=vendor", "--setenv=PYTHONDONTWRITEBYTECODE=1"] : []),
    ...(php !== null ? [`--setenv=PHP_BINARY=${phpBinary(paths, php.php)}`] : []),
    ...(php?.php_ini ? [`--setenv=PHP_INI_SCAN_DIR=:${workDir}/${php.php_ini}`] : []),
    "--",
    bin,
    ...args,
  ];
}

/**
 * Jalankan perintah release di folder release baru (belum aktif), sebagai user app. Gagal = deploy batal.
 * @param {WorkerContext} ctx
 * @param {Manifest} manifest
 * @param {string} releaseDir
 */
export function runRelease(ctx, manifest, releaseDir) {
  if (!isService(manifest) || manifest.release === null) return;
  const { paths, sys, name } = ctx;
  sys.log(`[release] $ ${manifest.release.join(" ")}`);
  const result = sys.run(
    "systemd-run",
    appRunArgs(paths, name, manifest, releaseDir, manifest.release, { tty: false, timeoutSec: ctx.releaseTimeoutSec ?? 600 }),
  );
  const output = `${result.stdout}${result.stderr}`.trimEnd();
  if (output !== "") {
    for (const line of output.split("\n").slice(-50)) sys.log(`[release] ${line}`);
  }
  if (result.status !== 0) {
    throw new DeployError(`perintah release gagal (kode ${result.status}); versi lama tetap jalan`);
  }
}

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {string[]} nama worker app aktif (manifest) dan yang terpasang
 */
export function knownWorkers(paths, name) {
  const manifest = readActiveManifest(paths, name);
  const fromManifest = manifest !== null && isService(manifest) ? manifest.workers.map((w) => w.name) : [];
  return [...new Set([...fromManifest, ...installedWorkers(paths, name)])].sort();
}
