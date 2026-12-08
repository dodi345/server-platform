// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { decideRecord, ensureAppDns, findZone, missingCertificates, pruneAppDns, readDnsConfig, writeDnsConfig } from "../lib/dns.js";
import { DeployError } from "../lib/errors.js";
import { createTestEnv, fakeCloudflare, fakeSystem, stackfolioRecords } from "./helpers.js";

/** @typedef {import("../lib/cloudflare.js").DnsRecord} DnsRecord */

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

const ZONE = "stackfolio.web.id";
const SERVER_IP = "203.0.113.10";
const OTHER_IP = "198.51.100.20";

/**
 * @param {string} id
 * @param {string} type
 * @param {string} name
 * @param {string} content
 * @param {{ proxied?: boolean, comment?: string | null }} [extra]
 * @returns {DnsRecord}
 */
const rec = (id, type, name, content, extra = {}) => ({ id, type, name, content, proxied: extra.proxied ?? true, comment: extra.comment ?? null });

describe("aturan DNS: findZone", () => {
  const zones = [
    { id: "z1", name: "stackfolio.web.id", status: "active" },
    { id: "z2", name: "blog.stackfolio.web.id", status: "active" },
  ];

  it("apex = nama zone", () => {
    assert.equal(findZone(zones, "stackfolio.web.id")?.id, "z1");
  });

  it("subdomain dan www masuk zone induknya", () => {
    assert.equal(findZone(zones, "www.stackfolio.web.id")?.id, "z1");
    assert.equal(findZone(zones, "lajur.stackfolio.web.id")?.id, "z1");
  });

  it("zone terpanjang menang", () => {
    assert.equal(findZone(zones, "a.blog.stackfolio.web.id")?.id, "z2");
    assert.equal(findZone(zones, "blog.stackfolio.web.id")?.id, "z2");
  });

  it("akhiran tanpa titik bukan zone yang sama", () => {
    assert.equal(findZone(zones, "xstackfolio.web.id"), null);
    assert.equal(findZone(zones, "lajur.contoh.test"), null);
  });
});

describe("aturan DNS: decideRecord", () => {
  const base = { app: "lajur", zoneName: ZONE, originIp: SERVER_IP };
  const name = "lajur.stackfolio.web.id";

  it("tidak ada record → create", () => {
    assert.deepEqual(decideRecord({ ...base, records: [] }), { kind: "create" });
  });

  it("hanya TXT/MX di nama itu → create (TXT tidak dianggap bentrok)", () => {
    const records = [rec("t1", "TXT", name, "brevo-code:uji", { proxied: false }), rec("m1", "MX", name, "mx.example.test", { proxied: false })];
    assert.deepEqual(decideRecord({ ...base, records }), { kind: "create" });
  });

  it("CNAME milik app ini, proxied, ke origin → ok", () => {
    const records = [rec("c1", "CNAME", name, "origin.stackfolio.web.id", { comment: "server-platform: app lajur" })];
    assert.deepEqual(decideRecord({ ...base, records }), { kind: "ok" });
  });

  it("CNAME milik app ini tapi DNS-only → fix", () => {
    const records = [rec("c1", "CNAME", name, "origin.stackfolio.web.id", { proxied: false, comment: "server-platform: app lajur" })];
    assert.deepEqual(decideRecord({ ...base, records }), { kind: "fix", id: "c1" });
  });

  it("CNAME milik app ini tapi target lain → fix", () => {
    const records = [rec("c1", "CNAME", name, "lain.example.test", { comment: "server-platform: app lajur" })];
    assert.deepEqual(decideRecord({ ...base, records }), { kind: "fix", id: "c1" });
  });

  it("record milik app lain → conflict menyebut app itu", () => {
    const records = [rec("c1", "CNAME", name, "origin.stackfolio.web.id", { comment: "server-platform: app words" })];
    const decision = decideRecord({ ...base, records });
    assert.equal(decision.kind, "conflict");
    assert.match(/** @type {{ reason: string }} */ (decision).reason, /"words"/);
  });

  it("A manual ke IP origin (+ TXT) → adopt, hanya A yang dihapus", () => {
    const records = [
      rec("a1", "A", ZONE, SERVER_IP),
      rec("t1", "TXT", ZONE, "brevo-code:uji", { proxied: false }),
      rec("t2", "TXT", ZONE, "google-site-verification=uji", { proxied: false }),
    ];
    assert.deepEqual(decideRecord({ ...base, records }), { kind: "adopt", deleteIds: ["a1"] });
  });

  it("A manual ke IP lain → conflict tanpa menyebut IP-nya", () => {
    const decision = decideRecord({ ...base, records: [rec("a1", "A", name, OTHER_IP)] });
    assert.equal(decision.kind, "conflict");
    const reason = /** @type {{ reason: string }} */ (decision).reason;
    assert.ok(!reason.includes(OTHER_IP), reason);
    assert.match(reason, /\bA\b/);
  });

  it("A + AAAA manual → conflict menyebut A+AAAA", () => {
    const records = [rec("a1", "A", name, SERVER_IP), rec("a6", "AAAA", name, "2001:db8::1")];
    const decision = decideRecord({ ...base, records });
    assert.equal(decision.kind, "conflict");
    assert.match(/** @type {{ reason: string }} */ (decision).reason, /A\+AAAA/);
  });

  it("dua A manual (salah satunya IP origin) → conflict", () => {
    const records = [rec("a1", "A", name, SERVER_IP), rec("a2", "A", name, OTHER_IP)];
    assert.equal(decideRecord({ ...base, records }).kind, "conflict");
  });

  it("CNAME manual ke tempat lain → conflict", () => {
    assert.equal(decideRecord({ ...base, records: [rec("c1", "CNAME", name, "example.net")] }).kind, "conflict");
  });

  it("record milik app ini berdampingan dengan record manual → conflict", () => {
    const records = [rec("c1", "CNAME", name, "origin.stackfolio.web.id", { comment: "server-platform: app lajur" }), rec("a6", "AAAA", name, "2001:db8::1")];
    assert.equal(decideRecord({ ...base, records }).kind, "conflict");
  });
});

describe("config DNS", () => {
  it("file tidak ada → null", () => {
    assert.equal(readDnsConfig(env.paths), null);
  });

  it("ditulis 600 dan terbaca kembali", () => {
    writeDnsConfig(env.paths, { apiToken: "cf-token-rahasia-123", originIp: SERVER_IP });
    assert.equal(fs.statSync(env.paths.dnsConfig).mode & 0o777, 0o600);
    assert.deepEqual(readDnsConfig(env.paths), { apiToken: "cf-token-rahasia-123", originIp: SERVER_IP });
  });

  it("IP tidak valid → DeployError", () => {
    fs.mkdirSync(path.dirname(env.paths.dnsConfig), { recursive: true });
    fs.writeFileSync(env.paths.dnsConfig, JSON.stringify({ apiToken: "x", originIp: "999.1.1.1" }));
    assert.throws(() => readDnsConfig(env.paths), DeployError);
  });

  it("token kosong → DeployError", () => {
    fs.mkdirSync(path.dirname(env.paths.dnsConfig), { recursive: true });
    fs.writeFileSync(env.paths.dnsConfig, JSON.stringify({ apiToken: "", originIp: SERVER_IP }));
    assert.throws(() => readDnsConfig(env.paths), DeployError);
  });
});

describe("missingCertificates", () => {
  it("domain tanpa file sertifikat Caddy dilaporkan", () => {
    const dir = path.join(env.paths.caddyCertificates, "acme-v02.api.letsencrypt.org-directory", "lajur.stackfolio.web.id");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "lajur.stackfolio.web.id.crt"), "cert");
    assert.deepEqual(missingCertificates(env.paths, ["lajur.stackfolio.web.id", "panel.stackfolio.web.id"]), ["panel.stackfolio.web.id"]);
  });

  it("storage Caddy belum ada → semua dilaporkan", () => {
    assert.deepEqual(missingCertificates(env.paths, ["lajur.stackfolio.web.id"]), ["lajur.stackfolio.web.id"]);
  });
});

describe("ensureAppDns / pruneAppDns", () => {
  const TOKEN = "cf-token-rahasia-123";
  const ORIGIN = "origin.stackfolio.web.id";
  const WRITES = /^(createRecord|updateRecord|deleteRecord|replaceRecords)/;

  /** @typedef {import("./helpers.js").ZoneRecord} ZoneRecord */

  /**
   * @param {string} id
   * @param {string} type
   * @param {string} name
   * @param {string} content
   * @param {string | null} comment
   * @param {boolean} [proxied]
   * @returns {ZoneRecord}
   */
  const zr = (id, type, name, content, comment, proxied = true) => ({ zoneId: "z1", id, type, name, content, proxied, comment });
  const ownOrigin = (/** @type {string} */ ip) => zr("o1", "A", ORIGIN, ip, "server-platform: origin");

  /**
   * @param {ZoneRecord[]} records
   * @param {Omit<NonNullable<Parameters<typeof fakeCloudflare>[0]>, "records">} [opts]
   * @param {{ config?: boolean }} [setup]
   */
  function scene(records = [], opts = {}, setup = {}) {
    if (setup.config !== false) writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ ...opts, records: [...stackfolioRecords(), ...records] });
    const fake = fakeSystem();
    const ctx = { paths: env.paths, sys: fake.sys, cloudflare: cf.factory };
    /** Record email/verifikasi utuh; log tanpa IP dan token. */
    const checkInvariants = () => {
      assert.deepEqual(
        cf.records.filter((r) => r.id.startsWith("mail")),
        stackfolioRecords(),
      );
      const text = fake.logs.join("\n");
      for (const secret of [SERVER_IP, OTHER_IP, TOKEN]) assert.ok(!text.includes(secret), `log memuat ${secret}:\n${text}`);
    };
    /** @param {string} name */
    const named = (name) => cf.records.filter((r) => r.name === name && ["A", "AAAA", "CNAME"].includes(r.type));
    return { cf, fake, ctx, checkInvariants, named };
  }

  it("zone tanpa record app: buat origin A + CNAME app, semua proxied dan bertanda", async () => {
    const s = scene();
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), true);
    assert.deepEqual(
      s.named(ORIGIN).map(({ type, content, proxied, comment }) => ({ type, content, proxied, comment })),
      [{ type: "A", content: SERVER_IP, proxied: true, comment: "server-platform: origin" }],
    );
    assert.deepEqual(
      s.named("lajur.stackfolio.web.id").map(({ type, content, proxied, comment }) => ({ type, content, proxied, comment })),
      [{ type: "CNAME", content: ORIGIN, proxied: true, comment: "server-platform: app lajur" }],
    );
    assert.deepEqual(s.cf.tokens, [TOKEN]);
    assert.ok(s.fake.logs.some((l) => l.includes("[dns] lajur.stackfolio.web.id: dibuat")));
    s.checkInvariants();
  });

  it("A manual ke IP origin diambil alih lewat satu request batch", async () => {
    const s = scene([ownOrigin(SERVER_IP), zr("a1", "A", "lajur.stackfolio.web.id", SERVER_IP, null)]);
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), ["replaceRecords a1"]);
    assert.deepEqual(
      s.named("lajur.stackfolio.web.id").map(({ type, content, comment }) => ({ type, content, comment })),
      [{ type: "CNAME", content: ORIGIN, comment: "server-platform: app lajur" }],
    );
    assert.ok(s.fake.logs.some((l) => l.includes("lajur.stackfolio.web.id: diambil alih")));
    s.checkInvariants();
  });

  it("apex dengan A manual + TXT: A diambil alih, TXT apex tetap", async () => {
    const s = scene([zr("a0", "A", "stackfolio.web.id", SERVER_IP, null)]);
    assert.equal(await ensureAppDns(s.ctx, "portfolio", ["stackfolio.web.id"]), true);
    assert.deepEqual(
      s.named("stackfolio.web.id").map(({ type, content }) => ({ type, content })),
      [{ type: "CNAME", content: ORIGIN }],
    );
    s.checkInvariants();
  });

  it("CNAME milik app yang di-toggle DNS-only dikembalikan ke proxied", async () => {
    const s = scene([ownOrigin(SERVER_IP), zr("c1", "CNAME", "lajur.stackfolio.web.id", ORIGIN, "server-platform: app lajur", false)]);
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), true);
    assert.equal(s.named("lajur.stackfolio.web.id")[0]?.proxied, true);
    assert.ok(s.fake.logs.some((l) => l.includes("lajur.stackfolio.web.id: diperbaiki")));
    s.checkInvariants();
  });

  it("record yang sudah benar: tidak ada penulisan", async () => {
    const s = scene([ownOrigin(SERVER_IP), zr("c1", "CNAME", "lajur.stackfolio.web.id", ORIGIN, "server-platform: app lajur")]);
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
    s.checkInvariants();
  });

  it("origin milik platform ke server lain: origin tidak diubah, CNAME tetap dibuat", async () => {
    const s = scene([ownOrigin(OTHER_IP)]);
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), true);
    assert.equal(s.named(ORIGIN)[0]?.content, OTHER_IP);
    assert.equal(s.named("lajur.stackfolio.web.id")[0]?.content, ORIGIN);
    assert.ok(s.fake.logs.some((l) => l.includes("server lain")));
    s.checkInvariants();
  });

  it("origin.<zone> ada tapi bukan buatan platform → ditolak, tidak ada yang ditulis", async () => {
    const s = scene([zr("o9", "A", ORIGIN, SERVER_IP, null)]);
    await assert.rejects(ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), DeployError);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
    s.checkInvariants();
  });

  it("SSL Flexible → ditolak, tidak ada yang ditulis", async () => {
    const s = scene([], { ssl: { z1: "flexible" } });
    await assert.rejects(ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), (/** @type {unknown} */ err) => err instanceof DeployError && /flexible/i.test(err.message));
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
    s.checkInvariants();
  });

  it("SSL off → ditolak", async () => {
    const s = scene([], { ssl: { z1: "off" } });
    await assert.rejects(ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), DeployError);
  });

  it("SSL Full (bukan strict) → jalan dengan peringatan", async () => {
    const s = scene([], { ssl: { z1: "full" } });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), true);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠") && /strict/i.test(l)));
    assert.equal(s.named("lajur.stackfolio.web.id").length, 1);
    s.checkInvariants();
  });

  it("mode SSL tidak bisa dibaca → jalan dengan peringatan", async () => {
    const s = scene([], { ssl: { z1: "unreadable" } });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), true);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠") && /SSL/.test(l)));
    s.checkInvariants();
  });

  it("domain di luar zone mana pun → ditolak dengan petunjuk", async () => {
    const s = scene();
    await assert.rejects(ensureAppDns(s.ctx, "lajur", ["lajur.contoh.test"]), (/** @type {unknown} */ err) => err instanceof DeployError && /zone belum ada/.test(err.message));
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
  });

  it("zone pending → record tetap dibuat, dengan peringatan", async () => {
    const s = scene([], { zones: [{ id: "z1", name: "stackfolio.web.id", status: "pending" }] });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), true);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠") && l.includes("pending")));
    assert.equal(s.named("lajur.stackfolio.web.id").length, 1);
    s.checkInvariants();
  });

  it("domain = origin.<zone> → ditolak", async () => {
    const s = scene();
    await assert.rejects(ensureAppDns(s.ctx, "lajur", [ORIGIN]), DeployError);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
  });

  it("beberapa bentrok dilaporkan sekaligus, tidak ada yang ditulis", async () => {
    const s = scene([
      zr("c1", "CNAME", "lajur.stackfolio.web.id", ORIGIN, "server-platform: app words"),
      zr("a1", "A", "www.stackfolio.web.id", OTHER_IP, null),
    ]);
    await assert.rejects(
      ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id", "www.stackfolio.web.id", "baru.stackfolio.web.id"]),
      (/** @type {unknown} */ err) =>
        err instanceof DeployError && err.message.includes("lajur.stackfolio.web.id") && err.message.includes("www.stackfolio.web.id") && !err.message.includes(OTHER_IP),
    );
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
    s.checkInvariants();
  });

  it("Cloudflare tidak bisa dihubungi → false + peringatan, tidak melempar", async () => {
    const s = scene([], { down: true });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), false);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠") && l.includes("sudo app dns-sync lajur")));
    s.checkInvariants();
  });

  it("pesan error Cloudflare yang memuat IP disamarkan di log", async () => {
    const s = scene([], { down: true, downMessage: `Cloudflare menolak POST (400): content ${SERVER_IP} is invalid` });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), false);
    assert.equal(await pruneAppDns(s.ctx, "lajur", []), false);
    s.checkInvariants();
  });

  it("token tidak melihat zone apa pun → false + peringatan, deploy tidak ditolak", async () => {
    const s = scene([], { zones: [] });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), false);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠") && l.includes("zone") && l.includes("sudo app dns-sync lajur")));
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
  });

  it("tanpa dns.json → false, satu baris info, Cloudflare tidak dipanggil", async () => {
    const s = scene([], {}, { config: false });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), false);
    assert.equal(s.fake.logs.length, 1);
    assert.match(s.fake.logs[0] ?? "", /belum diatur/);
    assert.deepEqual(s.cf.tokens, []);
    assert.deepEqual(s.cf.calls, []);
  });

  it("prune: hapus record milik app yang domainnya sudah tidak dipakai; milik app lain tetap", async () => {
    const s = scene([
      ownOrigin(SERVER_IP),
      zr("c1", "CNAME", "lajur.stackfolio.web.id", ORIGIN, "server-platform: app lajur"),
      zr("c2", "CNAME", "lama.stackfolio.web.id", ORIGIN, "server-platform: app lajur"),
      zr("c3", "CNAME", "words.stackfolio.web.id", ORIGIN, "server-platform: app words"),
    ]);
    assert.equal(await pruneAppDns(s.ctx, "lajur", ["lajur.stackfolio.web.id"]), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), ["deleteRecord c2"]);
    assert.ok(s.fake.logs.some((l) => l.includes("lama.stackfolio.web.id: dihapus")));
    s.checkInvariants();
  });

  it("prune tidak menghapus record yang comment-nya hanya mirip penanda (beda huruf besar/kecil)", async () => {
    const s = scene([ownOrigin(SERVER_IP), zr("m1", "CNAME", "ai.stackfolio.web.id", ORIGIN, "Server-Platform: app lajur")]);
    assert.equal(await pruneAppDns(s.ctx, "lajur", []), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
    assert.equal(s.named("ai.stackfolio.web.id").length, 1);
    s.checkInvariants();
  });

  it("prune di server yang bukan origin aktif: tidak ada yang dihapus, ada peringatan", async () => {
    const s = scene([ownOrigin(OTHER_IP), zr("c2", "CNAME", "lama.stackfolio.web.id", ORIGIN, "server-platform: app lajur")]);
    assert.equal(await pruneAppDns(s.ctx, "lajur", []), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠") && l.includes("bukan origin aktif")));
    s.checkInvariants();
  });

  it("prune tanpa dns.json → false tanpa log", async () => {
    const s = scene([], {}, { config: false });
    assert.equal(await pruneAppDns(s.ctx, "lajur", []), false);
    assert.deepEqual(s.fake.logs, []);
  });

  it("prune saat Cloudflare down → false + peringatan", async () => {
    const s = scene([], { down: true });
    assert.equal(await pruneAppDns(s.ctx, "lajur", []), false);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠")));
  });
});
