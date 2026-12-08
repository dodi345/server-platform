// @ts-check
// Klien tipis Cloudflare API v4 untuk DNS otomatis: zone, setting SSL, dan record DNS.
// Token hanya dikirim di header Authorization dan disembunyikan dari setiap pesan error.

export class CloudflareError extends Error {
  /**
   * @param {string} message
   * @param {number} status kode HTTP; 0 = tidak terhubung atau timeout
   */
  constructor(message, status) {
    super(message);
    this.name = "CloudflareError";
    this.status = status;
  }
}

/** @typedef {{ id: string, name: string, status: string }} Zone */
/** @typedef {{ id: string, type: string, name: string, content: string, proxied: boolean, comment: string | null }} DnsRecord */
/** @typedef {{ type: "A" | "CNAME", name: string, content: string, proxied: boolean, comment: string }} NewRecord */

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * @param {string} apiToken
 * @param {{ fetch?: typeof fetch, baseUrl?: string, timeoutMs?: number }} [deps]
 */
export function createCloudflare(apiToken, deps = {}) {
  const fetchFn = deps.fetch ?? fetch;
  const baseUrl = deps.baseUrl ?? "https://api.cloudflare.com/client/v4";
  const timeoutMs = deps.timeoutMs ?? 15_000;

  /** @param {string} message */
  const hide = (message) => (apiToken ? message.split(apiToken).join("<rahasia>") : message);

  /**
   * @param {string} method
   * @param {string} path
   * @param {{ query?: Record<string, string>, body?: unknown }} [opts]
   * @returns {Promise<{ result: any, result_info?: { total_pages?: number } }>}
   */
  async function request(method, path, opts = {}) {
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(opts.query ?? {})) url.searchParams.set(key, value);
    let res;
    try {
      res = await fetchFn(url.toString(), {
        method,
        headers: {
          authorization: `Bearer ${apiToken}`,
          ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new CloudflareError(`Cloudflare tidak bisa dihubungi: ${hide(error instanceof Error ? error.message : String(error))}`, 0);
    }
    const text = await res.text().catch(() => "");
    /** @type {any} */
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (!res.ok || json === null || json.success !== true) {
      const first = Array.isArray(json?.errors) ? json.errors[0] : null;
      const detail = typeof first?.message === "string" ? `: ${hide(first.message)}` : "";
      throw new CloudflareError(`Cloudflare menolak ${method} (${res.status})${detail}`, res.status);
    }
    return json;
  }

  /**
   * Ambil semua halaman hasil list.
   * @param {string} path
   * @param {Record<string, string>} query
   * @param {number} perPage
   */
  async function listAll(path, query, perPage) {
    /** @type {any[]} */
    const out = [];
    for (let page = 1; page <= 1000; page += 1) {
      const json = await request("GET", path, { query: { ...query, per_page: String(perPage), page: String(page) } });
      if (Array.isArray(json.result)) out.push(...json.result);
      const total = json.result_info?.total_pages ?? 1;
      if (page >= total) break;
    }
    return out;
  }

  /** @param {any} r @returns {DnsRecord} */
  const toRecord = (r) => ({
    id: String(r.id),
    type: String(r.type),
    name: String(r.name),
    content: String(r.content),
    proxied: r.proxied === true,
    comment: typeof r.comment === "string" && r.comment !== "" ? r.comment : null,
  });

  /** @param {string} id */
  const zonePath = (id) => `/zones/${encodeURIComponent(id)}`;
  /** ttl 1 = otomatis (wajib diisi di API terbaru untuk A/CNAME). @param {NewRecord} record */
  const withTtl = (record) => ({ ...record, ttl: 1 });

  return {
    /** @returns {Promise<Zone[]>} */
    async listZones() {
      const zones = await listAll("/zones", {}, 50);
      return zones.map((z) => ({ id: String(z.id), name: String(z.name), status: String(z.status) }));
    },

    /** @param {string} zoneId @returns {Promise<string>} */
    async sslMode(zoneId) {
      const json = await request("GET", `${zonePath(zoneId)}/settings/ssl`);
      return String(json.result?.value ?? "");
    },

    /**
     * @param {string} zoneId
     * @param {{ name?: string, comment?: string, commentPrefix?: string }} filter
     *   (filter comment di Cloudflare tidak peka huruf besar/kecil: cek ulang di pemanggil)
     * @returns {Promise<DnsRecord[]>}
     */
    async listRecords(zoneId, filter) {
      /** @type {Record<string, string>} */
      const query = {};
      if (filter.name !== undefined) query["name.exact"] = filter.name;
      if (filter.comment !== undefined) query["comment.exact"] = filter.comment;
      if (filter.commentPrefix !== undefined) query["comment.startswith"] = filter.commentPrefix;
      const records = await listAll(`${zonePath(zoneId)}/dns_records`, query, 100);
      return records.map(toRecord);
    },

    /** @param {string} zoneId @param {NewRecord} record @returns {Promise<DnsRecord>} */
    async createRecord(zoneId, record) {
      const json = await request("POST", `${zonePath(zoneId)}/dns_records`, { body: withTtl(record) });
      return toRecord(json.result);
    },

    /**
     * @param {string} zoneId
     * @param {string} recordId
     * @param {{ content?: string, proxied?: boolean, comment?: string }} patch
     */
    async updateRecord(zoneId, recordId, patch) {
      await request("PATCH", `${zonePath(zoneId)}/dns_records/${encodeURIComponent(recordId)}`, { body: patch });
    },

    /** @param {string} zoneId @param {string} recordId */
    async deleteRecord(zoneId, recordId) {
      await request("DELETE", `${zonePath(zoneId)}/dns_records/${encodeURIComponent(recordId)}`);
    },

    /**
     * Hapus dan buat record dalam satu request (dipakai untuk mengganti A menjadi CNAME;
     * update biasa tidak boleh mengganti tipe record).
     * @param {string} zoneId
     * @param {string[]} deleteIds
     * @param {NewRecord[]} posts
     */
    async replaceRecords(zoneId, deleteIds, posts) {
      await request("POST", `${zonePath(zoneId)}/dns_records/batch`, {
        body: { deletes: deleteIds.map((id) => ({ id })), posts: posts.map(withTtl) },
      });
    },
  };
}

/** @typedef {ReturnType<typeof createCloudflare>} CloudflareClient */

/**
 * IP publik IPv4 server ini, dari https://1.1.1.1/cdn-cgi/trace. Alamat literal IPv4 memaksa
 * koneksi lewat IPv4, jadi server yang juga punya IPv6 tetap menjawab alamat IPv4-nya.
 * @param {typeof fetch} [fetchFn]
 * @returns {Promise<string>}
 */
export async function detectPublicIp(fetchFn = fetch) {
  let text;
  try {
    const res = await fetchFn("https://1.1.1.1/cdn-cgi/trace", { signal: AbortSignal.timeout(10_000) });
    text = await res.text();
  } catch (error) {
    throw new CloudflareError(`IP publik tidak bisa dideteksi: ${error instanceof Error ? error.message : String(error)}`, 0);
  }
  const ip = /^ip=(.+)$/m.exec(text)?.[1]?.trim() ?? "";
  if (!IPV4_RE.test(ip)) throw new CloudflareError("IP publik tidak bisa dideteksi (bukan IPv4); isi manual dengan --ip", 0);
  return ip;
}
