// @ts-check
// Katalog runtime (lib/runtimes.txt, dibaca juga oleh bash), resolusi perintah per tipe app, dan setup.json.
import fs from "node:fs";
import path from "node:path";
import { RuntimeError } from "./errors.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./manifest.js").ServiceManifest} ServiceManifest */
/** @typedef {"node" | "php" | "python" | "go"} Lang */
/** @typedef {{ lang: Lang, version: string | null }} RuntimeSpec */

const LABELS = { node: "Node", php: "PHP", python: "Python", go: "Go" };

/** @returns {Record<Lang, string[]>} */
export function readCatalog() {
  const text = fs.readFileSync(new URL("./runtimes.txt", import.meta.url), "utf8");
  /** @type {Record<string, string[]>} */
  const catalog = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [lang, ...versions] = line.split(/\s+/);
    catalog[lang] = versions.filter((v) => v !== "-");
  }
  return /** @type {Record<Lang, string[]>} */ (catalog);
}

/** Format versi per bahasa: Node mayor saja, PHP dan Python mayor.minor. */
const VERSION_RE = { node: /^\d+$/, php: /^\d+\.\d+$/, python: /^\d+\.\d+$/ };

/**
 * Satu entri "bahasa:versi" (go tanpa versi). Tanpa `supported`, cukup bahasa dikenal dan format versi benar:
 * dipakai untuk entri setup.json dan runtime yang mungkin sudah terpasang walau tidak ada lagi di runtimes.txt.
 * @param {string} item
 * @param {{ supported?: boolean }} [opts] supported: versi harus ada di runtimes.txt (pilihan baru)
 * @returns {RuntimeSpec}
 */
export function parseRuntime(item, opts = {}) {
  const catalog = readCatalog();
  const [rawLang = "", rawVersion] = item.trim().split(":");
  const lang = rawLang.trim().toLowerCase();
  if (!Object.hasOwn(catalog, lang)) throw new RuntimeError(`bahasa tidak dikenal: ${lang}`);
  const l = /** @type {Lang} */ (lang);
  const version = rawVersion?.trim() || null;
  if (l === "go") {
    if (version) throw new RuntimeError("go ditulis tanpa versi");
    return { lang: l, version: null };
  }
  if (!version) throw new RuntimeError(`versi wajib untuk ${l}, mis. ${l}:${catalog[l].at(-1)}`);
  if (!VERSION_RE[l].test(version)) {
    throw new RuntimeError(`versi ${LABELS[l]} tidak valid: "${version}" (mis. ${l}:${catalog[l].at(-1)})`);
  }
  const spec = { lang: l, version };
  if (opts.supported) checkSupported(spec);
  return spec;
}

/**
 * Versi harus ada di runtimes.txt (untuk memasang runtime baru).
 * @param {RuntimeSpec} spec
 */
export function checkSupported(spec) {
  const versions = readCatalog()[spec.lang];
  if (spec.version !== null && !versions.includes(spec.version)) {
    throw new RuntimeError(`${LABELS[spec.lang]} ${spec.version} tidak didukung (pilihan: ${versions.join(", ")})`);
  }
}

/**
 * @param {string} text mis. "node:24,php:8.6,go" atau "none"
 * @param {{ supported?: boolean }} [opts] default: versi harus ada di runtimes.txt
 * @returns {RuntimeSpec[]}
 */
export function parseRuntimeList(text, opts = { supported: true }) {
  const trimmed = text.trim();
  if (trimmed === "" || trimmed === "none") return [];
  /** @type {RuntimeSpec[]} */
  const result = [];
  for (const item of trimmed.split(",")) {
    const spec = parseRuntime(item, opts);
    if (!result.some((r) => r.lang === spec.lang && r.version === spec.version)) result.push(spec);
  }
  return result;
}

/** @param {RuntimeSpec} spec */
export function formatRuntime(spec) {
  return spec.version ? `${spec.lang}:${spec.version}` : spec.lang;
}

/** @param {RuntimeSpec} spec */
export function runtimeLabel(spec) {
  return spec.version ? `${LABELS[spec.lang]} ${spec.version}` : LABELS[spec.lang];
}

/**
 * @param {PlatformPaths} paths
 * @param {string} lang
 * @param {string} version
 */
export function runtimeHome(paths, lang, version) {
  return `${paths.runtimes}/${lang}/${version}`;
}

/**
 * PHP CLI app php: pembungkus `php` (`frankenphp php-cli "$@"`, dibuat saat runtime dipasang) lewat symlink versi.
 * Dipakai untuk perintah "php" dan sebagai PHP_BINARY: binary frankenphp sendiri menolak "<file>.php" sebagai
 * argumen, jadi proses anak PHP (Laravel schedule:work, queue:listen; Symfony PhpExecutableFinder) gagal tanpanya.
 * @param {PlatformPaths} paths
 * @param {string} version mayor.minor
 */
export function phpBinary(paths, version) {
  return `${runtimeHome(paths, "php", version)}/php`;
}

/**
 * @param {{ type: string, [key: string]: any }} manifest
 * @returns {RuntimeSpec | null}
 */
export function runtimeOf(manifest) {
  if (manifest.type === "node") return { lang: "node", version: manifest.node };
  if (manifest.type === "python") return { lang: "python", version: manifest.python };
  if (manifest.type === "php") return { lang: "php", version: manifest.php };
  return null;
}

/**
 * Petakan perintah ke path absolut: "node"/"python"/"php" ke runtime versi app; app binary: path program di release.
 * start/worker/release (manifest sudah membuang "./"): nama tanpa "/" = file di release. `exec` (perintah ketikan
 * `app exec`): hanya path dengan "/" (mis. ./api, bin/tool) yang di release; nama biasa (ls) dicari di PATH.
 * @param {PlatformPaths} paths
 * @param {string} appDir
 * @param {ServiceManifest} manifest
 * @param {string[]} command
 * @param {{ exec?: boolean }} [opts]
 * @returns {string[]}
 */
export function resolveCommand(paths, appDir, manifest, command, opts = {}) {
  const [head, ...rest] = command;
  if (head === "node") {
    if (manifest.type === "node") return [`${runtimeHome(paths, "node", manifest.node)}/bin/node`, ...rest];
    return [paths.nodeBin, ...rest];
  }
  if (head === "python" && manifest.type === "python") return [`${paths.pythonPrefix}${manifest.python}`, ...rest];
  if (head === "php" && manifest.type === "php") return [phpBinary(paths, manifest.php), ...rest];
  if (manifest.type === "binary" && head && !head.startsWith("/") && (!opts.exec || head.includes("/"))) {
    return [`${appDir}/${head.replace(/^(?:\.\/)+/, "")}`, ...rest];
  }
  return command;
}

/**
 * @param {PlatformPaths} paths
 * @param {string} appDir
 * @param {ServiceManifest} manifest
 * @returns {string[]}
 */
export function serviceArgv(paths, appDir, manifest) {
  if (manifest.type === "php" && manifest.root) {
    return [
      `${runtimeHome(paths, "php", manifest.php)}/frankenphp`,
      "run",
      "--config",
      `${appDir}/.server-platform/frankenphp.caddy`,
      "--adapter",
      "caddyfile",
    ];
  }
  return resolveCommand(paths, appDir, manifest, /** @type {string[]} */ (manifest.start));
}

/**
 * @param {PlatformPaths} paths
 * @returns {{ runtimes: RuntimeSpec[], exists: boolean }}
 */
export function readSetup(paths) {
  if (!fs.existsSync(paths.setupConfig)) return { runtimes: [], exists: false };
  const data = JSON.parse(fs.readFileSync(paths.setupConfig, "utf8"));
  const list = Array.isArray(data.runtimes) ? data.runtimes.join(",") : "";
  try {
    // Tanpa cek katalog: versi yang sudah dihapus dari runtimes.txt tetap tercatat (server lama tetap bisa update).
    return { runtimes: parseRuntimeList(list, { supported: false }), exists: true };
  } catch (error) {
    if (error instanceof RuntimeError) throw new RuntimeError(`${paths.setupConfig}: ${error.message}`);
    throw error;
  }
}

/**
 * @param {PlatformPaths} paths
 * @param {RuntimeSpec[]} runtimes
 */
export function writeSetup(paths, runtimes) {
  const names = runtimes.map(formatRuntime).sort();
  fs.mkdirSync(path.dirname(paths.setupConfig), { recursive: true, mode: 0o700 });
  const tmp = `${paths.setupConfig}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ runtimes: names }, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, paths.setupConfig);
}
