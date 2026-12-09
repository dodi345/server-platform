// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkEnvFile, missingEnv } from "../lib/envfile.js";
import { authorizedKeyLine, hostKeyValue, withoutAppKey } from "../lib/keys.js";
import { parseManifest } from "../lib/manifest.js";
import { readFileSync } from "node:fs";
import { appPaths } from "../lib/registry.js";
import { renderCaddySite, renderFrankenphpConfig, renderSystemdDropIn, renderWorkerDropIn } from "../lib/render.js";
import { resolveCommand, serviceArgv } from "../lib/runtime.js";
import { platformPaths } from "../lib/system.js";
import { nodeManifest, pythonManifest } from "./helpers.js";

describe("renderCaddySite", () => {
  it("app node: reverse proxy ke 127.0.0.1:<port>", () => {
    const m = parseManifest(nodeManifest("words", { domains: ["words.stackfolio.web.id"], port: 4300 }));
    assert.equal(
      renderCaddySite(m, "/srv/apps/words/current"),
      [
        '# server-platform: dibuat otomatis dari deploy.json app "words". Jangan diedit manual.',
        "words.stackfolio.web.id {",
        "\tencode zstd gzip",
        "\theader -Server",
        "\treverse_proxy 127.0.0.1:4300 {",
        "\t\theader_up X-Real-IP {client_ip}",
        "\t}",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("situs statis: root, SPA, halaman 404, redirect www", () => {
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
    const site = renderCaddySite(m, "/srv/apps/situs/current");
    assert.match(site, /^contoh\.com \{$/m);
    assert.match(site, /^\t\troot \* \/srv\/apps\/situs\/current\/dist$/m);
    assert.match(site, /^\t\ttry_files \{path\} \/index\.html$/m);
    assert.match(site, /^\t\t\trewrite \* \/404\.html$/m);
    assert.match(site, /^\t\theader Cache-Control "no-cache"$/m);
    assert.match(site, /^www\.contoh\.com \{\n\tredir https:\/\/contoh\.com\{uri\} permanent\n\}$/m);
  });

  it("root '.' = folder release itu sendiri", () => {
    const m = parseManifest({ name: "situs", type: "static", domains: ["a.com"], package: ["index.html"] });
    assert.match(renderCaddySite(m, "/srv/apps/situs/current"), /^\t\troot \* \/srv\/apps\/situs\/current$/m);
  });

  it("header, cache immutable, header per file, redirect bersyarat, clean URL, 404 per awalan", () => {
    const m = parseManifest({
      name: "situs",
      type: "static",
      domains: ["a.com"],
      package: ["dist"],
      root: "dist",
      clean_urls: true,
      headers: { "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'self'; img-src 'self' data:" },
      file_headers: { "/kartu.vcf": { "Content-Type": "text/vcard; charset=utf-8" } },
      immutable: ["/_astro/*"],
      not_found: { "/": "404.html", "/id/": "id/404.html" },
      redirects: [
        { from: "/cv.pdf", to: "/cv-en.pdf", status: 301 },
        { from: "/", to: "/id/", status: 302, when: { cookie: "lang=id" } },
        { from: "/", to: "/id/", status: 302, when: { header: "Accept-Language", prefix: "id" } },
        { from: "/", to: "/en/", status: 302 },
      ],
    });
    const site = renderCaddySite(m, "/srv/apps/situs/current");
    assert.match(site, /^\t\t\tContent-Security-Policy "default-src 'self'; img-src 'self' data:"$/m);
    assert.match(site, /^\t@immutable path \/_astro\/\*$/m);
    assert.match(site, /^\t@revalidate not path \/_astro\/\*$/m);
    assert.match(site, /^\t\theader @file0 >Content-Type "text\/vcard; charset=utf-8"$/m);
    assert.match(site, /^\t\texpression `\{http\.request\.cookie\.lang\} == "id"`$/m);
    assert.match(site, /^\t\theader Accept-Language id\*$/m);
    // Urutan redirect = urutan di deploy.json (di dalam route).
    const order = [...site.matchAll(/^\t\tredir @redirect(\d) (\S+) (\d+)$/gm)].map((x) => `${x[1]}:${x[2]}:${x[3]}`);
    assert.deepEqual(order, ["0:/cv-en.pdf:301", "1:/id/:302", "2:/id/:302", "3:/en/:302"]);
    assert.match(site, /^\t\ttry_files \{path\} \{path\}\.html \{path\}\/index\.html$/m);
    // 404: awalan terpanjang dulu, dan "/" mengecualikan "/id/".
    assert.match(site, /@notfound0 \{\n\t\t\texpression `\{err\.status_code\} == 404`\n\t\t\tpath \/id\/\*\n\t\t\}/);
    assert.match(site, /@notfound1 \{\n\t\t\texpression `\{err\.status_code\} == 404`\n\t\t\tpath \/\*\n\t\t\tnot path \/id\/\*\n\t\t\}/);
    assert.match(site, /^\t\t\trewrite \* \/id\/404\.html$/m);
  });
});

describe("renderSystemdDropIn", () => {
  it("ExecStart dengan path node absolut + MemoryMax", () => {
    const m = parseManifest(nodeManifest("words", { start: ["node", "dist/bot/index.js"], memory: "256M" }));
    if (m.type !== "node") throw new Error("node");
    assert.equal(
      renderSystemdDropIn(m, ["/usr/bin/node", "dist/bot/index.js"], appPaths(platformPaths("/"), "words"), platformPaths("/")),
      '# server-platform: dibuat otomatis dari deploy.json app "words". Jangan diedit manual.\n[Service]\nExecStart=/usr/bin/node dist/bot/index.js\nMemoryMax=256M\n',
    );
  });

  it("app python: python3.<versi>, PYTHONPATH=vendor, log tanpa buffer, tanpa .pyc, arena malloc dibatasi", () => {
    const m = parseManifest(pythonManifest("tools", { start: ["python", "-m", "gunicorn", "--workers", "1", "x.wsgi:app"] }));
    if (m.type !== "python") throw new Error("python");
    const bin = `${platformPaths().pythonPrefix}3.12`;
    assert.equal(bin, "/usr/bin/python3.12");
    assert.equal(
      renderSystemdDropIn(m, [bin, "-m", "gunicorn", "--workers", "1", "x.wsgi:app"], appPaths(platformPaths("/"), "tools"), platformPaths("/")),
      '# server-platform: dibuat otomatis dari deploy.json app "tools". Jangan diedit manual.\n[Service]\nExecStart=/usr/bin/python3.12 -m gunicorn --workers 1 x.wsgi:app\nEnvironment=PYTHONPATH=vendor PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 MALLOC_ARENA_MAX=2\nMemoryMax=300M\n',
    );
    assert.match(renderCaddySite(m, "/srv/apps/tools/current"), /reverse_proxy 127\.0\.0\.1:4700 \{/);
  });
});

const PHP = {
  name: "toko",
  type: "php",
  php: "8.4",
  domains: ["toko.example.com"],
  build: "composer install --no-dev",
  package: ["app", "public"],
  root: "public",
  port: 4800,
  memory: "256M",
};
const BINARY = {
  name: "api",
  type: "binary",
  domains: ["api.example.com"],
  build: "go build -o api ./cmd/api",
  package: ["api"],
  port: 4900,
  start: ["./api", "--port", "4900"],
};
const HDR = (/** @type {string} */ n) => `# server-platform: dibuat otomatis dari deploy.json app "${n}". Jangan diedit manual.\n`;

describe("renderSystemdDropIn: runtime pilihan", () => {
  const paths = platformPaths("/");
  it("drop-in app node memakai runtime di /opt/runtimes", () => {
    const m = parseManifest(nodeManifest("words", { start: ["node", "dist/server.js"], memory: "256M" }));
    if (m.type !== "node") throw new Error("node");
    const argv = serviceArgv(paths, "/srv/apps/words/current", m);
    assert.equal(
      renderSystemdDropIn(m, argv, appPaths(paths, "words"), paths),
      `${HDR("words")}[Service]\nExecStart=/opt/runtimes/node/24/bin/node dist/server.js\nMemoryMax=256M\n`,
    );
  });

  it("drop-in app php mode root: frankenphp run + XDG di shared + PHP_BINARY", () => {
    const m = parseManifest(PHP);
    if (m.type !== "php") throw new Error("php");
    const app = appPaths(paths, "toko");
    const argv = serviceArgv(paths, app.current, m);
    assert.equal(
      renderSystemdDropIn(m, argv, app, paths),
      `${HDR("toko")}[Service]\nExecStart=/opt/runtimes/php/8.4/frankenphp run --config /srv/apps/toko/current/.server-platform/frankenphp.caddy --adapter caddyfile\nEnvironment=PHP_BINARY=/opt/runtimes/php/8.4/php\nEnvironment=XDG_CONFIG_HOME=/srv/apps/toko/shared/.frankenphp XDG_DATA_HOME=/srv/apps/toko/shared/.frankenphp\nMemoryMax=256M\n`,
    );
  });

  it("drop-in app php mode start: ExecStart dan PHP_BINARY = pembungkus php di symlink versi", () => {
    // Proses anak PHP (Laravel schedule:work, queue:listen) dijalankan Symfony lewat getenv("PHP_BINARY");
    // binary frankenphp sendiri menolak "<file>.php" sebagai argumen.
    const m = parseManifest({ ...PHP, root: undefined, start: ["php", "server.php"] });
    if (m.type !== "php") throw new Error("php");
    const app = appPaths(paths, "toko");
    assert.equal(
      renderSystemdDropIn(m, serviceArgv(paths, app.current, m), app, paths),
      `${HDR("toko")}[Service]\nExecStart=/opt/runtimes/php/8.4/php server.php\nEnvironment=PHP_BINARY=/opt/runtimes/php/8.4/php\nMemoryMax=256M\n`,
    );
  });

  it("drop-in app php dengan php_ini: PHP_INI_SCAN_DIR", () => {
    const m = parseManifest({ ...PHP, php_ini: "php" });
    if (m.type !== "php") throw new Error("php");
    const app = appPaths(paths, "toko");
    const out = renderSystemdDropIn(m, serviceArgv(paths, app.current, m), app, paths);
    assert.match(out, /^Environment=PHP_INI_SCAN_DIR=:\/srv\/apps\/toko\/current\/php$/m);
  });

  it("drop-in app binary: path absolut di current", () => {
    const m = parseManifest(BINARY);
    if (m.type !== "binary") throw new Error("binary");
    const app = appPaths(paths, "api");
    const out = renderSystemdDropIn(m, serviceArgv(paths, app.current, m), app, paths);
    assert.equal(out, `${HDR("api")}[Service]\nExecStart=/srv/apps/api/current/api --port 4900\nMemoryMax=300M\n`);
  });

  it("drop-in worker: user, folder kerja, env, shared, memory worker; php lewat pembungkus + PHP_BINARY", () => {
    const m = parseManifest({ ...PHP, workers: { queue: { start: ["php", "artisan", "schedule:work"], memory: "128M" } } });
    if (m.type !== "php") throw new Error("php");
    const app = appPaths(paths, "toko");
    const w = m.workers[0];
    if (w === undefined) throw new Error("worker");
    assert.equal(
      renderWorkerDropIn(m, w, resolveCommand(paths, app.current, m, w.start), app, paths),
      `${HDR("toko")}[Service]\nUser=app-toko\nGroup=app-toko\nWorkingDirectory=/srv/apps/toko/current\nEnvironmentFile=/srv/apps/toko/shared/.env\nReadWritePaths=/srv/apps/toko/shared\nExecStart=/opt/runtimes/php/8.4/php artisan schedule:work\nEnvironment=PHP_BINARY=/opt/runtimes/php/8.4/php\nEnvironment=XDG_CONFIG_HOME=/srv/apps/toko/shared/.frankenphp XDG_DATA_HOME=/srv/apps/toko/shared/.frankenphp\nMemoryMax=128M\n`,
    );
  });

  it("config FrankenPHP: tanpa admin, tanpa HTTPS, root di current", () => {
    const m = parseManifest(PHP);
    if (m.type !== "php") throw new Error("php");
    const out = renderFrankenphpConfig(m, "/srv/apps/toko/current");
    assert.match(out, /admin off/);
    assert.match(out, /auto_https off/);
    assert.match(out, /persist_config off/);
    assert.match(out, /^\tfrankenphp$/m);
    assert.match(out, /root \* \/srv\/apps\/toko\/current\/public/);
    assert.match(out, /php_server/);
  });

  it("config FrankenPHP: semua Host dilayani (Caddy utama meneruskan Host domain), hanya di 127.0.0.1", () => {
    const m = parseManifest(PHP);
    if (m.type !== "php") throw new Error("php");
    const out = renderFrankenphpConfig(m, "/srv/apps/toko/current");
    // Alamat situs "http://127.0.0.1:4800" = matcher Host 127.0.0.1 dan listen di semua interface:
    // request dari reverse_proxy (Host: toko.example.com) dijawab 200 kosong. Dicek dengan FrankenPHP 1.14.0.
    assert.match(out, /^http:\/\/:4800 \{\n\tbind 127\.0\.0\.1\n/m);
    assert.doesNotMatch(out, /http:\/\/127\.0\.0\.1:4800/);
  });

  it("template app-worker@.service: Restart=always, user cadangan nobody, tanpa ExecStart", () => {
    const t = readFileSync(new URL("../systemd/app-worker@.service", import.meta.url), "utf8");
    assert.match(t, /^Restart=always$/m);
    assert.match(t, /^User=nobody$/m);
    assert.match(t, /^ProtectSystem=strict$/m);
    assert.match(t, /^Environment=NODE_ENV=production$/m);
    assert.doesNotMatch(t, /^ExecStart=/m);
  });

  it("template app@.service tetap memberi NODE_ENV=production", () => {
    const t = readFileSync(new URL("../systemd/app@.service", import.meta.url), "utf8");
    assert.match(t, /^Environment=NODE_ENV=production$/m);
  });
});

describe("env file", () => {
  it("komentar/baris kosong boleh; baris rusak dan ganda dilaporkan tanpa menampilkan nilai", () => {
    const { keys, problems } = checkEnvFile("# komentar\n\nTOKEN=rahasia-123\nTOKEN=lagi\nSALAH ini=rahasia-456\nURL=https://x.y/?a=b\n");
    assert.deepEqual(keys, ["TOKEN", "URL"]);
    assert.equal(problems.length, 2);
    assert.ok(problems.every((p) => !p.includes("rahasia")));
  });

  it("variabel wajib: tidak ada atau kosong = belum diisi", () => {
    assert.deepEqual(missingEnv("A=1\nB=\n", ["A", "B", "C"]), ["B", "C"]);
  });
});

describe("authorized_keys", () => {
  const pub = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample komentar";

  it("key dikunci ke perintah deploy app itu", () => {
    assert.equal(
      authorizedKeyLine("words", pub, "/usr/local/bin/app-deploy-ssh"),
      'restrict,command="/usr/local/bin/app-deploy-ssh words" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample deploy-words',
    );
    assert.throws(() => authorizedKeyLine("words", "ssh-rsa AAAA", "/x"));
  });

  it("hapus key satu app saja (nama mirip tidak ikut terhapus)", () => {
    const text = [
      authorizedKeyLine("words", pub, "/x"),
      authorizedKeyLine("words2", pub, "/x"),
      "",
    ].join("\n");
    assert.equal(withoutAppKey(text, "words"), `${authorizedKeyLine("words2", pub, "/x")}\n`);
  });

  it("host key untuk known_hosts GitHub", () => {
    assert.equal(hostKeyValue("ssh-ed25519 AAAAhost root@vm\n"), "ssh-ed25519 AAAAhost");
    assert.throws(() => hostKeyValue("ssh-rsa AAAA"));
  });
});
