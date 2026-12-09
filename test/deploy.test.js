// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { main } from "../lib/cli.js";
import { DeployError, deploy, KEEP_RELEASES, releaseName, restartApp, rollback } from "../lib/deploy.js";
import { writeDnsConfig } from "../lib/dns.js";
import { appPaths, readState } from "../lib/registry.js";
import {
  createTestEnv,
  fakeCloudflare,
  BINARY_FILES,
  binaryManifest,
  fakeSystem,
  makeArchive,
  NODE_FILES,
  nodeManifest,
  PHP_FILES,
  phpManifest,
  PYTHON_FILES,
  pythonManifest,
  stackfolioRecords,
} from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
const SHA1 = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0";
const SHA2 = "b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1";

beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

/**
 * @param {string} name
 * @param {string} [envText]
 */
async function register(name, envText) {
  const { sys } = fakeSystem();
  assert.equal(await main(["register", name], { paths: env.paths, sys }), 0);
  if (envText !== undefined) fs.writeFileSync(appPaths(env.paths, name).env, envText);
}

/**
 * @param {string} name
 * @param {string} sha
 * @param {Record<string, unknown>} manifest
 * @param {ReturnType<typeof fakeSystem>} fake
 * @param {Record<string, string>} [files]
 */
function run(name, sha, manifest, fake, files = NODE_FILES) {
  const archive = makeArchive(env.root, manifest, files);
  return deploy({ paths: env.paths, sys: fake.sys, name, sha, archive, healthTimeoutMs: 5_000, stableMs: 0 });
}

describe("register (sudo app register)", () => {
  it("membuat folder, .env 600, registrasi, dan key deploy yang dikunci ke app", async () => {
    const fake = fakeSystem();
    assert.equal(await main(["register", "words"], { paths: env.paths, sys: fake.sys }), 0);
    const app = appPaths(env.paths, "words");
    assert.ok(fs.existsSync(app.registration));
    assert.equal(fs.statSync(app.env).mode & 0o777, 0o600);
    assert.ok(fake.calls.some((c) => c.startsWith("useradd --system --user-group") && c.endsWith(" app-words")));
    const keys = fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8");
    assert.match(keys, /^restrict,command="\/usr\/local\/bin\/app-deploy-ssh words" ssh-ed25519 \S+ deploy-words\n$/);
    const output = fake.logs.join("\n");
    assert.match(output, /BEGIN OPENSSH PRIVATE KEY/);
    assert.match(output, /DEPLOY_HOST_KEY = ssh-ed25519 \S+/);
    assert.match(output, /203\.0\.113\.10/);
  });

  it("daftar ulang ditolak; --rotate-key mengganti key lama tanpa menyentuh .env", async () => {
    await register("words", "TOKEN=x\n");
    const first = fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8");
    const fake = fakeSystem();
    assert.equal(await main(["register", "words"], { paths: env.paths, sys: fake.sys }), 1);
    assert.equal(await main(["register", "words", "--rotate-key"], { paths: env.paths, sys: fake.sys }), 0);
    const second = fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8");
    assert.notEqual(first, second);
    assert.equal(second.trim().split("\n").length, 1);
    assert.equal(fs.readFileSync(appPaths(env.paths, "words").env, "utf8"), "TOKEN=x\n");
  });
});

describe("deploy app node", () => {
  it("release baru aktif: current, data shared, systemd, Caddy, state", async () => {
    await register("words");
    const fake = fakeSystem();
    await run("words", SHA1, nodeManifest("words", { domains: ["words.stackfolio.web.id"] }), fake);

    const app = appPaths(env.paths, "words");
    const release = fs.readlinkSync(app.current);
    assert.match(release, /^releases\/\d{14}-a1b2c3d4e5f6$/);
    assert.equal(fs.readlinkSync(path.join(app.dir, release, "data")), "../../shared/data");
    assert.ok(fs.statSync(path.join(app.shared, "data")).isDirectory());
    assert.ok(fs.readFileSync(app.dropIn, "utf8").includes(`ExecStart=${env.paths.runtimes}/node/24/bin/node dist/server.js`));
    assert.match(fs.readFileSync(app.site, "utf8"), /^words\.stackfolio\.web\.id \{$/m);
    assert.ok(fake.calls.includes("systemctl restart app@words.service"));
    assert.ok(fake.calls.includes("systemctl reload caddy"));
    const state = readState(app, "words");
    assert.equal(state.current?.sha, SHA1);
    assert.equal(state.history.at(-1)?.result, "ok");
  });

  it("health check gagal → kembali ke release sebelumnya, release gagal dihapus", async () => {
    await register("words");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    const app = appPaths(env.paths, "words");
    const good = fs.readlinkSync(app.current);
    const goodSite = fs.readFileSync(app.site, "utf8");

    const fake = fakeSystem({ health: () => 502 });
    await assert.rejects(
      run("words", SHA2, nodeManifest("words", { domains: ["baru.stackfolio.web.id"] }), fake),
      /tidak menjawab dalam 5 detik/,
    );
    assert.equal(fs.readlinkSync(app.current), good);
    assert.equal(fs.readFileSync(app.site, "utf8"), goodSite);
    assert.equal(fs.readdirSync(app.releases).length, 1);
    assert.equal(fake.calls.filter((c) => c === "systemctl restart app@words.service").length, 2);
    assert.ok(fake.logs.some((l) => l.includes("baris log aplikasi")));
    const state = readState(app, "words");
    assert.equal(state.current?.sha, SHA1);
    assert.equal(state.history.at(-1)?.result, "failed");
  });

  it("service mati setelah sempat sehat (mis. 409) → gagal", async () => {
    await register("words");
    let checks = 0;
    const fake = fakeSystem({ activeState: () => (checks++ < 1 ? "activating" : "failed") });
    await assert.rejects(run("words", SHA1, nodeManifest("words"), fake), /berhenti/);
  });

  it("proses crash berulang (restart otomatis systemd) → gagal cepat, versi lama dinyalakan ulang", async () => {
    await register("words");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    let restartCount = 0;
    const fake = fakeSystem({ health: () => 0, restarts: () => restartCount++ });
    await assert.rejects(run("words", SHA2, nodeManifest("words"), fake), /crash saat start/);
    const resets = fake.calls.filter((c) => c === "systemctl reset-failed app@words.service");
    assert.equal(resets.length, 2); // sebelum versi baru, dan sebelum versi lama dinyalakan ulang
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA1);
  });

  it("deploy pertama gagal → app tidak aktif sama sekali", async () => {
    await register("words");
    const fake = fakeSystem({ caddyValid: false });
    await assert.rejects(run("words", SHA1, nodeManifest("words"), fake), /caddy validate/);
    const app = appPaths(env.paths, "words");
    assert.equal(fs.existsSync(app.current), false);
    assert.equal(fs.existsSync(app.site), false);
    assert.equal(fs.existsSync(app.dropIn), false);
    assert.ok(fake.calls.includes("systemctl disable --now --quiet app@words.service"));
  });

  it("ditolak sebelum menyentuh app: nama beda, env wajib kosong, versi Node beda, data ikut paket", async () => {
    await register("words", "LLM_API_KEY=\n");
    const cases = /** @type {[Record<string, unknown>, Record<string, string>, RegExp, object?][]} */ ([
      [nodeManifest("lain"), NODE_FILES, /app "words"/],
      [nodeManifest("words", { required_env: ["LLM_API_KEY"] }), NODE_FILES, /env belum diisi: LLM_API_KEY/],
      [nodeManifest("words"), NODE_FILES, /server belum punya Node 24\. Jalankan: sudo app runtime add node 24/, { nodeVersion: "v22.1.0" }],
      [nodeManifest("words"), { ...NODE_FILES, "data/app.db": "x" }, /folder "data" ada di paket/],
      [nodeManifest("words", { start: ["node", "dist/tidak-ada.js"] }), NODE_FILES, /tidak ada di paket/],
      [nodeManifest("words"), { ...NODE_FILES, ".server-platform/x": "x" }, /"\.server-platform" dipakai platform, tidak boleh ada di paket/],
    ]);
    for (const [manifest, files, message, options] of cases) {
      const fake = fakeSystem(options);
      await assert.rejects(run("words", SHA1, manifest, fake, files), message);
      assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")), String(message));
    }
    const app = appPaths(env.paths, "words");
    assert.equal(fs.existsSync(app.current), false);
    assert.deepEqual(fs.readdirSync(app.releases), []);
  });

  it("bentrok domain/port dengan app lain ditolak", async () => {
    await register("satu");
    await register("dua");
    await run("satu", SHA1, nodeManifest("satu", { domains: ["x.com"], port: 4300 }), fakeSystem());
    await assert.rejects(
      run("dua", SHA1, nodeManifest("dua", { domains: ["x.com"], port: 4300 }), fakeSystem()),
      (error) => error instanceof DeployError && /domain x\.com/.test(error.message) && /port 4300/.test(error.message),
    );
  });

  it("app belum terdaftar dan sha tidak valid ditolak", async () => {
    await assert.rejects(run("hantu", SHA1, nodeManifest("hantu"), fakeSystem()), /belum terdaftar/);
    await register("words");
    await assert.rejects(run("words", "bukan-sha", nodeManifest("words"), fakeSystem()), /sha tidak valid/);
  });

  it(`release lama dibersihkan: ${KEEP_RELEASES} terbaru (+ previous) disimpan`, async () => {
    await register("words");
    for (let i = 0; i < 6; i += 1) {
      await run("words", `${String(i).repeat(7)}abc`, nodeManifest("words"), fakeSystem());
    }
    const app = appPaths(env.paths, "words");
    const releases = fs.readdirSync(app.releases).sort();
    assert.equal(releases.length, KEEP_RELEASES);
    assert.equal(`releases/${releases.at(-1)}`, fs.readlinkSync(app.current));
  });

  it("kunci deploy: deploy lain yang sedang jalan ditolak", async () => {
    await register("words");
    fs.writeFileSync(appPaths(env.paths, "words").lock, String(process.pid));
    await assert.rejects(run("words", SHA1, nodeManifest("words"), fakeSystem()), /sedang berjalan/);
  });
});

describe("rollback", () => {
  it("kembali ke release sebelumnya, lalu bisa maju lagi", async () => {
    await register("words");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    await run("words", SHA2, nodeManifest("words"), fakeSystem());
    const app = appPaths(env.paths, "words");

    await rollback({ paths: env.paths, sys: fakeSystem().sys, name: "words", healthTimeoutMs: 5_000, stableMs: 0 });
    assert.equal(readState(app, "words").current?.sha, SHA1);
    assert.match(fs.readlinkSync(app.current), /-a1b2c3d4e5f6$/);

    await rollback({ paths: env.paths, sys: fakeSystem().sys, name: "words", healthTimeoutMs: 5_000, stableMs: 0 });
    assert.equal(readState(app, "words").current?.sha, SHA2);
  });

  it("tanpa release sebelumnya → ditolak", async () => {
    await register("words");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    await assert.rejects(
      rollback({ paths: env.paths, sys: fakeSystem().sys, name: "words" }),
      /tidak ada release sebelumnya/,
    );
  });
});

describe("deploy app php", () => {
  it("mode root: config FrankenPHP di release, ExecStart frankenphp run", async () => {
    await register("toko");
    const fake = fakeSystem();
    await run("toko", SHA1, phpManifest("toko"), fake, PHP_FILES);
    const app = appPaths(env.paths, "toko");
    const config = path.join(app.current, ".server-platform", "frankenphp.caddy");
    assert.ok(fs.existsSync(config));
    assert.ok(fs.statSync(config).mode & 0o004);
    const dropIn = fs.readFileSync(app.dropIn, "utf8");
    assert.ok(dropIn.includes(`ExecStart=${env.paths.runtimes}/php/8.4/frankenphp run --config ${app.current}/.server-platform/frankenphp.caddy`));
    assert.ok(dropIn.includes(`Environment=PHP_BINARY=${env.paths.runtimes}/php/8.4/php\n`), dropIn);
    assert.ok(fake.calls.includes("systemctl restart app@toko.service"));
    // Versi PHP dicek lewat pembungkus php yang juga dipakai ExecStart/PHP_BINARY.
    assert.ok(fake.calls.includes(`${env.paths.runtimes}/php/8.4/php -r echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;`), fake.calls.join("\n"));
  });

  it("tanpa public/index.php ditolak", async () => {
    await register("toko");
    await assert.rejects(run("toko", SHA1, phpManifest("toko"), fakeSystem(), { artisan: "<?php\n" }), /tidak ada public\/index\.php di paket/);
  });

  it("php_ini harus folder di paket", async () => {
    await register("toko");
    await assert.rejects(run("toko", SHA1, phpManifest("toko", { php_ini: "config/php" }), fakeSystem(), PHP_FILES), /config\/php/);
    await run("toko", SHA2, phpManifest("toko", { php_ini: "config/php" }), fakeSystem(), { ...PHP_FILES, "config/php/a.ini": "x=1\n" });
  });

  it("PHP belum terpasang → pesan berisi perintah runtime add", async () => {
    await register("toko");
    const fake = fakeSystem({ phpVersion: null });
    await assert.rejects(run("toko", SHA1, phpManifest("toko"), fake, PHP_FILES), /server belum punya PHP 8\.4\. Jalankan: sudo app runtime add php 8\.4/);
    assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")));
  });

  it("pembungkus php tidak ada/tidak jalan (walau frankenphp ada) → deploy ditolak dengan perintah runtime add", async () => {
    await register("toko");
    const fake = fakeSystem({
      runHook: (cmd) => (cmd.endsWith("/php/8.4/php") ? { status: 127, stdout: "", stderr: `${cmd}: not found` } : undefined),
    });
    await assert.rejects(run("toko", SHA1, phpManifest("toko"), fake, PHP_FILES), /server belum punya PHP 8\.4\. Jalankan: sudo app runtime add php 8\.4/);
    assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")));
  });

  it("versi PHP beda ditolak", async () => {
    await register("toko");
    await assert.rejects(run("toko", SHA1, phpManifest("toko"), fakeSystem({ phpVersion: "8.3" }), PHP_FILES), /server belum punya PHP 8\.4/);
  });
});

describe("deploy app binary", () => {
  const manifest = () => binaryManifest("api");

  it("file program executable: ExecStart path absolut di current", async () => {
    await register("api");
    const archive = makeArchive(env.root, manifest(), BINARY_FILES, {}, { api: 0o755 });
    const fake = fakeSystem();
    await deploy({ paths: env.paths, sys: fake.sys, name: "api", sha: SHA1, archive, healthTimeoutMs: 5_000, stableMs: 0 });
    const app = appPaths(env.paths, "api");
    assert.ok(fs.readFileSync(app.dropIn, "utf8").includes(`ExecStart=${app.current}/api --port 4900`));
  });

  it("file program tanpa bit executable ditolak", async () => {
    await register("api");
    const archive = makeArchive(env.root, manifest(), BINARY_FILES, {}, { api: 0o644 });
    await assert.rejects(
      deploy({ paths: env.paths, sys: fakeSystem().sys, name: "api", sha: SHA1, archive, stableMs: 0 }),
      /file start "api" tidak bisa dijalankan user app-api \(izin 644\): release milik root, .*; tambahkan "chmod 755 api" di build/,
    );
  });

  it("file program tidak ada di paket ditolak", async () => {
    await register("api");
    const archive = makeArchive(env.root, manifest(), { other: "x" });
    await assert.rejects(
      deploy({ paths: env.paths, sys: fakeSystem().sys, name: "api", sha: SHA1, archive, stableMs: 0 }),
      /file start "api" tidak bisa dijalankan \(bukan file executable di paket\)/,
    );
  });

  // Release milik root:root (chown -R saat deploy): user app-<nama> hanya mendapat izin "lainnya".
  const ELF = { api: "\x7fELF palsu\n" };
  const deployApi = (/** @type {string} */ archive, sha = SHA1) =>
    deploy({ paths: env.paths, sys: fakeSystem().sys, name: "api", sha, archive, healthTimeoutMs: 5_000, stableMs: 0 });

  it("program yang hanya executable untuk pemilik (700) ditolak", async () => {
    await register("api");
    await assert.rejects(
      deployApi(makeArchive(env.root, manifest(), ELF, {}, { api: 0o700 })),
      /^DeployError: file start "api" tidak bisa dijalankan user app-api \(izin 700\): release milik root, jadi file harus bisa dijalankan semua user; tambahkan "chmod 755 api" di build$/,
    );
  });

  it("skrip #! 711 ditolak (harus bisa dibaca); program biasa 711 dan skrip 755 lolos", async () => {
    await register("api");
    await assert.rejects(
      deployApi(makeArchive(env.root, manifest(), BINARY_FILES, {}, { api: 0o711 })),
      /^DeployError: file start "api" tidak bisa dijalankan user app-api \(izin 711\): release milik root, jadi skrip #! harus bisa dibaca dan dijalankan semua user; tambahkan "chmod 755 api" di build$/,
    );
    await deployApi(makeArchive(env.root, manifest(), ELF, {}, { api: 0o711 }));
    await deployApi(makeArchive(env.root, manifest(), BINARY_FILES, {}, { api: 0o755 }), SHA2);
  });

  it("worker dan release memakai aturan yang sama", async () => {
    await register("api");
    const withWorker = binaryManifest("api", { workers: { jobs: { start: ["./jobs"] } } });
    await assert.rejects(
      deployApi(makeArchive(env.root, withWorker, { ...BINARY_FILES, jobs: "#!/bin/sh\n" }, {}, { api: 0o755, jobs: 0o750 })),
      /file workers\.jobs "jobs" tidak bisa dijalankan user app-api \(izin 750\)/,
    );
  });

  it("file program symlink ke luar paket ditolak", async () => {
    await register("api");
    const archive = makeArchive(env.root, manifest(), {}, { api: "/bin/sh" });
    await assert.rejects(
      deploy({ paths: env.paths, sys: fakeSystem().sys, name: "api", sha: SHA1, archive, stableMs: 0 }),
      /file start "api" menunjuk ke luar paket/,
    );
  });

  it("tidak memeriksa runtime", async () => {
    await register("api");
    const archive = makeArchive(env.root, manifest(), BINARY_FILES, {}, { api: 0o755 });
    const fake = fakeSystem();
    await deploy({ paths: env.paths, sys: fake.sys, name: "api", sha: SHA1, archive, healthTimeoutMs: 5_000, stableMs: 0 });
    assert.ok(!fake.calls.some((c) => c.includes("--version") || c.includes("php-cli")));
  });
});

describe("deploy app python", () => {
  it("service python3.<versi> dari vendor/, health check, Caddy reverse proxy", async () => {
    await register("tools");
    const fake = fakeSystem();
    await run("tools", SHA1, pythonManifest("tools", { memory: "350M" }), fake, PYTHON_FILES);
    const app = appPaths(env.paths, "tools");
    assert.ok(fake.calls.includes("/usr/bin/python3.12 --version"));
    const dropIn = fs.readFileSync(app.dropIn, "utf8");
    assert.match(dropIn, /^ExecStart=\/usr\/bin\/python3\.12 -m gunicorn --bind 127\.0\.0\.1:4700 tools_work\.web\.wsgi:app$/m);
    assert.match(dropIn, /^Environment=PYTHONPATH=vendor PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 MALLOC_ARENA_MAX=2$/m);
    assert.match(dropIn, /^MemoryMax=350M$/m);
    assert.ok(fake.calls.includes("systemctl restart app@tools.service"));
    assert.match(fs.readFileSync(app.site, "utf8"), /reverse_proxy 127\.0\.0\.1:4700/);
    assert.equal(readState(app, "tools").current?.sha, SHA1);
  });

  it("versi Python server beda atau tidak terpasang → ditolak sebelum app disentuh", async () => {
    await register("tools");
    const older = fakeSystem({ pythonVersion: "Python 3.11.9" });
    await assert.rejects(
      run("tools", SHA1, pythonManifest("tools"), older, PYTHON_FILES),
      /server belum punya Python 3\.12\. Jalankan: sudo app runtime add python 3\.12/,
    );
    const missing = fakeSystem({ pythonVersion: null });
    await assert.rejects(
      run("tools", SHA1, pythonManifest("tools"), missing, PYTHON_FILES),
      /server belum punya Python 3\.12\. Jalankan: sudo app runtime add python 3\.12/,
    );
    for (const fake of [older, missing]) assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")));
  });

  it("start berupa file .py harus ada di paket", async () => {
    await register("tools");
    const manifest = pythonManifest("tools", { start: ["python", "app.py"] });
    await assert.rejects(run("tools", SHA1, manifest, fakeSystem(), PYTHON_FILES), /file start "app\.py" tidak ada di paket/);
    await run("tools", SHA2, manifest, fakeSystem(), { ...PYTHON_FILES, "app.py": "print('hi')\n" });
  });
});

describe("deploy situs statis", () => {
  it("tanpa service systemd; Caddy menyajikan folder root", async () => {
    await register("situs");
    const fake = fakeSystem();
    const manifest = { name: "situs", type: "static", domains: ["contoh.com"], package: ["dist"], root: "dist" };
    await run("situs", SHA1, manifest, fake, { "dist/index.html": "<h1>hai</h1>" });
    const app = appPaths(env.paths, "situs");
    assert.match(fs.readFileSync(app.site, "utf8"), new RegExp(`root \\* ${app.current}/dist`));
    assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")));
    assert.equal(fs.existsSync(app.dropIn), false);
  });

  it("tanpa index.html ditolak", async () => {
    await register("situs");
    const manifest = { name: "situs", type: "static", domains: ["contoh.com"], package: ["dist"], root: "dist" };
    await assert.rejects(run("situs", SHA1, manifest, fakeSystem(), { "dist/a.html": "x" }), /index\.html/);
  });

  // Caddy file_server mengikuti symlink: tanpa cek ini, paket statis bisa menyajikan file apa pun
  // yang bisa dibaca user caddy (mis. private key TLS semua domain di /var/lib/caddy).
  const STATIC = { name: "situs", type: "static", domains: ["contoh.com"], package: ["dist"], root: "dist" };
  const INDEX = { "dist/index.html": "<h1>hai</h1>" };

  /**
   * @param {Record<string, string>} links
   */
  function runWithLinks(links) {
    const archive = makeArchive(env.root, STATIC, INDEX, links);
    return deploy({ paths: env.paths, sys: fakeSystem().sys, name: "situs", sha: SHA1, archive, healthTimeoutMs: 5_000, stableMs: 0 });
  }

  it("symlink ke luar release ditolak sebelum app disentuh", async () => {
    await register("situs");
    const outside = path.join(env.root, "rahasia.key");
    fs.writeFileSync(outside, "PRIVATE KEY");
    await assert.rejects(
      runWithLinks({ "dist/kunci.key": outside }),
      (error) => error instanceof DeployError && /symlink/.test(error.message) && /dist\/kunci\.key/.test(error.message),
    );
    const app = appPaths(env.paths, "situs");
    assert.equal(fs.existsSync(app.current), false);
    assert.equal(fs.existsSync(app.site), false);
  });

  it("symlink berantai yang keluar lewat '..' juga ditolak (dicek dengan path asli, bukan teks path)", async () => {
    await register("situs");
    // dist/a/b/naik → dist; dist/lolos → a/b/naik/../.. = folder releases/ (di luar release).
    await assert.rejects(
      runWithLinks({ "dist/a/b/naik": "../..", "dist/lolos": "a/b/naik/../.." }),
      (error) => error instanceof DeployError && /dist\/lolos/.test(error.message),
    );
  });

  it("symlink yang tetap di dalam release boleh", async () => {
    await register("situs");
    await runWithLinks({ "dist/terbaru.html": "index.html" });
    assert.equal(fs.existsSync(appPaths(env.paths, "situs").current), true);
  });
});

describe("releaseName", () => {
  it("waktu UTC + 12 karakter sha", () => {
    assert.equal(releaseName(new Date("2026-11-24T10:05:09.000Z"), SHA1), "20261124100509-a1b2c3d4e5f6");
  });
});

describe("deploy + DNS Cloudflare", () => {
  const TOKEN = "cf-token-rahasia-123";
  const SERVER_IP = "203.0.113.10";

  /** @param {NonNullable<Parameters<typeof fakeCloudflare>[0]>} [opts] */
  function setupDns(opts = {}) {
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    return fakeCloudflare({ records: stackfolioRecords(), ...opts });
  }

  /**
   * @param {string} sha
   * @param {string[]} domains
   * @param {ReturnType<typeof fakeSystem>} fake
   * @param {ReturnType<typeof fakeCloudflare>} cf
   */
  function runDns(sha, domains, fake, cf) {
    const archive = makeArchive(env.root, nodeManifest("words", { domains }), NODE_FILES);
    return deploy({ paths: env.paths, sys: fake.sys, name: "words", sha, archive, healthTimeoutMs: 5_000, stableMs: 0, cloudflare: cf.factory });
  }

  /** @param {ReturnType<typeof fakeCloudflare>} cf @param {string} name */
  const has = (cf, name) => cf.records.some((r) => r.name === name && r.type === "CNAME" && r.comment === "server-platform: app words");

  /** @param {ReturnType<typeof fakeSystem>} fake */
  const assertCleanLogs = (fake) => {
    const text = fake.logs.join("\n");
    assert.ok(!text.includes(SERVER_IP) && !text.includes(TOKEN), text);
  };

  it("deploy pertama membuat CNAME domain app, log tanpa IP dan token", async () => {
    await register("words");
    const cf = setupDns();
    const fake = fakeSystem();
    await runDns(SHA1, ["words.stackfolio.web.id"], fake, cf);
    assert.ok(has(cf, "words.stackfolio.web.id"));
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA1);
    assert.ok(fake.logs.some((l) => l.includes("[dns] words.stackfolio.web.id: dibuat")));
    assertCleanLogs(fake);
  });

  it("SSL Flexible menolak deploy sebelum app disentuh; versi lama tetap aktif", async () => {
    await register("words");
    /** @type {Record<string, string>} */
    const ssl = { z1: "strict" };
    const cf = setupDns({ ssl });
    await runDns(SHA1, ["words.stackfolio.web.id"], fakeSystem(), cf);
    ssl.z1 = "flexible";
    const fake = fakeSystem();
    await assert.rejects(runDns(SHA2, ["words.stackfolio.web.id", "baru.stackfolio.web.id"], fake, cf), (/** @type {unknown} */ err) => err instanceof DeployError && /flexible/i.test(err.message));
    assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")));
    const app = appPaths(env.paths, "words");
    assert.equal(fs.readdirSync(app.releases).length, 1);
    assert.equal(readState(app, "words").current?.sha, SHA1);
    assert.ok(!has(cf, "baru.stackfolio.web.id"));
  });

  it("Cloudflare tidak bisa dihubungi: deploy tetap jalan, dengan peringatan dns-sync", async () => {
    await register("words");
    const cf = setupDns({ down: true });
    const fake = fakeSystem();
    await runDns(SHA1, ["words.stackfolio.web.id"], fake, cf);
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA1);
    assert.ok(fake.logs.some((l) => l.includes("sudo app dns-sync words")));
    assertCleanLogs(fake);
  });

  it("tanpa dns.json: deploy seperti biasa, satu baris info", async () => {
    await register("words");
    const cf = fakeCloudflare();
    const fake = fakeSystem();
    await runDns(SHA1, ["words.stackfolio.web.id"], fake, cf);
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA1);
    assert.ok(fake.logs.some((l) => l.includes("belum diatur")));
    assert.deepEqual(cf.calls, []);
  });

  it("domain yang dibuang dari deploy.json: record-nya dihapus setelah deploy berhasil", async () => {
    await register("words");
    const cf = setupDns();
    await runDns(SHA1, ["words.stackfolio.web.id", "kata.stackfolio.web.id"], fakeSystem(), cf);
    assert.ok(has(cf, "kata.stackfolio.web.id"));
    const fake = fakeSystem();
    await runDns(SHA2, ["words.stackfolio.web.id"], fake, cf);
    assert.ok(!has(cf, "kata.stackfolio.web.id"));
    assert.ok(has(cf, "words.stackfolio.web.id"));
    assertCleanLogs(fake);
  });

  it("deploy gagal health check: record baru tetap ada, record lama tidak dihapus", async () => {
    await register("words");
    const cf = setupDns();
    await runDns(SHA1, ["words.stackfolio.web.id", "kata.stackfolio.web.id"], fakeSystem(), cf);
    const failing = fakeSystem({ health: () => 500 });
    await assert.rejects(runDns(SHA2, ["words.stackfolio.web.id", "baru.stackfolio.web.id"], failing, cf));
    assert.ok(has(cf, "baru.stackfolio.web.id"));
    assert.ok(has(cf, "kata.stackfolio.web.id"));
  });

  it("rollback tidak memanggil Cloudflare; domain yang kembali diberi saran dns-sync", async () => {
    await register("words");
    const cf = setupDns();
    await runDns(SHA1, ["words.stackfolio.web.id", "kata.stackfolio.web.id"], fakeSystem(), cf);
    await runDns(SHA2, ["words.stackfolio.web.id"], fakeSystem(), cf);
    const before = cf.calls.length;
    const fake = fakeSystem();
    await rollback({ paths: env.paths, sys: fake.sys, name: "words", healthTimeoutMs: 5_000, stableMs: 0, cloudflare: cf.factory });
    assert.equal(cf.calls.length, before);
    assert.ok(fake.logs.some((l) => l.includes("kata.stackfolio.web.id") && l.includes("sudo app dns-sync words")));
  });
});

describe("workers dan release", () => {
  const QUEUE = { queue: { start: ["php", "artisan", "queue:work", "--max-time=3600"] } };
  const MAIL = { mail: { start: ["php", "artisan", "mail:work"] } };
  const workerDropIn = (/** @type {string} */ worker) =>
    path.join(env.paths.systemdDir, `app-worker@toko:${worker}.service.d`, "10-deploy.conf");

  it("worker dipasang: drop-in per worker, enable, restart, user app", async () => {
    await register("toko");
    const fake = fakeSystem();
    await run("toko", SHA1, phpManifest("toko", { workers: QUEUE }), fake, PHP_FILES);
    const dropIn = fs.readFileSync(workerDropIn("queue"), "utf8");
    assert.ok(dropIn.includes("User=app-toko"));
    assert.ok(dropIn.includes(`ExecStart=${env.paths.runtimes}/php/8.4/php artisan queue:work --max-time=3600\n`), dropIn);
    assert.ok(dropIn.includes(`Environment=PHP_BINARY=${env.paths.runtimes}/php/8.4/php\n`), dropIn);
    assert.ok(fake.calls.includes("systemctl enable --quiet app-worker@toko:queue.service"));
    assert.ok(fake.calls.includes("systemctl restart app-worker@toko:queue.service"));
  });

  it("Caddy di-reload sebelum worker di-restart", async () => {
    await register("toko");
    const fake = fakeSystem();
    await run("toko", SHA1, phpManifest("toko", { workers: QUEUE }), fake, PHP_FILES);
    const reload = fake.calls.indexOf("systemctl reload caddy");
    const restart = fake.calls.indexOf("systemctl restart app-worker@toko:queue.service");
    assert.ok(reload >= 0 && restart > reload, fake.calls.join("\n"));
  });

  it("worker yang dihapus dari deploy.json dihentikan dan drop-in-nya dibuang", async () => {
    await register("toko");
    await run("toko", SHA1, phpManifest("toko", { workers: { ...QUEUE, ...MAIL } }), fakeSystem(), PHP_FILES);
    assert.ok(fs.existsSync(workerDropIn("mail")));
    const fake = fakeSystem();
    await run("toko", SHA2, phpManifest("toko", { workers: QUEUE }), fake, PHP_FILES);
    assert.equal(fs.existsSync(path.dirname(workerDropIn("mail"))), false);
    assert.ok(fs.existsSync(workerDropIn("queue")));
    assert.ok(fake.calls.includes("systemctl disable --now --quiet app-worker@toko:mail.service"));
  });

  it("worker mati setelah start → app dan worker kembali ke release sebelumnya", async () => {
    await register("toko");
    await run("toko", SHA1, phpManifest("toko", { workers: QUEUE }), fakeSystem(), PHP_FILES);
    const app = appPaths(env.paths, "toko");
    const oldDropIn = fs.readFileSync(workerDropIn("queue"), "utf8");
    const oldCurrent = fs.readlinkSync(app.current);
    const fake = fakeSystem({ restarts: (u) => (u.startsWith("app-worker@") ? 1 : 0) });
    await assert.rejects(
      run("toko", SHA2, phpManifest("toko", { workers: { queue: { start: ["php", "artisan", "queue:work"], memory: "200M" } } }), fake, PHP_FILES),
      /worker queue berhenti setelah start \(sudo app logs toko --worker queue\)/,
    );
    assert.equal(fs.readlinkSync(app.current), oldCurrent);
    assert.equal(fs.readFileSync(workerDropIn("queue"), "utf8"), oldDropIn);
    assert.equal(readState(app, "toko").history.at(-1)?.result, "failed");
  });

  it("release dijalankan sebelum versi baru aktif, di folder release baru", async () => {
    await register("toko");
    const fake = fakeSystem();
    await run("toko", SHA1, phpManifest("toko", { release: ["php", "artisan", "migrate", "--force"] }), fake, PHP_FILES);
    const app = appPaths(env.paths, "toko");
    const runIndex = fake.calls.findIndex((c) => c.startsWith("systemd-run "));
    const restartIndex = fake.calls.indexOf("systemctl restart app@toko.service");
    assert.ok(runIndex >= 0 && runIndex < restartIndex, fake.calls.join("\n"));
    const call = fake.calls[runIndex] ?? "";
    assert.ok(call.includes(`WorkingDirectory=${app.releases}${path.sep}`), call);
    assert.ok(call.includes("RuntimeMaxSec=600"), call);
    assert.ok(call.includes("--uid=app-toko"), call);
    assert.ok(call.includes(` --setenv=PHP_BINARY=${env.paths.runtimes}/php/8.4/php `), call);
    assert.ok(call.endsWith(` -- ${env.paths.runtimes}/php/8.4/php artisan migrate --force`), call);
    assert.ok(fake.logs.some((l) => l.startsWith("[release] $ php artisan migrate --force")));
  });

  it("release gagal → deploy dibatalkan, app lama tidak disentuh", async () => {
    await register("toko");
    await run("toko", SHA1, phpManifest("toko"), fakeSystem(), PHP_FILES);
    const app = appPaths(env.paths, "toko");
    const oldCurrent = fs.readlinkSync(app.current);
    const releases = fs.readdirSync(app.releases).length;
    const fake = fakeSystem({
      runHook: (cmd) => (cmd === "systemd-run" ? { status: 1, stdout: "", stderr: "SQLSTATE gagal\n" } : undefined),
    });
    await assert.rejects(
      run("toko", SHA2, phpManifest("toko", { release: ["php", "artisan", "migrate"] }), fake, PHP_FILES),
      /perintah release gagal \(kode 1\); versi lama tetap jalan/,
    );
    assert.equal(fs.readlinkSync(app.current), oldCurrent);
    assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart app@")));
    assert.equal(fs.readdirSync(app.releases).length, releases);
    assert.equal(readState(app, "toko").history.at(-1)?.result, "failed");
    assert.ok(fake.logs.some((l) => l.includes("[release] SQLSTATE gagal")));
  });

  it("rollback mengembalikan daftar worker release sebelumnya", async () => {
    await register("toko");
    await run("toko", SHA1, phpManifest("toko", { workers: QUEUE }), fakeSystem(), PHP_FILES);
    await run("toko", SHA2, phpManifest("toko", { workers: { ...QUEUE, ...MAIL } }), fakeSystem(), PHP_FILES);
    assert.ok(fs.existsSync(workerDropIn("mail")));
    await rollback({ paths: env.paths, sys: fakeSystem().sys, name: "toko", healthTimeoutMs: 5_000, stableMs: 0 });
    assert.equal(fs.existsSync(path.dirname(workerDropIn("mail"))), false);
    assert.ok(fs.existsSync(workerDropIn("queue")));
  });

  it("restart app menyalakan ulang worker", async () => {
    await register("toko");
    await run("toko", SHA1, phpManifest("toko", { workers: QUEUE }), fakeSystem(), PHP_FILES);
    const fake = fakeSystem();
    await restartApp({ paths: env.paths, sys: fake.sys, name: "toko", healthTimeoutMs: 5_000, stableMs: 0 });
    assert.ok(fake.calls.includes("systemctl restart app-worker@toko:queue.service"));
  });

  it("app tanpa workers dan release tidak memanggil systemd-run maupun app-worker", async () => {
    await register("words");
    const fake = fakeSystem();
    await run("words", SHA1, nodeManifest("words"), fake);
    assert.ok(!fake.calls.some((c) => c.startsWith("systemd-run") || c.includes("app-worker")), fake.calls.join("\n"));
  });

  it("file worker tidak ada di paket ditolak dengan label workers.<nama>", async () => {
    await register("toko");
    const manifest = phpManifest("toko", { workers: { queue: { start: ["php", "worker.php"] } } });
    await assert.rejects(run("toko", SHA1, manifest, fakeSystem(), PHP_FILES), /file workers\.queue "worker\.php" tidak ada di paket/);
  });

  it("app binary: file release tanpa bit executable ditolak dengan label release", async () => {
    await register("api");
    const archive = makeArchive(env.root, binaryManifest("api", { release: ["./migrate"] }), { ...BINARY_FILES, migrate: "#!/bin/sh\n" }, {}, { api: 0o755, migrate: 0o644 });
    await assert.rejects(
      deploy({ paths: env.paths, sys: fakeSystem().sys, name: "api", sha: SHA1, archive, stableMs: 0 }),
      /file release "migrate" tidak bisa dijalankan/,
    );
  });
});
