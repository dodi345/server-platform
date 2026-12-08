// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CloudflareError, createCloudflare, detectPublicIp } from "../lib/cloudflare.js";

const TOKEN = "cf-token-rahasia-123";

/**
 * fetch palsu: mencatat request, menjawab dari antrean (satu jawaban per request).
 * @param {Array<{ status?: number, body?: unknown, text?: string } | Error>} replies
 */
function fakeFetch(replies) {
  /** @type {{ method: string, url: string, headers: Record<string, string>, body: unknown }[]} */
  const requests = [];
  /** @type {typeof fetch} */
  const fn = async (input, init = {}) => {
    const headers = Object.fromEntries(Object.entries(/** @type {Record<string, string>} */ (init.headers ?? {})).map(([k, v]) => [k.toLowerCase(), v]));
    requests.push({
      method: init.method ?? "GET",
      url: String(input),
      headers,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const reply = replies.shift();
    if (reply === undefined) throw new Error("fake fetch: tidak ada jawaban lagi");
    if (reply instanceof Error) throw reply;
    const text = reply.text ?? JSON.stringify(reply.body ?? { success: true, errors: [], result: null });
    return new Response(text, { status: reply.status ?? 200 });
  };
  return { fn, requests };
}

/** @param {unknown} result @param {{ page?: number, total_pages?: number }} [info] */
const ok = (result, info) => ({ body: { success: true, errors: [], messages: [], result, ...(info ? { result_info: info } : {}) } });

describe("klien API Cloudflare", () => {
  it("mengirim token sebagai Bearer ke api.cloudflare.com", async () => {
    const f = fakeFetch([ok([], { page: 1, total_pages: 1 })]);
    await createCloudflare(TOKEN, { fetch: f.fn }).listZones();
    assert.equal(f.requests[0]?.headers.authorization, `Bearer ${TOKEN}`);
    assert.ok(f.requests[0]?.url.startsWith("https://api.cloudflare.com/client/v4/zones?"));
  });

  it("listZones mengikuti semua halaman", async () => {
    const f = fakeFetch([
      ok(
        [
          { id: "z1", name: "stackfolio.web.id", status: "active" },
          { id: "z2", name: "contoh.test", status: "pending" },
        ],
        { page: 1, total_pages: 2 },
      ),
      ok([{ id: "z3", name: "lain.test", status: "active" }], { page: 2, total_pages: 2 }),
    ]);
    const zones = await createCloudflare(TOKEN, { fetch: f.fn }).listZones();
    assert.deepEqual(zones, [
      { id: "z1", name: "stackfolio.web.id", status: "active" },
      { id: "z2", name: "contoh.test", status: "pending" },
      { id: "z3", name: "lain.test", status: "active" },
    ]);
    assert.equal(f.requests.length, 2);
    assert.equal(new URL(f.requests[1]?.url ?? "").searchParams.get("page"), "2");
  });

  it("listRecords memakai filter nama dan comment yang persis", async () => {
    const record = { id: "r1", type: "CNAME", name: "lajur.stackfolio.web.id", content: "origin.stackfolio.web.id", proxied: true, comment: "server-platform: app lajur", ttl: 1 };
    const f = fakeFetch([ok([record], { page: 1, total_pages: 1 })]);
    const records = await createCloudflare(TOKEN, { fetch: f.fn }).listRecords("z1", {
      name: "lajur.stackfolio.web.id",
      comment: "server-platform: app lajur",
    });
    const url = new URL(f.requests[0]?.url ?? "");
    assert.equal(url.pathname, "/client/v4/zones/z1/dns_records");
    assert.equal(url.searchParams.get("name.exact"), "lajur.stackfolio.web.id");
    assert.equal(url.searchParams.get("comment.exact"), "server-platform: app lajur");
    assert.deepEqual(records, [
      { id: "r1", type: "CNAME", name: "lajur.stackfolio.web.id", content: "origin.stackfolio.web.id", proxied: true, comment: "server-platform: app lajur" },
    ]);
  });

  it("listRecords dengan commentPrefix memakai filter comment.startswith", async () => {
    const f = fakeFetch([ok([], { page: 1, total_pages: 1 })]);
    await createCloudflare(TOKEN, { fetch: f.fn }).listRecords("z1", { commentPrefix: "server-platform: app " });
    assert.equal(new URL(f.requests[0]?.url ?? "").searchParams.get("comment.startswith"), "server-platform: app ");
  });

  it("listRecords mengikuti semua halaman", async () => {
    const r = (/** @type {string} */ id) => ({ id, type: "CNAME", name: `${id}.stackfolio.web.id`, content: "origin.stackfolio.web.id", proxied: true, comment: null });
    const f = fakeFetch([ok([r("a"), r("b")], { page: 1, total_pages: 2 }), ok([r("c")], { page: 2, total_pages: 2 })]);
    const records = await createCloudflare(TOKEN, { fetch: f.fn }).listRecords("z1", {});
    assert.deepEqual(records.map((x) => x.id), ["a", "b", "c"]);
    assert.equal(f.requests.length, 2);
  });

  it("listRecords: record tanpa comment → comment null", async () => {
    const f = fakeFetch([ok([{ id: "r2", type: "TXT", name: "stackfolio.web.id", content: "brevo-code:uji", proxied: false }], { page: 1, total_pages: 1 })]);
    const [record] = await createCloudflare(TOKEN, { fetch: f.fn }).listRecords("z1", { name: "stackfolio.web.id" });
    assert.equal(record?.comment, null);
  });

  it("sslMode mengembalikan nilai setting ssl zone", async () => {
    const f = fakeFetch([ok({ id: "ssl", value: "strict" })]);
    assert.equal(await createCloudflare(TOKEN, { fetch: f.fn }).sslMode("z1"), "strict");
    assert.equal(new URL(f.requests[0]?.url ?? "").pathname, "/client/v4/zones/z1/settings/ssl");
  });

  it("createRecord, updateRecord, deleteRecord memakai method dan path yang benar", async () => {
    const created = { id: "r9", type: "CNAME", name: "lajur.stackfolio.web.id", content: "origin.stackfolio.web.id", proxied: true, comment: "server-platform: app lajur" };
    const f = fakeFetch([ok(created), ok(created), ok({ id: "r9" })]);
    const cf = createCloudflare(TOKEN, { fetch: f.fn });
    const record = await cf.createRecord("z1", {
      type: "CNAME",
      name: "lajur.stackfolio.web.id",
      content: "origin.stackfolio.web.id",
      proxied: true,
      comment: "server-platform: app lajur",
    });
    assert.equal(record.id, "r9");
    await cf.updateRecord("z1", "r9", { proxied: true });
    await cf.deleteRecord("z1", "r9");
    assert.deepEqual(
      f.requests.map((r) => `${r.method} ${new URL(r.url).pathname}`),
      ["POST /client/v4/zones/z1/dns_records", "PATCH /client/v4/zones/z1/dns_records/r9", "DELETE /client/v4/zones/z1/dns_records/r9"],
    );
    assert.equal(/** @type {{ type: string }} */ (f.requests[0]?.body).type, "CNAME");
    assert.equal(/** @type {{ ttl: number }} */ (f.requests[0]?.body).ttl, 1, "ttl 1 = otomatis (wajib di API terbaru)");
    assert.deepEqual(f.requests[1]?.body, { proxied: true });
  });

  it("replaceRecords mengirim satu request batch (hapus + buat)", async () => {
    const f = fakeFetch([ok({ deletes: [], posts: [] })]);
    const post = /** @type {const} */ ({
      type: "CNAME",
      name: "lajur.stackfolio.web.id",
      content: "origin.stackfolio.web.id",
      proxied: true,
      comment: "server-platform: app lajur",
    });
    await createCloudflare(TOKEN, { fetch: f.fn }).replaceRecords("z1", ["r1"], [post]);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0]?.method, "POST");
    assert.equal(new URL(f.requests[0]?.url ?? "").pathname, "/client/v4/zones/z1/dns_records/batch");
    assert.deepEqual(f.requests[0]?.body, { deletes: [{ id: "r1" }], posts: [{ ...post, ttl: 1 }] });
  });

  it("HTTP 200 dengan success:false dianggap error", async () => {
    const f = fakeFetch([{ body: { success: false, errors: [{ code: 81058, message: "An identical record already exists." }], result: null } }]);
    await assert.rejects(
      createCloudflare(TOKEN, { fetch: f.fn }).createRecord("z1", { type: "A", name: "origin.stackfolio.web.id", content: "203.0.113.10", proxied: true, comment: "server-platform: origin" }),
      (/** @type {unknown} */ err) => err instanceof CloudflareError && /identical record already exists/.test(err.message),
    );
  });

  it("HTTP 403 → CloudflareError dengan status 403", async () => {
    const f = fakeFetch([{ status: 403, body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] } }]);
    await assert.rejects(createCloudflare(TOKEN, { fetch: f.fn }).listZones(), (/** @type {unknown} */ err) => err instanceof CloudflareError && err.status === 403);
  });

  it("jawaban bukan JSON → CloudflareError dengan status HTTP-nya", async () => {
    const f = fakeFetch([{ status: 502, text: "<html>Bad gateway</html>" }]);
    await assert.rejects(createCloudflare(TOKEN, { fetch: f.fn }).listZones(), (/** @type {unknown} */ err) => err instanceof CloudflareError && err.status === 502);
  });

  it("gagal terhubung → CloudflareError status 0, 'Cloudflare tidak bisa dihubungi'", async () => {
    const f = fakeFetch([new TypeError("fetch failed")]);
    await assert.rejects(
      createCloudflare(TOKEN, { fetch: f.fn }).listZones(),
      (/** @type {unknown} */ err) => err instanceof CloudflareError && err.status === 0 && err.message.startsWith("Cloudflare tidak bisa dihubungi"),
    );
  });

  it("token tidak pernah muncul di pesan error", async () => {
    const leaky = `Invalid token ${TOKEN}`;
    const f = fakeFetch([{ status: 400, body: { success: false, errors: [{ code: 6003, message: leaky }] } }, new Error(`connect failed for ${TOKEN}`)]);
    const cf = createCloudflare(TOKEN, { fetch: f.fn });
    for (const call of [() => cf.listZones(), () => cf.listZones()]) {
      await assert.rejects(call(), (/** @type {unknown} */ err) => err instanceof CloudflareError && !err.message.includes(TOKEN));
    }
  });
});

describe("detectPublicIp", () => {
  it("membaca baris ip= dari cdn-cgi/trace lewat 1.1.1.1", async () => {
    const f = fakeFetch([{ text: "fl=123\nh=1.1.1.1\nip=203.0.113.10\nts=1\n" }]);
    assert.equal(await detectPublicIp(f.fn), "203.0.113.10");
    assert.equal(f.requests[0]?.url, "https://1.1.1.1/cdn-cgi/trace");
  });

  it("menolak jawaban yang bukan IPv4", async () => {
    const f = fakeFetch([{ text: "fl=123\nip=2001:db8::1\n" }]);
    await assert.rejects(detectPublicIp(f.fn), CloudflareError);
  });
});
