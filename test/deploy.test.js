// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { main } from "../lib/cli.js";
import { DeployError, deploy, KEEP_RELEASES, releaseName, rollback } from "../lib/deploy.js";
import { writeDnsConfig } from "../lib/dns.js";
import { appPaths, readState } from "../lib/registry.js";
import {
  createTestEnv,
  fakeCloudflare,
  fakeSystem,
  makeArchive,
  NODE_FILES,
  nodeManifest,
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
    assert.match(fs.readFileSync(app.dropIn, "utf8"), /^ExecStart=\/usr\/bin\/node dist\/server\.js$/m);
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
      [nodeManifest("words"), NODE_FILES, /Node 24, server punya v22/, { nodeVersion: "v22.1.0" }],
      [nodeManifest("words"), { ...NODE_FILES, "data/app.db": "x" }, /folder "data" ada di paket/],
      [nodeManifest("words", { start: ["node", "dist/tidak-ada.js"] }), NODE_FILES, /tidak ada di paket/],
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
      /deploy\.json minta Python 3\.12, server punya Python 3\.11\.9 di \/usr\/bin\/python3\.12/,
    );
    const missing = fakeSystem({ pythonVersion: null });
    await assert.rejects(
      run("tools", SHA1, pythonManifest("tools"), missing, PYTHON_FILES),
      /server tidak punya \/usr\/bin\/python3\.12/,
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
