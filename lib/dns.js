// @ts-check
// DNS Cloudflare otomatis: setiap domain app = CNAME proxied ke origin.<zone>, dan IP server
// hanya ada di record A origin.<zone>. Platform hanya mengubah record yang ber-comment penanda
// miliknya (kecuali "ambil alih" A manual yang isinya sama dengan IP origin).
// Output jalur deploy masuk log GitHub Actions: jangan pernah mencetak IP atau isi record A/AAAA.
import fs from "node:fs";
import path from "node:path";
import { CloudflareError, createCloudflare } from "./cloudflare.js";
import { DeployError } from "./errors.js";
import { listAppNames, readActiveManifest } from "./registry.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {import("./cloudflare.js").CloudflareClient} CloudflareClient */
/** @typedef {import("./cloudflare.js").NewRecord} NewRecord */
/** @typedef {import("./cloudflare.js").Zone} Zone */
/** @typedef {import("./cloudflare.js").DnsRecord} DnsRecord */

export const ORIGIN_COMMENT = "server-platform: origin";
const APP_COMMENT_PREFIX = "server-platform: app ";
const ADDRESS_TYPES = new Set(["A", "AAAA", "CNAME"]);
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** @param {string} name */
export const appComment = (name) => `${APP_COMMENT_PREFIX}${name}`;

/** @param {string} zoneName */
export const originName = (zoneName) => `origin.${zoneName}`;

/** @param {string} text */
export const isIpv4 = (text) => IPV4_RE.test(text);

/** @typedef {{ apiToken: string, originIp: string }} DnsConfig */

/**
 * @param {PlatformPaths} paths
 * @returns {DnsConfig | null} null = DNS otomatis belum diatur
 */
export function readDnsConfig(paths) {
  let text;
  try {
    text = fs.readFileSync(paths.dnsConfig, "utf8");
  } catch {
    return null;
  }
  /** @type {any} */
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new DeployError("config DNS rusak: bukan JSON (sudo app dns-setup)");
  }
  if (typeof raw?.apiToken !== "string" || raw.apiToken === "") throw new DeployError("config DNS rusak: token kosong (sudo app dns-setup)");
  if (typeof raw.originIp !== "string" || !isIpv4(raw.originIp)) throw new DeployError("config DNS rusak: IP origin tidak valid (sudo app dns-setup)");
  return { apiToken: raw.apiToken, originIp: raw.originIp };
}

/**
 * @param {PlatformPaths} paths
 * @param {DnsConfig} config
 */
export function writeDnsConfig(paths, config) {
  fs.mkdirSync(path.dirname(paths.dnsConfig), { recursive: true, mode: 0o700 });
  const tmp = `${paths.dnsConfig}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ apiToken: config.apiToken, originIp: config.originIp }, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, paths.dnsConfig);
}

/**
 * Zone tempat domain berada: nama zone sama persis atau akhiran ".<zone>"; yang terpanjang menang.
 * @param {Zone[]} zones
 * @param {string} domain
 * @returns {Zone | null}
 */
export function findZone(zones, domain) {
  /** @type {Zone | null} */
  let best = null;
  for (const zone of zones) {
    if (domain !== zone.name && !domain.endsWith(`.${zone.name}`)) continue;
    if (best === null || zone.name.length > best.name.length) best = zone;
  }
  return best;
}

/**
 * @typedef {{ kind: "ok" } | { kind: "create" } | { kind: "fix", id: string }
 *   | { kind: "adopt", deleteIds: string[] } | { kind: "conflict", reason: string }} RecordDecision
 */

/**
 * Apa yang harus dilakukan pada record di nama domain app. Alasan bentrok tidak pernah memuat
 * isi record (bisa berupa IP, dan pesan ini masuk log deploy).
 * @param {{ app: string, zoneName: string, records: DnsRecord[], originIp: string }} input
 *   records: semua record di nama domain (tipe apa pun); originIp: isi record origin, atau IP
 *   dari config kalau origin akan dibuat
 * @returns {RecordDecision}
 */
export function decideRecord({ app, zoneName, records, originIp }) {
  const address = records.filter((r) => ADDRESS_TYPES.has(r.type));
  if (address.length === 0) return { kind: "create" };

  const owner = address.map((r) => (r.comment?.startsWith(APP_COMMENT_PREFIX) ? r.comment.slice(APP_COMMENT_PREFIX.length) : null)).find((o) => o !== null && o !== app);
  if (owner !== undefined && owner !== null) return { kind: "conflict", reason: `dipakai app "${owner}"` };

  const own = address.find((r) => r.comment === appComment(app));
  if (own !== undefined && address.length === 1) {
    return own.type === "CNAME" && own.content === originName(zoneName) && own.proxied ? { kind: "ok" } : { kind: "fix", id: own.id };
  }

  const only = address[0];
  if (address.length === 1 && only !== undefined && only.type === "A" && only.comment === null && only.content === originIp) {
    return { kind: "adopt", deleteIds: [only.id] };
  }

  const types = [...new Set(address.map((r) => r.type))].sort().join("+");
  return { kind: "conflict", reason: `sudah punya record ${types} yang tidak dibuat platform` };
}

/**
 * Domain yang belum punya sertifikat di storage Caddy (<storage>/<issuer>/<domain>/<domain>.crt).
 * @param {PlatformPaths} paths
 * @param {string[]} domains
 * @returns {string[]}
 */
export function missingCertificates(paths, domains) {
  let issuers = [];
  try {
    issuers = fs.readdirSync(paths.caddyCertificates);
  } catch {
    issuers = [];
  }
  return domains.filter((domain) => !issuers.some((issuer) => fs.existsSync(path.join(paths.caddyCertificates, issuer, domain, `${domain}.crt`))));
}

// ---- Orkestrasi (memanggil Cloudflare) ------------------------------------------------------

/** @typedef {{ paths: PlatformPaths, sys: System, cloudflare?: (apiToken: string) => CloudflareClient }} DnsContext */

/** Pesan untuk log deploy: alamat IPv4 apa pun disamarkan. */
const scrub = (/** @type {string} */ text) => text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<ip>");

/**
 * @param {DnsContext} ctx
 * @param {DnsConfig} config
 */
const clientFor = (ctx, config) => (ctx.cloudflare ?? createCloudflare)(config.apiToken);

/**
 * Record origin.<zone>: belum ada, milik platform (A bertanda), atau milik orang lain.
 * @param {DnsRecord[]} records semua record di nama origin.<zone>
 * @returns {{ kind: "missing" } | { kind: "owned", record: DnsRecord } | { kind: "foreign" }}
 */
export function classifyOrigin(records) {
  const address = records.filter((r) => ADDRESS_TYPES.has(r.type));
  if (address.length === 0) return { kind: "missing" };
  const only = address[0];
  if (address.length === 1 && only !== undefined && only.type === "A" && only.comment === ORIGIN_COMMENT) return { kind: "owned", record: only };
  return { kind: "foreign" };
}

/** @typedef {{ zone: Zone, originIp: string, createOrigin: boolean }} ZonePlan */

/**
 * Cek satu zone sekali per run: status, mode SSL, dan record origin.
 * @param {CloudflareClient} cf
 * @param {Zone} zone
 * @param {DnsConfig} config
 * @param {string[]} problems
 * @param {string[]} warnings
 * @returns {Promise<ZonePlan | null>} null = origin bentrok (sudah dicatat di problems)
 */
async function inspectZone(cf, zone, config, problems, warnings) {
  if (zone.status !== "active") warnings.push(`zone ${zone.name} berstatus ${zone.status} (nameserver belum diganti?); record tetap dibuat`);

  /** @type {string | null} */
  let mode = null;
  try {
    mode = await cf.sslMode(zone.id);
  } catch (error) {
    if (!(error instanceof CloudflareError) || error.status === 0) throw error;
    warnings.push(`mode SSL zone ${zone.name} tidak bisa dibaca (token perlu izin Zone Settings: Read); pastikan Full (strict)`);
  }
  if (mode === "off" || mode === "flexible") {
    problems.push(`zone ${zone.name}: SSL/TLS masih ${mode === "off" ? "Off" : "Flexible"} (membuat redirect loop); ubah ke Full (strict) di Cloudflare`);
  } else if (mode !== null && mode !== "strict") {
    warnings.push(`zone ${zone.name}: SSL/TLS "${mode}"; disarankan Full (strict)`);
  }

  const origin = classifyOrigin(await cf.listRecords(zone.id, { name: originName(zone.name) }));
  if (origin.kind === "foreign") {
    problems.push(`${originName(zone.name)}: sudah ada tapi tidak dibuat platform (nama ini dipakai platform untuk IP server); hapus dulu di Cloudflare`);
    return null;
  }
  if (origin.kind === "missing") return { zone, originIp: config.originIp, createOrigin: true };
  if (origin.record.content !== config.originIp) {
    warnings.push(`${originName(zone.name)} mengarah ke server lain; deploy di sini tidak memindahkan trafik (sudo app dns-origin untuk memindahkan)`);
  }
  return { zone, originIp: origin.record.content, createOrigin: false };
}

/**
 * Pastikan setiap domain app punya CNAME proxied ke origin.<zone>. Semua pemeriksaan dulu, baru
 * menulis: kalau ada yang bentrok, tidak ada yang diubah.
 * @param {DnsContext} ctx
 * @param {string} name
 * @param {string[]} domains
 * @returns {Promise<boolean>} true = DNS diperiksa/diterapkan; false = belum diatur atau Cloudflare bermasalah
 * @throws {DeployError} kalau ada bentrok (deploy ditolak)
 */
export async function ensureAppDns(ctx, name, domains) {
  const { paths, sys } = ctx;
  const config = readDnsConfig(paths);
  if (config === null) {
    sys.log("[dns] DNS otomatis belum diatur (sudo app dns-setup)");
    return false;
  }
  const cf = clientFor(ctx, config);
  try {
    const zones = await cf.listZones();
    if (zones.length === 0) {
      // Biasanya izin token berubah (Cloudflare menyaring daftar zone, bukan menolak): masalah token, bukan isi DNS.
      sys.log(`[dns] ⚠ token Cloudflare tidak melihat zone apa pun (cek izin Zone: Read). DNS tidak diperiksa; ulangi dengan sudo app dns-sync ${name}`);
      return false;
    }
    /** @type {string[]} */
    const problems = [];
    /** @type {string[]} */
    const warnings = [];
    /** @type {Map<string, ZonePlan | null>} */
    const zonePlans = new Map();
    /** @type {{ domain: string, zone: Zone, decision: RecordDecision }[]} */
    const plans = [];

    for (const domain of domains) {
      const zone = findZone(zones, domain);
      if (zone === null) {
        problems.push(`${domain}: zone belum ada di akun Cloudflare (tambahkan domainnya di Cloudflare, lalu ganti nameserver di registrar)`);
        continue;
      }
      if (domain === originName(zone.name)) {
        problems.push(`${domain}: nama ini dipakai platform untuk IP server; pakai nama lain`);
        continue;
      }
      if (!zonePlans.has(zone.id)) zonePlans.set(zone.id, await inspectZone(cf, zone, config, problems, warnings));
      const zonePlan = zonePlans.get(zone.id);
      if (!zonePlan) continue;
      const decision = decideRecord({ app: name, zoneName: zone.name, records: await cf.listRecords(zone.id, { name: domain }), originIp: zonePlan.originIp });
      if (decision.kind === "conflict") problems.push(`${domain}: ${decision.reason}; hapus atau ubah dulu di Cloudflare`);
      else plans.push({ domain, zone, decision });
    }

    for (const warning of warnings) sys.log(`[dns] ⚠ ${scrub(warning)}`);
    if (problems.length > 0) throw new DeployError(scrub(`DNS ditolak:\n  - ${problems.join("\n  - ")}`));

    for (const zonePlan of zonePlans.values()) {
      if (!zonePlan?.createOrigin) continue;
      const origin = originName(zonePlan.zone.name);
      await cf.createRecord(zonePlan.zone.id, { type: "A", name: origin, content: config.originIp, proxied: true, comment: ORIGIN_COMMENT });
      sys.log(`[dns] ${origin}: dibuat (A ke IP server ini)`);
    }
    let changed = 0;
    for (const { domain, zone, decision } of plans) {
      const target = originName(zone.name);
      /** @type {NewRecord} */
      const cname = { type: "CNAME", name: domain, content: target, proxied: true, comment: appComment(name) };
      if (decision.kind === "create") {
        await cf.createRecord(zone.id, cname);
        sys.log(`[dns] ${domain}: dibuat (CNAME → ${target})`);
      } else if (decision.kind === "fix") {
        await cf.updateRecord(zone.id, decision.id, { content: target, proxied: true, comment: appComment(name) });
        sys.log(`[dns] ${domain}: diperbaiki (CNAME → ${target}, proxied)`);
      } else if (decision.kind === "adopt") {
        await cf.replaceRecords(zone.id, decision.deleteIds, [cname]);
        sys.log(`[dns] ${domain}: diambil alih (A manual → CNAME ${target})`);
      } else {
        continue;
      }
      changed += 1;
    }
    if (changed === 0) sys.log(`[dns] ${domains.length} domain sudah benar`);
    return true;
  } catch (error) {
    if (!(error instanceof CloudflareError)) throw error;
    sys.log(`[dns] ⚠ ${scrub(error.message)}. DNS tidak diperiksa; ulangi dengan sudo app dns-sync ${name}`);
    return false;
  }
}

/**
 * Hapus record milik app yang domainnya tidak ada lagi di keepDomains ([] = semua, untuk remove).
 * Hanya dilakukan di zone yang origin-nya mengarah ke server ini: server lain yang sedang melayani
 * trafik tidak boleh kehilangan record-nya.
 * @param {DnsContext} ctx
 * @param {string} name
 * @param {string[]} keepDomains
 * @returns {Promise<boolean>} false = belum diatur atau Cloudflare bermasalah
 */
export async function pruneAppDns(ctx, name, keepDomains) {
  const { paths, sys } = ctx;
  const config = readDnsConfig(paths);
  if (config === null) return false;
  const cf = clientFor(ctx, config);
  try {
    for (const zone of await cf.listZones()) {
      // Filter comment Cloudflare tidak peka huruf besar/kecil: cek ulang persis di sini.
      const stale = (await cf.listRecords(zone.id, { comment: appComment(name) })).filter((r) => r.comment === appComment(name) && !keepDomains.includes(r.name));
      if (stale.length === 0) continue;
      const origin = classifyOrigin(await cf.listRecords(zone.id, { name: originName(zone.name) }));
      const active = origin.kind === "owned" && origin.record.content === config.originIp;
      for (const record of stale) {
        if (active) {
          await cf.deleteRecord(zone.id, record.id);
          sys.log(`[dns] ${record.name}: dihapus (tidak dipakai ${name} lagi)`);
        } else {
          sys.log(`[dns] ⚠ ${record.name} tidak dihapus: server ini bukan origin aktif zone ${zone.name}`);
        }
      }
    }
    return true;
  } catch (error) {
    if (!(error instanceof CloudflareError)) throw error;
    sys.log(`[dns] ⚠ ${scrub(error.message)}. Record lama ${name} belum dibersihkan; ulangi dengan sudo app dns-sync ${name}`);
    return false;
  }
}

// ---- Untuk perintah admin (boleh menampilkan IP: hanya di terminal server) -------------------

/**
 * @param {DnsContext} ctx
 * @returns {{ config: DnsConfig, cf: CloudflareClient }}
 */
function requireDns(ctx) {
  const config = readDnsConfig(ctx.paths);
  if (config === null) throw new DeployError("DNS otomatis belum diatur: sudo app dns-setup");
  return { config, cf: clientFor(ctx, config) };
}

/**
 * @typedef {{ zoneId: string, zone: string, recordId: string, from: string, to: string, apps: string[] }} OriginMove
 *   apps: app pemilik record di zone itu (ikut pindah bersama origin)
 */

/**
 * Origin milik platform yang belum mengarah ke server ini (untuk cutover).
 * @param {DnsContext} ctx
 * @returns {Promise<OriginMove[]>}
 */
export async function planOriginMoves(ctx) {
  const { config, cf } = requireDns(ctx);
  /** @type {OriginMove[]} */
  const moves = [];
  for (const zone of await cf.listZones()) {
    const origin = classifyOrigin(await cf.listRecords(zone.id, { name: originName(zone.name) }));
    if (origin.kind === "owned" && origin.record.content !== config.originIp) {
      const owned = await cf.listRecords(zone.id, { commentPrefix: APP_COMMENT_PREFIX });
      const apps = [...new Set(owned.flatMap((r) => (r.comment?.startsWith(APP_COMMENT_PREFIX) ? [r.comment.slice(APP_COMMENT_PREFIX.length)] : [])))].sort();
      moves.push({ zoneId: zone.id, zone: zone.name, recordId: origin.record.id, from: origin.record.content, to: config.originIp, apps });
    }
  }
  return moves;
}

/** @type {Record<RecordDecision["kind"], string>} */
const DECISION_LABEL = { ok: "ok", create: "belum ada", fix: "perlu diperbaiki", adopt: "manual (bisa diambil alih)", conflict: "bentrok" };

/**
 * Kondisi DNS untuk `app dns-status`: origin per zone, lalu status tiap domain app aktif.
 * Hanya membaca.
 * @param {DnsContext} ctx
 * @returns {Promise<string[]>}
 */
export async function dnsStatusLines(ctx) {
  const { config, cf } = requireDns(ctx);
  const zones = await cf.listZones();
  /** @type {Map<string, { zone: Zone, items: { app: string, domain: string }[] }>} */
  const byZone = new Map();
  /** @type {string[]} */
  const outside = [];
  let apps = 0;
  for (const app of listAppNames(ctx.paths)) {
    const manifest = readActiveManifest(ctx.paths, app);
    if (manifest === null) continue;
    apps += 1;
    for (const domain of manifest.domains) {
      const zone = findZone(zones, domain);
      if (zone === null) {
        outside.push(`${domain} (${app}): zone belum ada di akun Cloudflare`);
        continue;
      }
      const entry = byZone.get(zone.id) ?? { zone, items: [] };
      entry.items.push({ app, domain });
      byZone.set(zone.id, entry);
    }
  }
  if (apps === 0) return ["Belum ada app yang di-deploy."];

  /** @type {string[]} */
  const lines = [];
  for (const { zone, items } of byZone.values()) {
    const origin = classifyOrigin(await cf.listRecords(zone.id, { name: originName(zone.name) }));
    const originText =
      origin.kind === "missing"
        ? "belum ada"
        : origin.kind === "foreign"
          ? "bentrok (bukan buatan platform)"
          : `${origin.record.content} (${origin.record.content === config.originIp ? "server ini" : "server lain"})`;
    let ssl = "";
    try {
      ssl = await cf.sslMode(zone.id);
    } catch (error) {
      if (!(error instanceof CloudflareError) || error.status === 0) throw error;
      ssl = "tidak terbaca";
    }
    lines.push(`${originName(zone.name)}: ${originText} · SSL ${ssl} · zone ${zone.status}`);
    const originIp = origin.kind === "owned" ? origin.record.content : config.originIp;
    for (const { app, domain } of items) {
      const decision = decideRecord({ app, zoneName: zone.name, records: await cf.listRecords(zone.id, { name: domain }), originIp });
      const label = decision.kind === "conflict" ? `bentrok: ${decision.reason}` : DECISION_LABEL[decision.kind];
      lines.push(`  ${domain} (${app}): ${label}`);
    }
  }
  return [...lines, ...outside];
}
