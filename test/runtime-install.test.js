// @ts-check
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { RuntimeError } from "../lib/errors.js";
import { appPaths } from "../lib/registry.js";
import { formatRuntime, readSetup, writeSetup } from "../lib/runtime.js";
import { addRuntime, ensureRuntimes, listRuntimes, removeRuntime, runtimeUsers, updateRuntime } from "../lib/runtime-install.js";
import { NODE_DIST, PYTHON_PPA } from "../lib/runtime-sources.js";
import { realRun } from "../lib/system.js";
import { createTestEnv, fakeSystem, nodeManifest, phpManifest, pythonManifest } from "./helpers.js";

/** @typedef {import("../lib/runtime.js").RuntimeSpec} RuntimeSpec */

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

/** @type {RuntimeSpec} */
const NODE24 = { lang: "node", version: "24" };
/** @type {RuntimeSpec} */
const PHP86 = { lang: "php", version: "8.6" };
/** @type {RuntimeSpec} */
const PY312 = { lang: "python", version: "3.12" };

/** @param {Buffer | string} data */
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
/** @param {string} major */
const shasumsUrl = (major) => `${NODE_DIST}/latest-v${major}.x/SHASUMS256.txt`;
/** @param {string} version */
const tarballUrl = (version) => `${NODE_DIST}/v${version}/node-v${version}-linux-x64.tar.gz`;
const runtimeDir = (/** @type {string} */ lang) => path.join(env.paths.runtimes, lang);
const listDir = (/** @type {string} */ dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const setupNames = () => readSetup(env.paths).runtimes.map(formatRuntime);

/**
 * fetch palsu: URL → isi (404 kalau tidak ada). Semua URL yang diminta dicatat.
 * @param {Record<string, string | Buffer>} [routes]
 */
function fakeFetch(routes = {}) {
  /** @type {string[]} */
  const calls = [];
  /** @type {typeof fetch} */
  const fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    const body = routes[url];
    return body === undefined ? new Response("not found", { status: 404 }) : new Response(body);
  };
  return { fetch, calls, routes };
}

/**
 * Tarball Node palsu buatan tar sungguhan (node-v<versi>-linux-x64/bin/node), lalu dijadikan patch terbaru
 * mayornya di SHASUMS256.txt.
 * @param {Record<string, string | Buffer>} routes
 * @param {string} version
 * @param {string} [sha] isi baris SHASUMS (default sha256 tarball)
 */
function nodeRelease(routes, version, sha) {
  const src = fs.mkdtempSync(path.join(env.root, "node-src-"));
  const top = `node-v${version}-linux-x64`;
  fs.mkdirSync(path.join(src, top, "bin"), { recursive: true });
  fs.writeFileSync(path.join(src, top, "bin", "node"), "#!/bin/sh\n", { mode: 0o755 });
  const file = path.join(src, "node.tar.gz");
  const result = realRun("tar", ["-czf", file, "-C", src, top]);
  if (result.status !== 0) throw new Error(result.stderr);
  const tarball = fs.readFileSync(file);
  routes[shasumsUrl(version.split(".")[0] ?? "")] = [
    `${"0".repeat(64)}  node-v${version}-darwin-arm64.tar.gz`,
    `${sha ?? sha256(tarball)}  node-v${version}-linux-x64.tar.gz`,
    `${"1".repeat(64)}  node-v${version}-linux-x64.tar.xz`,
    "",
  ].join("\n");
  routes[tarballUrl(version)] = tarball;
}

/**
 * System palsu yang menjawab `<runtimes>/node/<versi>/bin/node --version` sesuai folder versinya.
 * @param {import("./helpers.js").FakeOptions} [options]
 */
function nodeAwareSystem(options = {}) {
  return fakeSystem({
    ...options,
    runHook: (cmd, args) => {
      const m = /\/node\/(\d+\.\d+\.\d+)(?:\.tmp)?\/bin\/node$/.exec(cmd);
      if (m && args[0] === "--version") return { status: 0, stdout: `v${m[1]}\n`, stderr: "" };
      return options.runHook?.(cmd, args);
    },
  });
}

/**
 * @param {ReturnType<typeof fakeSystem>} fake
 * @param {ReturnType<typeof fakeFetch>} f
 */
const ctx = (fake, f) => ({ paths: env.paths, sys: fake.sys, fetch: f.fetch, healthTimeoutMs: 5_000, stableMs: 0 });

/**
 * App terdaftar dengan release aktif (dan sebelumnya), tanpa deploy sungguhan.
 * @param {string} name
 * @param {Record<string, unknown>} current deploy.json release aktif
 * @param {Record<string, unknown> | null} [previous] deploy.json release sebelumnya
 */
function installApp(name, current, previous = null) {
  const app = appPaths(env.paths, name);
  fs.mkdirSync(app.releases, { recursive: true });
  fs.writeFileSync(app.registration, JSON.stringify({ name }));
  /** @param {string} release @param {Record<string, unknown>} manifest */
  const release = (release, manifest) => {
    fs.mkdirSync(path.join(app.releases, release));
    fs.writeFileSync(path.join(app.releases, release, "deploy.json"), JSON.stringify(manifest));
    return { release, sha: "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0", at: "2026-12-01T00:00:00.000Z" };
  };
  const state = {
    name,
    previous: previous === null ? null : release("20261130000000-a1b2c3d4e5f6", previous),
    current: release("20261201000000-b2c3d4e5f6a7", current),
    history: [],
  };
  fs.symlinkSync(path.join(app.releases, state.current.release), app.current);
  fs.writeFileSync(app.state, JSON.stringify(state));
}

/** Sisa unduhan dan folder sementara di /opt/runtimes. */
function leftovers() {
  const download = listDir(path.join(env.paths.runtimes, ".download"));
  const tmp = ["node", "php"].flatMap((lang) => listDir(runtimeDir(lang)).filter((n) => n.includes(".tmp")));
  return [...download, ...tmp];
}

describe("app runtime add", () => {
  it("add node: unduh, cek sha256, symlink mayor, catat di setup.json", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const fake = nodeAwareSystem();
    assert.deepEqual(await addRuntime(ctx(fake, f), NODE24), { full: "24.11.1", already: false });
    assert.deepEqual(f.calls, [shasumsUrl("24"), tarballUrl("24.11.1")]);
    assert.equal(fs.readlinkSync(path.join(runtimeDir("node"), "24")), "24.11.1");
    assert.ok(fs.existsSync(path.join(runtimeDir("node"), "24", "bin", "node")));
    assert.deepEqual(listDir(runtimeDir("node")), ["24", "24.11.1"]);
    assert.ok(fake.calls.some((c) => /\/node\/24\.11\.1(\.tmp)?\/bin\/node --version$/.test(c)));
    assert.deepEqual(setupNames(), ["node:24"]);
    assert.deepEqual(leftovers(), []);
  });

  it("add node: checksum salah ditolak, tidak ada folder atau unduhan tersisa", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1", "f".repeat(64));
    await assert.rejects(
      addRuntime(ctx(nodeAwareSystem(), f), NODE24),
      (e) => e instanceof RuntimeError && e.message === "checksum Node 24.11.1 tidak cocok; tidak dipasang",
    );
    assert.ok(f.calls.includes(tarballUrl("24.11.1")));
    assert.deepEqual(listDir(runtimeDir("node")), []);
    assert.deepEqual(leftovers(), []);
    assert.equal(fs.existsSync(env.paths.setupConfig), false);
  });

  it("add yang sudah terpasang tidak mengunduh lagi", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const c = ctx(nodeAwareSystem(), f);
    await addRuntime(c, NODE24);
    f.calls.length = 0;
    assert.deepEqual(await addRuntime(c, NODE24), { full: "24.11.1", already: true });
    assert.deepEqual(f.calls.filter((url) => !url.endsWith("/SHASUMS256.txt")), []);
    assert.deepEqual(setupNames(), ["node:24"]);
  });

  it("add php: binary dari PHP_BUILDS, mode 755, symlink versi", async () => {
    const binary = Buffer.from("frankenphp palsu\n");
    const build = { url: "https://example.test/frankenphp-linux-x86_64", sha256: sha256(binary), full: "8.6.0-frankenphp1.14.0" };
    const f = fakeFetch({ [build.url]: "isi lain" });
    const fake = fakeSystem({ phpVersion: "8.6" });
    const c = { ...ctx(fake, f), phpBuilds: { "8.6": build } };

    await assert.rejects(addRuntime(c, PHP86), /^RuntimeError: checksum PHP 8\.6\.0-frankenphp1\.14\.0 tidak cocok; tidak dipasang$/);
    assert.deepEqual(listDir(runtimeDir("php")), []);
    assert.deepEqual(leftovers(), []);
    assert.ok(!fake.calls.some((call) => call.includes("frankenphp")), "binary yang gagal dicek tidak pernah dijalankan");

    f.routes[build.url] = binary;
    assert.deepEqual(await addRuntime(c, PHP86), { full: build.full, already: false });
    const bin = path.join(runtimeDir("php"), build.full, "frankenphp");
    assert.equal(fs.statSync(bin).mode & 0o777, 0o755);
    assert.equal(fs.readFileSync(bin, "utf8"), "frankenphp palsu\n");
    assert.equal(fs.readlinkSync(path.join(runtimeDir("php"), "8.6")), build.full);
    // Pembungkus php: PHP_BINARY dan perintah "php" app. Versi dicek lewat pembungkus ini (sebelum folder dipasang).
    const wrapper = path.join(runtimeDir("php"), build.full, "php");
    assert.equal(fs.statSync(wrapper).mode & 0o777, 0o755);
    assert.equal(fs.readFileSync(wrapper, "utf8"), '#!/bin/sh\nexec "$(dirname "$0")/frankenphp" php-cli "$@"\n');
    assert.ok(fake.calls.some((call) => call.startsWith(`${runtimeDir("php")}/${build.full}.tmp/php -r `)), fake.calls.join("\n"));
    assert.deepEqual(setupNames(), ["php:8.6"]);
    assert.deepEqual(leftovers(), []);
  });

  it("add php: folder versi tanpa pembungkus php dilengkapi tanpa mengunduh ulang", async () => {
    const build = { url: "https://example.test/frankenphp-linux-x86_64", sha256: "0".repeat(64), full: "8.6.0-frankenphp1.14.0" };
    const dir = path.join(runtimeDir("php"), build.full);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "frankenphp"), "frankenphp lama\n", { mode: 0o755 });
    fs.symlinkSync(build.full, path.join(runtimeDir("php"), "8.6"));
    const f = fakeFetch();
    const c = { ...ctx(fakeSystem({ phpVersion: "8.6" }), f), phpBuilds: { "8.6": build } };
    assert.deepEqual(await addRuntime(c, PHP86), { full: build.full, already: false });
    assert.deepEqual(f.calls, []);
    assert.equal(fs.statSync(path.join(dir, "php")).mode & 0o777, 0o755);
    assert.equal(fs.readFileSync(path.join(dir, "frankenphp"), "utf8"), "frankenphp lama\n");
    assert.deepEqual(await addRuntime(c, PHP86), { full: build.full, already: true });
    assert.deepEqual(leftovers(), []);
  });

  it("add php: versi PHP binary tidak sesuai → tidak dipasang", async () => {
    const binary = Buffer.from("frankenphp palsu\n");
    const build = { url: "https://example.test/frankenphp-linux-x86_64", sha256: sha256(binary), full: "8.6.0-frankenphp1.14.0" };
    const c = { ...ctx(fakeSystem({ phpVersion: "8.5" }), fakeFetch({ [build.url]: binary })), phpBuilds: { "8.6": build } };
    await assert.rejects(addRuntime(c, PHP86), /^RuntimeError: binary PHP 8\.6\.0-frankenphp1\.14\.0 menjawab versi "8\.5", bukan 8\.6; tidak dipasang$/);
    assert.deepEqual(listDir(runtimeDir("php")), []);
    assert.deepEqual(leftovers(), []);
    assert.equal(fs.existsSync(env.paths.setupConfig), false);
  });

  it("add versi yang tidak ada di runtimes.txt ditolak sebelum mengunduh", async () => {
    const f = fakeFetch();
    await assert.rejects(addRuntime(ctx(nodeAwareSystem(), f), { lang: "node", version: "20" }), /^RuntimeError: Node 20 tidak didukung \(pilihan: 22, 24\)$/);
    assert.deepEqual(f.calls, []);
  });

  it("add python: 3.12 dari paket Ubuntu, versi lain dari PPA Canonical", async () => {
    const installed = new Set();
    const fake = fakeSystem({
      runHook: (cmd, args) => {
        const py = /\/python(3\.\d+)$/.exec(cmd);
        if (py && args[0] === "--version") {
          return installed.has(py[1]) ? { status: 0, stdout: `Python ${py[1]}.3\n`, stderr: "" } : { status: 127, stdout: "", stderr: "not found" };
        }
        if (cmd === "apt-get" && args[0] === "install") installed.add(String(args.at(-1)).replace(/^python/, ""));
        return undefined;
      },
    });
    const c = ctx(fake, fakeFetch());
    assert.deepEqual(await addRuntime(c, PY312), { full: "3.12.3", already: false });
    assert.ok(fake.calls.includes("apt-get install -y -q python3.12"));
    assert.ok(!fake.calls.some((call) => call.startsWith("add-apt-repository")));

    assert.deepEqual(await addRuntime(c, { lang: "python", version: "3.13" }), { full: "3.13.3", already: false });
    const ppa = fake.calls.indexOf(`add-apt-repository -y ${PYTHON_PPA}`);
    assert.ok(ppa >= 0 && ppa < fake.calls.indexOf("apt-get install -y -q python3.13"));
    assert.deepEqual(setupNames(), ["python:3.12", "python:3.13"]);

    const before = fake.calls.length;
    assert.deepEqual(await addRuntime(c, PY312), { full: "3.12.3", already: true });
    assert.ok(!fake.calls.slice(before).some((call) => call.startsWith("apt-get")));
  });
});

describe("app runtime update", () => {
  it("update node: patch baru, app pemakai di-restart", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const fake = nodeAwareSystem();
    const c = ctx(fake, f);
    await addRuntime(c, NODE24);
    installApp("lajur", nodeManifest("lajur"));
    installApp("lama", nodeManifest("lama", { node: "22" }), nodeManifest("lama"));
    installApp("toko", phpManifest("toko"));

    nodeRelease(f.routes, "24.12.0");
    assert.deepEqual(await updateRuntime(c, NODE24), { from: "24.11.1", to: "24.12.0", restarted: ["lajur"] });
    assert.equal(fs.readlinkSync(path.join(runtimeDir("node"), "24")), "24.12.0");
    assert.ok(fake.calls.includes("systemctl restart app@lajur.service"));
    assert.ok(!fake.calls.includes("systemctl restart app@lama.service"));
    assert.ok(!fake.calls.includes("systemctl restart app@toko.service"));
    assert.deepEqual(listDir(runtimeDir("node")), ["24", "24.11.1", "24.12.0"]);

    // Satu versi sebelumnya disimpan; yang lebih tua dihapus.
    nodeRelease(f.routes, "24.13.0");
    await updateRuntime(c, NODE24);
    assert.deepEqual(listDir(runtimeDir("node")), ["24", "24.12.0", "24.13.0"]);

    const restarts = fake.calls.length;
    assert.deepEqual(await updateRuntime(c, NODE24), { from: "24.13.0", to: "24.13.0", restarted: [] });
    assert.ok(!fake.calls.slice(restarts).some((call) => call.startsWith("systemctl restart")));
    assert.deepEqual(leftovers(), []);
  });

  it("update node: health gagal → symlink kembali ke versi lama", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const link = path.join(runtimeDir("node"), "24");
    // panel hanya sakit dengan Node 24.12.0.
    const fake = nodeAwareSystem({ health: (url) => (url.includes(":4301/") && fs.readlinkSync(link) === "24.12.0" ? 500 : 200) });
    const c = ctx(fake, f);
    await addRuntime(c, NODE24);
    installApp("lajur", nodeManifest("lajur"));
    installApp("panel", nodeManifest("panel", { port: 4301 }));

    nodeRelease(f.routes, "24.12.0");
    await assert.rejects(
      updateRuntime(c, NODE24),
      (e) => e instanceof RuntimeError && e.message === "Node 24.12.0 gagal di app panel; dikembalikan ke 24.11.1",
    );
    assert.equal(fs.readlinkSync(link), "24.11.1");
    const count = (/** @type {string} */ unit) => fake.calls.filter((call) => call === `systemctl restart ${unit}`).length;
    assert.equal(count("app@lajur.service"), 2);
    assert.equal(count("app@panel.service"), 2);
    assert.ok(fake.logs.some((line) => line.includes("panel") && line.includes("4301")));
    assert.deepEqual(setupNames(), ["node:24"]);
  });

  it("update python ditolak (lewat apt)", async () => {
    await assert.rejects(updateRuntime(ctx(fakeSystem(), fakeFetch()), PY312), /^RuntimeError: Python diperbarui lewat apt \(sudo apt upgrade\)$/);
  });
});

describe("app runtime remove", () => {
  it("remove ditolak kalau dipakai release aktif atau release sebelumnya", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const c = ctx(nodeAwareSystem(), f);
    await addRuntime(c, NODE24);
    installApp("lama", nodeManifest("lama", { node: "22" }), nodeManifest("lama"));
    installApp("lajur", nodeManifest("lajur"));
    installApp("panel", nodeManifest("panel"), nodeManifest("panel"));
    assert.deepEqual(runtimeUsers(env.paths, NODE24), [
      { app: "lajur", where: "aktif" },
      { app: "lama", where: "sebelumnya" },
      { app: "panel", where: "aktif" },
      { app: "panel", where: "sebelumnya" },
    ]);
    assert.throws(
      () => removeRuntime(c, NODE24),
      (e) => e instanceof RuntimeError && e.message === "Node 24 masih dipakai: lajur (aktif), panel (aktif), lama (sebelumnya)",
    );
    assert.deepEqual(listDir(runtimeDir("node")), ["24", "24.11.1"]);
    assert.deepEqual(setupNames(), ["node:24"]);
  });

  it("remove runtime yang tidak dipakai: folder, symlink, dan setup.json", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    nodeRelease(f.routes, "22.20.0");
    const c = ctx(nodeAwareSystem(), f);
    await addRuntime(c, NODE24);
    await addRuntime(c, { lang: "node", version: "22" });
    removeRuntime(c, NODE24);
    assert.deepEqual(listDir(runtimeDir("node")), ["22", "22.20.0"]);
    assert.deepEqual(setupNames(), ["node:22"]);
  });

  it("remove python 3.12 ditolak", () => {
    const fake = fakeSystem();
    assert.throws(
      () => removeRuntime(ctx(fake, fakeFetch()), PY312),
      (e) => e instanceof RuntimeError && e.message === "Python 3.12 bawaan Ubuntu tidak bisa dihapus",
    );
    assert.ok(!fake.calls.some((call) => call.startsWith("apt-get")));
  });
});

describe("app runtime ensure (install.sh)", () => {
  it("ensure tanpa setup.json dan tanpa daftar: node:24 dan python:3.12 (server lama)", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const fake = nodeAwareSystem();
    assert.deepEqual(await ensureRuntimes(ctx(fake, f), null), ["Node 24"]);
    assert.equal(fs.readlinkSync(path.join(runtimeDir("node"), "24")), "24.11.1");
    assert.deepEqual(JSON.parse(fs.readFileSync(env.paths.setupConfig, "utf8")), { runtimes: ["node:24", "python:3.12"] });
    // Python 3.12 bawaan Ubuntu sudah ada: tidak dipasang ulang.
    assert.ok(!fake.calls.some((call) => call.startsWith("apt-get")));
  });

  it("ensure tanpa setup.json dengan daftar kosong: tidak memasang apa pun (--runtime none)", async () => {
    const f = fakeFetch();
    const fake = fakeSystem();
    assert.deepEqual(await ensureRuntimes(ctx(fake, f), []), []);
    assert.deepEqual(f.calls, []);
    assert.ok(!fake.calls.some((call) => call.startsWith("apt-get")));
    assert.deepEqual(JSON.parse(fs.readFileSync(env.paths.setupConfig, "utf8")), { runtimes: [] });
    assert.deepEqual(listDir(env.paths.runtimes), []);
  });

  it("ensure tidak mencopot runtime yang tidak disebut", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const c = ctx(nodeAwareSystem(), f);
    await addRuntime(c, NODE24);
    f.calls.length = 0;
    assert.deepEqual(await ensureRuntimes(c, [PY312]), []);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(setupNames(), ["node:24", "python:3.12"]);
    assert.equal(fs.readlinkSync(path.join(runtimeDir("node"), "24")), "24.11.1");
  });

  it("ensure: entri setup.json yang belum terpasang dan tidak didukung lagi dilewati dengan peringatan", async () => {
    const f = fakeFetch();
    const fake = fakeSystem();
    writeSetup(env.paths, [{ lang: "php", version: "8.4" }]); // php:8.4 sudah tidak ada di runtimes.txt
    assert.deepEqual(await ensureRuntimes(ctx(fake, f), null), []);
    assert.deepEqual(f.calls, []);
    assert.ok(
      fake.logs.includes("! PHP 8.4 tercatat tapi tidak terpasang dan tidak didukung lagi; dilewati. Hapus: sudo app runtime remove php 8.4"),
      fake.logs.join("\n"),
    );
    // Tetap tercatat (pilihan pemilik); `list` menampilkannya sebagai belum terpasang.
    assert.deepEqual(setupNames(), ["php:8.4"]);
    // Yang diminta langsung (--runtime) tetap gagal keras.
    await assert.rejects(ensureRuntimes(ctx(fake, f), [{ lang: "php", version: "8.4" }]), /^RuntimeError: PHP 8\.4 tidak didukung \(pilihan: 8\.6\)$/);
    // Jalan keluarnya bekerja walau tidak ada yang terpasang.
    removeRuntime(ctx(fake, f), { lang: "php", version: "8.4" });
    assert.deepEqual(setupNames(), []);
  });

  it("list: versi lengkap dan app pemakai", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const c = ctx(nodeAwareSystem(), f);
    await addRuntime(c, NODE24);
    // node:24 tidak tercatat di setup.json tapi ada di /opt/runtimes: tetap tampil.
    writeSetup(env.paths, [PY312, { lang: "go", version: null }]);
    installApp("lajur", nodeManifest("lajur"));
    installApp("lama", nodeManifest("lama", { node: "22" }), nodeManifest("lama"));
    installApp("tools", pythonManifest("tools"));
    assert.deepEqual(listRuntimes(c), [
      { spec: NODE24, full: "24.11.1", apps: ["lajur", "lama (sebelumnya)"] },
      { spec: PY312, full: "3.12.3", apps: ["tools"] },
      { spec: { lang: "go", version: null }, full: null, apps: [] },
    ]);
  });
});
