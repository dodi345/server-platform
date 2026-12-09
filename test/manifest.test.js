// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { conflicts, ManifestError, parseManifest } from "../lib/manifest.js";
import { nodeManifest, pythonManifest } from "./helpers.js";

/** @param {unknown} value */
function problems(value) {
  try {
    parseManifest(value);
  } catch (error) {
    if (error instanceof ManifestError) return error.problems;
    throw error;
  }
  return [];
}

describe("parseManifest", () => {
  it("app node: default health, shared, memory, required_env", () => {
    const m = parseManifest({
      name: "api",
      type: "node",
      domains: ["API.Stackfolio.web.id"],
      node: "24",
      package: ["dist/", "package.json"],
      port: 4500,
      start: ["node", "dist/server.js"],
    });
    assert.equal(m.type, "node");
    assert.deepEqual(m.domains, ["api.stackfolio.web.id"]);
    assert.deepEqual(m.package, ["dist", "package.json"]);
    if (m.type !== "node") return;
    assert.equal(m.health, "/");
    assert.deepEqual(m.shared, []);
    assert.equal(m.memory, "300M");
    assert.deepEqual(m.required_env, []);
  });

  it("situs statis dengan redirect www", () => {
    const m = parseManifest({
      name: "situs",
      type: "static",
      domains: ["contoh.com", "www.contoh.com"],
      redirect_www: true,
      package: ["dist"],
      root: "dist",
      spa: true,
      not_found: "404.html",
    });
    assert.equal(m.type, "static");
    if (m.type !== "static") return;
    assert.equal(m.root, "dist");
    assert.equal(m.spa, true);
    assert.equal(m.node, null);
  });

  it("menolak nilai yang bisa menyisipkan config Caddy/systemd", () => {
    const base = nodeManifest("api");
    for (const [field, value] of /** @type {[string, unknown][]} */ ([
      ["domains", ["a.com {\n}"]],
      ["domains", ["contoh.com, evil.com"]],
      ["domains", ["-bad.com"]],
      ["start", ["node", "dist/server.js; rm -rf /"]],
      ["start", ["node", "a b"]],
      ["start", ["bash", "-c", "x"]],
      ["health", "/health {"],
      ["memory", "300M\nUser=root"],
      ["package", ["../etc"]],
      ["package", ["/etc/passwd"]],
      ["name", "Api"],
      ["name", "a"],
      ["port", 80],
      ["port", 70000],
      ["shared", ["../data"]],
    ])) {
      assert.ok(problems({ ...base, [field]: value }).some((p) => p.startsWith(field)), `${field}=${JSON.stringify(value)}`);
    }
  });

  it("field tidak dikenal, field static di app node, dan data shared ikut paket ditolak", () => {
    assert.ok(problems({ ...nodeManifest("api"), porr: 1 }).some((p) => p.startsWith("porr")));
    assert.ok(problems({ ...nodeManifest("api"), root: "dist" }).some((p) => p.startsWith("root")));
    assert.ok(
      problems({ ...nodeManifest("api"), package: ["dist", "data/app.db"] }).some((p) => p.includes('"data"')),
    );
  });

  it("redirect_www butuh domain utama dan pasangan www-nya", () => {
    const base = { name: "situs", type: "static", package: ["dist"], redirect_www: true };
    assert.ok(problems({ ...base, domains: ["contoh.com"] }).some((p) => p.startsWith("redirect_www")));
    assert.ok(problems({ ...base, domains: ["www.contoh.com"] }).some((p) => p.startsWith("redirect_www")));
    assert.deepEqual(problems({ ...base, domains: ["contoh.com", "www.contoh.com"] }), []);
  });

  it("fitur situs statis: nilai yang bisa memecah config Caddy ditolak", () => {
    const base = { name: "situs", type: "static", domains: ["a.com"], package: ["dist"] };
    for (const [field, value] of /** @type {[string, unknown][]} */ ([
      ["headers", { "X-A": 'nilai "kutip"' }],
      ["headers", { "X-A": "a\nb" }],
      ["headers", { "X-A": "{env.SECRET}" }],
      ["headers", { "X-A": "a`b" }],
      ["headers", { "Nama Header": "x" }],
      ["headers", { "Cache-Control": "no-store" }],
      ["file_headers", { "/a/*": { "Content-Type": "x" } }],
      ["file_headers", { "relatif": { "Content-Type": "x" } }],
      ["immutable", ["_astro/*"]],
      ["immutable", ["/a b/*"]],
      ["not_found", { "/id": "id/404.html" }],
      ["not_found", { "/": "../404.html" }],
      ["redirects", [{ from: "/a", to: "/b", status: 200 }]],
      ["redirects", [{ from: "/a b", to: "/b" }]],
      ["redirects", [{ from: "/a", to: "http://x.com/" }]],
      ["redirects", [{ from: "/a", to: "/b\n}" }]],
      ["redirects", [{ from: "/", to: "/id/", when: { cookie: "lang=i d" } }]],
      ["redirects", [{ from: "/", to: "/id/", when: { header: "Accept-Language" } }]],
      ["redirects", [{ from: "/", to: "/id/", when: { cookie: "a=b", header: "X", prefix: "y" } }]],
    ])) {
      assert.ok(problems({ ...base, [field]: value }).some((p) => p.startsWith(field)), `${field}=${JSON.stringify(value)}`);
    }
    assert.ok(problems({ ...base, spa: true, clean_urls: true }).length > 0);
  });

  it("not_found string = semua path; objek diurutkan dari awalan terpanjang", () => {
    const base = { name: "situs", type: "static", domains: ["a.com"], package: ["dist"] };
    const one = parseManifest({ ...base, not_found: "404.html" });
    const many = parseManifest({ ...base, not_found: { "/": "404.html", "/id/": "id/404.html" } });
    if (one.type !== "static" || many.type !== "static") throw new Error("static");
    assert.deepEqual(one.not_found, [{ prefix: "/", file: "404.html" }]);
    assert.deepEqual(many.not_found.map((e) => e.prefix), ["/id/", "/"]);
    const redirect = parseManifest({ ...base, redirects: [{ from: "/x", to: "https://b.com/y" }] });
    if (redirect.type !== "static") throw new Error("static");
    assert.deepEqual(redirect.redirects, [{ from: "/x", to: "https://b.com/y", status: 301, when: null }]);
  });

  it("app python: versi Python, start modul atau file, field service sama dengan node", () => {
    const m = parseManifest(pythonManifest("tools", { shared: ["data"], backup: ["data/app.db"], memory: "350M" }));
    assert.equal(m.type, "python");
    if (m.type !== "python") return;
    assert.equal(m.python, "3.12");
    assert.equal(m.node, null);
    assert.equal(m.port, 4700);
    assert.equal(m.health, "/api/health");
    assert.deepEqual(m.shared, ["data"]);
    assert.deepEqual(m.backup, ["data/app.db"]);
    assert.equal(m.memory, "350M");
    assert.equal(parseManifest(pythonManifest("tools", { start: ["python", "app.py"] })).type, "python");
  });

  it("app python: versi, perintah start, dan field yang salah ditolak", () => {
    assert.ok(problems(pythonManifest("tools", { python: undefined })).some((p) => p.startsWith("python:")));
    assert.ok(problems(pythonManifest("tools", { python: "3" })).some((p) => p.startsWith("python:")));
    assert.ok(problems(pythonManifest("tools", { python: 3.12 })).some((p) => p.startsWith("python:")));
    assert.ok(problems(pythonManifest("tools", { start: ["node", "app.js"] })).some((p) => p.startsWith("start:")));
    assert.ok(problems(pythonManifest("tools", { start: ["python", "-m"] })).some((p) => p.startsWith("start:")));
    assert.ok(problems(pythonManifest("tools", { start: ["python", "-m", "app; rm -rf /"] })).some((p) => p.startsWith("start[2]")));
    assert.ok(problems(pythonManifest("tools", { spa: true })).includes("spa: field tidak dikenal untuk type python"));
    assert.ok(problems(nodeManifest("words", { python: "3.12" })).includes("python: field tidak dikenal untuk type node"));
    assert.ok(problems({ ...pythonManifest("tools"), type: "ruby" }).some((p) => p.startsWith("type:")));
  });

  it("bukan objek", () => {
    assert.throws(() => parseManifest([]), ManifestError);
    assert.throws(() => parseManifest(null), ManifestError);
  });
});

const PHP = {
  name: "toko",
  type: "php",
  php: "8.4",
  domains: ["toko.example.com"],
  build: "composer install --no-dev --optimize-autoloader",
  package: ["app", "public", "vendor", "artisan"],
  root: "public",
  port: 4800,
  health: "/up",
  shared: ["storage"],
  memory: "256M",
};
const BINARY = {
  name: "api",
  type: "binary",
  domains: ["api.example.com"],
  build: "CGO_ENABLED=0 go build -o api ./cmd/api",
  package: ["api"],
  port: 4900,
  start: ["./api", "--port", "4900"],
  health: "/health",
};

describe("parseManifest: php, binary, workers, release", () => {
  it("app php mode root: versi, root, default health, tanpa worker", () => {
    const m = parseManifest({ ...PHP, health: undefined });
    assert.equal(m.type, "php");
    if (m.type !== "php") return;
    assert.equal(m.php, "8.4");
    assert.equal(m.root, "public");
    assert.equal(m.start, null);
    assert.equal(m.health, "/");
    assert.equal(m.php_ini, null);
    assert.equal(m.node, null);
    assert.deepEqual(m.workers, []);
    assert.equal(m.release, null);
  });

  it("app php: root dan start sekaligus, atau tanpa keduanya, ditolak", () => {
    assert.throws(() => parseManifest({ ...PHP, start: ["php", "server.php"] }), /tepat satu dari "root" atau "start"/);
    assert.throws(() => parseManifest({ ...PHP, root: undefined }), /tepat satu dari "root" atau "start"/);
  });

  it("app php mode start: start[0] harus php", () => {
    const base = { ...PHP, root: undefined };
    assert.throws(() => parseManifest({ ...base, start: ["node", "server.js"] }), /start/);
    const m = parseManifest({ ...base, start: ["php", "server.php"] });
    assert.equal(m.type, "php");
    if (m.type !== "php") return;
    assert.deepEqual(m.start, ["php", "server.php"]);
    assert.equal(m.root, null);
  });

  it("app php: versi PHP harus 8.x", () => {
    assert.throws(() => parseManifest({ ...PHP, php: "7.4" }), /php: versi PHP 8\.x, mis\. "8\.6"/);
    assert.throws(() => parseManifest({ ...PHP, php: "8" }), /php:/);
    assert.throws(() => parseManifest({ ...PHP, php: undefined }), /php:/);
  });

  it("app php: php_ini folder relatif dan node untuk build", () => {
    const m = parseManifest({ ...PHP, php_ini: "config/php", node: "24" });
    assert.equal(m.type, "php");
    if (m.type !== "php") return;
    assert.equal(m.php_ini, "config/php");
    assert.equal(m.node, "24");
    assert.throws(() => parseManifest({ ...PHP, php_ini: "../x" }), /php_ini/);
  });

  it("app binary: ./ di depan dibuang, path keluar release ditolak", () => {
    const m = parseManifest(BINARY);
    assert.equal(m.type, "binary");
    if (m.type !== "binary") return;
    assert.deepEqual(m.start, ["api", "--port", "4900"]);
    assert.equal(m.go, null);
    assert.equal(m.node, null);
    assert.equal(parseManifest({ ...BINARY, go: "1.23" }).type, "binary");
    for (const start of [["../api"], ["/usr/bin/api"], ["."], ["./"]]) {
      assert.throws(() => parseManifest({ ...BINARY, start }), /start/, JSON.stringify(start));
    }
    assert.throws(() => parseManifest({ ...BINARY, go: "2.0" }), /go: versi Go untuk build, mis\. "1\.27"/);
  });

  it("workers: nama, jumlah, start mengikuti tipe app, memory default dari app", () => {
    const w = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`w${i}`, { start: ["php", "artisan", "x"] }]));
    assert.throws(() => parseManifest({ ...PHP, workers: w(6) }), /maks 5 worker/);
    assert.equal(parseManifest({ ...PHP, workers: w(5) }).workers.length, 5);
    assert.throws(() => parseManifest({ ...PHP, workers: { Queue: { start: ["php", "a.php"] } } }), /workers/);
    assert.throws(() => parseManifest({ ...PHP, workers: { queue: { start: ["node", "x.js"] } } }), /workers\.queue\.start/);
    assert.throws(() => parseManifest({ ...PHP, workers: { queue: { start: ["php", "a.php"], port: 1 } } }), /workers\.queue\.port: field tidak dikenal/);
    const m = parseManifest({
      ...PHP,
      workers: {
        queue: { start: ["php", "artisan", "queue:work"], memory: "128M" },
        jadwal: { start: ["php", "artisan", "schedule:work"] },
      },
    });
    assert.deepEqual(m.type === "php" ? m.workers : [], [
      { name: "jadwal", start: ["php", "artisan", "schedule:work"], memory: "256M" },
      { name: "queue", start: ["php", "artisan", "queue:work"], memory: "128M" },
    ]);
    const b = parseManifest({ ...BINARY, workers: { jobs: { start: ["./api", "--jobs"] } } });
    assert.deepEqual(b.type === "binary" ? b.workers[0]?.start : [], ["api", "--jobs"]);
  });

  it("release: aturan start tipe app; tidak dikenal di situs statis", () => {
    const m = parseManifest(nodeManifest("api", { release: ["node", "migrate.js"] }));
    assert.equal(m.type === "node" ? m.release?.[0] : null, "node");
    assert.throws(() => parseManifest(nodeManifest("api", { release: ["python", "m.py"] })), /release/);
    assert.throws(() => parseManifest(nodeManifest("api", { workers: [] })), /workers/);
    const site = { name: "situs", type: "static", domains: ["s.com"], package: ["dist"] };
    assert.throws(() => parseManifest({ ...site, release: ["node", "x.js"] }), /release: field tidak dikenal/);
    assert.throws(() => parseManifest({ ...site, workers: {} }), /workers: field tidak dikenal/);
  });

  it("app node dan python lama tanpa field baru tetap valid", () => {
    const n = parseManifest(nodeManifest("lajur"));
    assert.deepEqual(n, {
      name: "lajur",
      domains: ["lajur.stackfolio.web.id"],
      redirect_www: false,
      build: "npm ci && npm run build",
      package: ["dist", "package.json"],
      port: 4300,
      start: ["node", "dist/server.js"],
      health: "/api/health",
      shared: ["data"],
      memory: "300M",
      required_env: [],
      backup: [],
      workers: [],
      release: null,
      type: "node",
      node: "24",
    });
    const p = parseManifest(pythonManifest("grammar"));
    assert.deepEqual(p, {
      name: "grammar",
      domains: ["grammar.stackfolio.web.id"],
      redirect_www: false,
      build: 'python -m pip install --target vendor ".[server]"',
      package: ["vendor"],
      port: 4700,
      start: ["python", "-m", "gunicorn", "--bind", "127.0.0.1:4700", "tools_work.web.wsgi:app"],
      health: "/api/health",
      shared: [],
      memory: "300M",
      required_env: [],
      backup: [],
      workers: [],
      release: null,
      type: "python",
      python: "3.12",
      node: null,
    });
  });
});

describe("conflicts", () => {
  it("domain atau port yang sama dengan app lain; app sendiri diabaikan", () => {
    const a = parseManifest(nodeManifest("satu", { domains: ["x.com"], port: 4300 }));
    const b = parseManifest(nodeManifest("dua", { domains: ["x.com"], port: 4300 }));
    const c = parseManifest(nodeManifest("tiga", { domains: ["y.com"], port: 4400 }));
    assert.equal(conflicts(a, [b]).length, 2);
    assert.deepEqual(conflicts(a, [c]), []);
    assert.deepEqual(conflicts(a, [a]), []);
  });

  it("port app python bentrok dengan app node", () => {
    const node = parseManifest(nodeManifest("words", { port: 4700 }));
    const python = parseManifest(pythonManifest("tools"));
    assert.deepEqual(conflicts(python, [node]), ['port 4700 sudah dipakai app "words"']);
  });

  it("situs statis tidak punya port", () => {
    const site = parseManifest({ name: "situs", type: "static", domains: ["s.com"], package: ["dist"] });
    const api = parseManifest(nodeManifest("api"));
    assert.deepEqual(conflicts(site, [api]), []);
  });

  it("port app php dan binary bentrok dengan app lain", () => {
    const php = parseManifest({ ...PHP, port: 4800 });
    const bin = parseManifest({ ...BINARY, port: 4800 });
    const node = parseManifest(nodeManifest("words", { port: 4800 }));
    assert.deepEqual(conflicts(php, [bin]), ['port 4800 sudah dipakai app "api"']);
    assert.deepEqual(conflicts(bin, [node]), ['port 4800 sudah dipakai app "words"']);
    assert.deepEqual(conflicts(node, [php]), ['port 4800 sudah dipakai app "toko"']);
  });
});
