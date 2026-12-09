// @ts-check
// Lingkungan test: folder sementara sebagai "/" server, dan System palsu
// (systemctl/caddy/useradd/chown dicatat saja; tar dan ssh-keygen sungguhan).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CloudflareError } from "../lib/cloudflare.js";
import { platformPaths, realRun } from "../lib/system.js";

/** @typedef {import("../lib/system.js").System} System */

/**
 * @typedef {object} FakeOptions
 * @property {(url: string) => number} [health] status HTTP per panggilan (default 200)
 * @property {boolean} [caddyValid]
 * @property {string | null} [nodeVersion] output `node --version`; null = tidak terpasang
 * @property {string | null} [phpVersion] jawaban pembungkus `<runtimes>/php/<versi>/php -r` (mayor.minor, default "8.4"); null = tidak terpasang
 * @property {string | null} [pythonVersion] output `python3.x --version`; null = tidak terpasang
 * @property {(unit: string) => string} [activeState] hasil `systemctl is-active` per unit
 * @property {(unit: string) => number} [restarts] NRestarts (restart otomatis karena crash) per unit
 * @property {(cmd: string, args: string[]) => import("../lib/system.js").RunResult | undefined} [runHook] paksa hasil perintah tertentu (undefined = biasa)
 */

export function createTestEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "server-platform-test-"));
  const paths = platformPaths(root);
  fs.mkdirSync(path.dirname(paths.deployAuthorizedKeys), { recursive: true });
  fs.mkdirSync(path.dirname(paths.hostKey), { recursive: true });
  fs.mkdirSync(paths.caddySites, { recursive: true });
  fs.writeFileSync(paths.caddyfile, "import sites/*.caddy\n");
  const hostKey = path.join(path.dirname(paths.hostKey), "ssh_host_ed25519_key");
  realRun("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostKey]);
  return {
    root,
    paths,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** @param {FakeOptions} [options] */
export function fakeSystem(options = {}) {
  /** @type {string[]} */
  const calls = [];
  /** @type {string[]} */
  const logs = [];
  let clock = Date.parse("2026-11-24T10:00:00.000Z");
  /** @type {System} */
  const sys = {
    run: (cmd, args, opts) => {
      calls.push([cmd, ...args].join(" "));
      const forced = options.runHook?.(cmd, args);
      if (forced !== undefined) return forced;
      if (cmd === "tar" || cmd === "ssh-keygen") return realRun(cmd, args, opts);
      const ok = (/** @type {string} */ stdout = "") => ({ status: 0, stdout, stderr: "" });
      if (cmd.endsWith("/node") && args[0] === "--version") {
        if (options.nodeVersion === null) return { status: 127, stdout: "", stderr: `${cmd}: not found` };
        return ok(`${options.nodeVersion ?? "v24.11.1"}\n`);
      }
      if (cmd.endsWith("/php") && args[0] === "-r") {
        if (options.phpVersion === null) return { status: 127, stdout: "", stderr: `${cmd}: not found` };
        return ok(options.phpVersion ?? "8.4");
      }
      if (/\/python3\.\d+$/.test(cmd) && args[0] === "--version") {
        if (options.pythonVersion === null) return { status: 127, stdout: "", stderr: `${cmd}: not found` };
        return ok(`${options.pythonVersion ?? "Python 3.12.3"}\n`);
      }
      if (cmd === "systemctl" && args[0] === "is-active") return ok(`${options.activeState?.(args[1] ?? "") ?? "active"}\n`);
      if (cmd === "systemctl" && args[0] === "show" && args.includes("--value")) return ok(`${options.restarts?.(args.at(-1) ?? "") ?? 0}\n`);
      if (cmd === "systemctl" && args[0] === "show") {
        return ok(
          "ActiveState=active\nSubState=running\nNRestarts=0\nMemoryCurrent=52428800\nCPUUsageNSec=1500000000\nActiveEnterTimestamp=Tue 2026-11-24 10:00:00 UTC\n",
        );
      }
      if (cmd === "caddy" && options.caddyValid === false) return { status: 1, stdout: "", stderr: "Error: adapting config" };
      if (cmd === "id") return { status: 1, stdout: "", stderr: "no such user" };
      if (cmd === "hostname") return ok("203.0.113.10 10.0.0.5\n");
      if (cmd === "journalctl") return ok("baris log aplikasi\n");
      return ok();
    },
    httpStatus: async (url) => options.health?.(url) ?? 200,
    sleep: async () => {},
    now: () => {
      clock += 1000;
      return new Date(clock);
    },
    log: (message) => logs.push(message),
  };
  return { sys, calls, logs };
}

/**
 * Buat paket tar.gz seperti hasil workflow: deploy.json + file.
 * @param {string} dir folder kerja
 * @param {Record<string, unknown>} manifest
 * @param {Record<string, string>} files path relatif → isi
 * @param {Record<string, string>} [links] path relatif → target symlink (apa adanya)
 * @param {Record<string, number>} [modes] path relatif → mode (chmod sebelum tar)
 */
export function makeArchive(dir, manifest, files, links = {}, modes = {}) {
  const src = fs.mkdtempSync(path.join(dir, "src-"));
  fs.writeFileSync(path.join(src, "deploy.json"), JSON.stringify(manifest));
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(src, file)), { recursive: true });
    fs.writeFileSync(path.join(src, file), content);
  }
  for (const [file, target] of Object.entries(links)) {
    fs.mkdirSync(path.dirname(path.join(src, file)), { recursive: true });
    fs.symlinkSync(target, path.join(src, file));
  }
  for (const [file, mode] of Object.entries(modes)) fs.chmodSync(path.join(src, file), mode);
  const archive = path.join(dir, `${path.basename(src)}.tgz`);
  const result = realRun("tar", ["-czf", archive, "-C", src, "."]);
  if (result.status !== 0) throw new Error(result.stderr);
  return archive;
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} [overrides]
 */
export function nodeManifest(name, overrides = {}) {
  return {
    name,
    type: "node",
    domains: [`${name}.stackfolio.web.id`],
    node: "24",
    build: "npm ci && npm run build",
    package: ["dist", "package.json"],
    port: 4300,
    start: ["node", "dist/server.js"],
    health: "/api/health",
    shared: ["data"],
    ...overrides,
  };
}

export const NODE_FILES = { "dist/server.js": "console.log('hi')\n", "package.json": "{}\n" };

/**
 * App Python seperti compress-img: dependency di vendor/ (pip install --target), gunicorn sebagai modul.
 * @param {string} name
 * @param {Record<string, unknown>} [overrides]
 */
export function pythonManifest(name, overrides = {}) {
  return {
    name,
    type: "python",
    domains: [`${name}.stackfolio.web.id`],
    python: "3.12",
    build: 'python -m pip install --target vendor ".[server]"',
    package: ["vendor"],
    port: 4700,
    start: ["python", "-m", "gunicorn", "--bind", "127.0.0.1:4700", "tools_work.web.wsgi:app"],
    health: "/api/health",
    ...overrides,
  };
}

export const PYTHON_FILES = { "vendor/tools_work/__init__.py": "\n", "vendor/gunicorn/__init__.py": "\n" };

/**
 * App PHP mode root (FrankenPHP melayani folder public/).
 * @param {string} name
 * @param {Record<string, unknown>} [overrides]
 */
export function phpManifest(name, overrides = {}) {
  return {
    name,
    type: "php",
    domains: [`${name}.stackfolio.web.id`],
    php: "8.4",
    build: "composer install --no-dev",
    package: ["public", "artisan"],
    port: 4800,
    root: "public",
    health: "/",
    ...overrides,
  };
}

export const PHP_FILES = { "public/index.php": "<?php echo 'ok';\n", artisan: "<?php\n" };

/**
 * App binary (hasil kompilasi, mis. Go).
 * @param {string} name
 * @param {Record<string, unknown>} [overrides]
 */
export function binaryManifest(name, overrides = {}) {
  return {
    name,
    type: "binary",
    domains: [`${name}.stackfolio.web.id`],
    build: "go build -o api .",
    package: ["api"],
    port: 4900,
    start: ["./api", "--port", "4900"],
    health: "/health",
    ...overrides,
  };
}

export const BINARY_FILES = { api: "#!/bin/sh\n" };

/** @typedef {import("../lib/cloudflare.js").Zone} Zone */
/** @typedef {import("../lib/cloudflare.js").DnsRecord & { zoneId: string }} ZoneRecord */

/**
 * Cloudflare palsu di memori, dengan aturan yang sama seperti aslinya: CNAME tidak boleh
 * berdampingan dengan record lain (A/AAAA/CNAME) di nama yang sama.
 * @param {{ zones?: Zone[], records?: ZoneRecord[], ssl?: Record<string, string>, down?: boolean, downMessage?: string }} [opts]
 *   ssl: mode per zoneId (default "strict"; "unreadable" = sslMode melempar 403)
 */
export function fakeCloudflare(opts = {}) {
  const zones = opts.zones ?? [{ id: "z1", name: "stackfolio.web.id", status: "active" }];
  const ssl = opts.ssl ?? {};
  /** @type {ZoneRecord[]} */
  const records = (opts.records ?? []).map((r) => ({ ...r }));
  /** @type {string[]} */
  const calls = [];
  /** @type {string[]} */
  const tokens = [];
  let nextId = 1;
  const failIfDown = () => {
    if (opts.down) throw new CloudflareError(opts.downMessage ?? "Cloudflare tidak bisa dihubungi: connect ETIMEDOUT", 0);
  };
  /** @param {ZoneRecord[]} list */
  const checkCoexist = (list) => {
    const address = list.filter((r) => ["A", "AAAA", "CNAME"].includes(r.type));
    for (const r of address) {
      if (r.type === "CNAME" && address.some((o) => o !== r && o.zoneId === r.zoneId && o.name === r.name)) {
        throw new CloudflareError("Cloudflare menolak POST (400): A, AAAA, and CNAME records with the same name cannot coexist", 400);
      }
    }
  };
  /** @param {ZoneRecord} r */
  const strip = ({ zoneId: _zoneId, ...r }) => ({ ...r });

  /** @type {import("../lib/cloudflare.js").CloudflareClient} */
  const client = {
    async listZones() {
      calls.push("listZones");
      failIfDown();
      return zones.map((z) => ({ ...z }));
    },
    async sslMode(zoneId) {
      calls.push(`sslMode ${zoneId}`);
      failIfDown();
      const mode = ssl[zoneId] ?? "strict";
      if (mode === "unreadable") throw new CloudflareError("Cloudflare menolak GET (403): Unauthorized to access requested resource", 403);
      return mode;
    },
    async listRecords(zoneId, filter) {
      calls.push(`listRecords ${zoneId}`);
      failIfDown();
      return records
        // Seperti Cloudflare asli: filter comment tidak peka huruf besar/kecil.
        .filter(
          (r) =>
            r.zoneId === zoneId &&
            (filter.name === undefined || r.name === filter.name) &&
            (filter.comment === undefined || r.comment?.toLowerCase() === filter.comment.toLowerCase()) &&
            (filter.commentPrefix === undefined || (r.comment ?? "").toLowerCase().startsWith(filter.commentPrefix.toLowerCase())),
        )
        .map(strip);
    },
    async createRecord(zoneId, record) {
      calls.push(`createRecord ${record.type} ${record.name}`);
      failIfDown();
      const created = { id: `baru${nextId++}`, zoneId, ...record };
      checkCoexist([...records, created]);
      records.push(created);
      return strip(created);
    },
    async updateRecord(zoneId, recordId, patch) {
      calls.push(`updateRecord ${recordId}`);
      failIfDown();
      const record = records.find((r) => r.zoneId === zoneId && r.id === recordId);
      if (!record) throw new CloudflareError("Cloudflare menolak PATCH (404): Record not found", 404);
      Object.assign(record, patch);
    },
    async deleteRecord(zoneId, recordId) {
      calls.push(`deleteRecord ${recordId}`);
      failIfDown();
      const index = records.findIndex((r) => r.zoneId === zoneId && r.id === recordId);
      if (index < 0) throw new CloudflareError("Cloudflare menolak DELETE (404): Record not found", 404);
      records.splice(index, 1);
    },
    async replaceRecords(zoneId, deleteIds, posts) {
      calls.push(`replaceRecords ${deleteIds.join(",")}`);
      failIfDown();
      const kept = records.filter((r) => !(r.zoneId === zoneId && deleteIds.includes(r.id)));
      const created = posts.map((p) => ({ id: `baru${nextId++}`, zoneId, ...p }));
      checkCoexist([...kept, ...created]);
      records.splice(0, records.length, ...kept, ...created);
    },
  };
  return {
    /** @param {string} apiToken */
    factory: (apiToken) => {
      tokens.push(apiToken);
      return client;
    },
    records,
    calls,
    tokens,
  };
}

/** Record email/verifikasi seperti di zone asli (nilai diganti contoh). Tidak boleh disentuh platform. */
export function stackfolioRecords() {
  /** @type {ZoneRecord[]} */
  const list = [
    { zoneId: "z1", id: "mail1", type: "CNAME", name: "brevo1._domainkey.stackfolio.web.id", content: "b1.example-dkim.test", proxied: false, comment: null },
    { zoneId: "z1", id: "mail2", type: "CNAME", name: "brevo2._domainkey.stackfolio.web.id", content: "b2.example-dkim.test", proxied: false, comment: null },
    { zoneId: "z1", id: "mail3", type: "TXT", name: "_dmarc.stackfolio.web.id", content: "v=DMARC1; p=none", proxied: false, comment: null },
    { zoneId: "z1", id: "mail4", type: "TXT", name: "stackfolio.web.id", content: "brevo-code:uji", proxied: false, comment: null },
    { zoneId: "z1", id: "mail5", type: "TXT", name: "stackfolio.web.id", content: "google-site-verification=uji", proxied: false, comment: null },
  ];
  return list;
}
