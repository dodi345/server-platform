// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { RuntimeError } from "../lib/errors.js";
import {
  formatRuntime,
  parseRuntime,
  parseRuntimeList,
  phpBinary,
  readCatalog,
  readSetup,
  resolveCommand,
  runtimeLabel,
  serviceArgv,
  writeSetup,
} from "../lib/runtime.js";
import { createTestEnv } from "./helpers.js";

/** @param {string} text */
const errOf = (text) => {
  try {
    parseRuntimeList(text);
  } catch (e) {
    assert.ok(e instanceof RuntimeError);
    return e.message;
  }
  return "";
};

describe("runtime", () => {
  it("parseRuntimeList: daftar, none, ganda, dan pesan error", () => {
    assert.deepEqual(parseRuntimeList("none"), []);
    assert.deepEqual(parseRuntimeList(""), []);
    const list = parseRuntimeList("node:24,php:8.6,go,node:24");
    assert.deepEqual(list, [
      { lang: "node", version: "24" },
      { lang: "php", version: "8.6" },
      { lang: "go", version: null },
    ]);
    assert.deepEqual(list.map(formatRuntime), ["node:24", "php:8.6", "go"]);
    assert.deepEqual(list.map(runtimeLabel), ["Node 24", "PHP 8.6", "Go"]);
    assert.equal(errOf("php:8.4"), "PHP 8.4 tidak didukung (pilihan: 8.6)");
    assert.equal(errOf("ruby"), "bahasa tidak dikenal: ruby");
    assert.equal(errOf("node:18"), "Node 18 tidak didukung (pilihan: 22, 24)");
    assert.equal(errOf("node"), "versi wajib untuk node, mis. node:24");
    assert.equal(errOf("go:1.22"), "go ditulis tanpa versi");
  });

  it("readCatalog sama dengan isi lib/runtimes.txt", () => {
    const c = readCatalog();
    assert.deepEqual(c.node, ["22", "24"]);
    assert.deepEqual(c.go, []);
    const raw = fs.readFileSync(new URL("../lib/runtimes.txt", import.meta.url), "utf8");
    assert.equal(Object.keys(c).length, raw.split("\n").filter((l) => l.trim()).length);
  });

  it("resolveCommand: runtime per tipe app", () => {
    const env = createTestEnv();
    try {
      const { paths } = env;
      const dir = "/srv/apps/api/current";
      /** @type {any} */
      const node = { type: "node", node: "24" };
      assert.deepEqual(resolveCommand(paths, dir, node, ["node", "a.js"]), [`${paths.runtimes}/node/24/bin/node`, "a.js"]);
      /** @type {any} */
      const py = { type: "python", python: "3.12" };
      assert.deepEqual(resolveCommand(paths, dir, py, ["node", "x"]), [paths.nodeBin, "x"]);
      assert.deepEqual(resolveCommand(paths, dir, py, ["python", "-m", "g"]), [`${paths.pythonPrefix}3.12`, "-m", "g"]);
      /** @type {any} */
      const php = { type: "php", php: "8.4" };
      // Pembungkus php (frankenphp php-cli) di symlink versi: sama dengan PHP_BINARY untuk proses anak PHP.
      assert.deepEqual(resolveCommand(paths, dir, php, ["php", "artisan", "q"]), [`${paths.runtimes}/php/8.4/php`, "artisan", "q"]);
      assert.equal(phpBinary(paths, "8.4"), `${paths.runtimes}/php/8.4/php`);
      /** @type {any} */
      const bin = { type: "binary" };
      assert.deepEqual(resolveCommand(paths, dir, bin, ["./api", "--port", "4900"]), [`${dir}/api`, "--port", "4900"]);
      assert.deepEqual(resolveCommand(paths, dir, bin, ["././bin/api"]), [`${dir}/bin/api`]);
      assert.deepEqual(resolveCommand(paths, dir, bin, ["/usr/bin/env", "x"]), ["/usr/bin/env", "x"]);
      // start/worker/release: nama tanpa "/" = file di release (manifest membuang "./").
      assert.deepEqual(resolveCommand(paths, dir, bin, ["migrate", "up"]), [`${dir}/migrate`, "up"]);
    } finally {
      env.cleanup();
    }
  });

  it("resolveCommand untuk app exec di app binary: hanya path dengan \"/\" yang dicari di release", () => {
    const env = createTestEnv();
    try {
      const { paths } = env;
      const dir = "/srv/apps/api/current";
      /** @type {any} */
      const bin = { type: "binary" };
      const exec = { exec: true };
      assert.deepEqual(resolveCommand(paths, dir, bin, ["ls", "-la"], exec), ["ls", "-la"]);
      assert.deepEqual(resolveCommand(paths, dir, bin, ["./api", "--version"], exec), [`${dir}/api`, "--version"]);
      assert.deepEqual(resolveCommand(paths, dir, bin, ["bin/tool"], exec), [`${dir}/bin/tool`]);
      assert.deepEqual(resolveCommand(paths, dir, bin, ["/usr/bin/env", "x"], exec), ["/usr/bin/env", "x"]);
      assert.deepEqual(resolveCommand(paths, dir, bin, ["node", "x.js"], exec), [paths.nodeBin, "x.js"]);
    } finally {
      env.cleanup();
    }
  });

  it("serviceArgv: php mode root menjalankan frankenphp run dengan config di release", () => {
    const env = createTestEnv();
    try {
      const { paths } = env;
      const dir = "/srv/apps/site/current";
      /** @type {any} */
      const root = { type: "php", php: "8.4", root: "public", start: null };
      assert.deepEqual(serviceArgv(paths, dir, root), [
        `${paths.runtimes}/php/8.4/frankenphp`,
        "run",
        "--config",
        `${dir}/.server-platform/frankenphp.caddy`,
        "--adapter",
        "caddyfile",
      ]);
      /** @type {any} */
      const node = { type: "node", node: "22", start: ["node", "s.js"] };
      assert.deepEqual(serviceArgv(paths, dir, node), [`${paths.runtimes}/node/22/bin/node`, "s.js"]);
    } finally {
      env.cleanup();
    }
  });

  it("setup.json: tidak ada = exists false; tulis lalu baca sama; mode 600", () => {
    const env = createTestEnv();
    try {
      const { paths } = env;
      assert.deepEqual(readSetup(paths), { runtimes: [], exists: false });
      writeSetup(paths, parseRuntimeList("php:8.6,node:24,go"));
      assert.deepEqual(JSON.parse(fs.readFileSync(paths.setupConfig, "utf8")), { runtimes: ["go", "node:24", "php:8.6"] });
      const back = readSetup(paths);
      assert.equal(back.exists, true);
      assert.deepEqual(back.runtimes.map(formatRuntime), ["go", "node:24", "php:8.6"]);
      assert.equal(fs.statSync(paths.setupConfig).mode & 0o777, 0o600);
    } finally {
      env.cleanup();
    }
  });

  it("readSetup: entri yang sudah tidak ada di runtimes.txt tetap dibaca (server lama); yang rusak ditolak", () => {
    const env = createTestEnv();
    try {
      const { paths } = env;
      fs.mkdirSync(path.dirname(paths.setupConfig), { recursive: true });
      const write = (/** @type {string[]} */ runtimes) => fs.writeFileSync(paths.setupConfig, JSON.stringify({ runtimes }));
      write(["node:20", "php:8.4", "python:3.11", "go", "node:20"]);
      assert.deepEqual(readSetup(paths).runtimes.map(formatRuntime), ["node:20", "php:8.4", "python:3.11", "go"]);
      write(["ruby:3.3"]);
      assert.throws(() => readSetup(paths), (e) => e instanceof RuntimeError && e.message === `${paths.setupConfig}: bahasa tidak dikenal: ruby`);
      write(["node:24.1"]);
      assert.throws(() => readSetup(paths), (e) => e instanceof RuntimeError && /versi Node tidak valid: "24\.1"/.test(e.message));
    } finally {
      env.cleanup();
    }
  });

  it("parseRuntime: tanpa cek katalog untuk runtime yang mungkin sudah terpasang", () => {
    assert.deepEqual(parseRuntime("php:8.4"), { lang: "php", version: "8.4" });
    assert.deepEqual(parseRuntime("go"), { lang: "go", version: null });
    assert.throws(() => parseRuntime("php:8.4", { supported: true }), /PHP 8\.4 tidak didukung/);
    assert.throws(() => parseRuntime("python:3"), /versi Python tidak valid: "3"/);
  });
});
