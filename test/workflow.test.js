// @ts-check
// Workflow GitHub: langkah "Baca deploy.json" dijalankan sungguhan terhadap template contoh,
// dan action pihak ketiga harus dikunci ke commit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { parseManifest } from "../lib/manifest.js";

const root = path.resolve(import.meta.dirname, "..");
const workflow = fs.readFileSync(path.join(root, ".github/workflows/deploy.yml"), "utf8");

/** Skrip node inline langkah "Baca deploy.json": teks di antara `-e '` dan `'` penutup. */
function manifestScript() {
  const step = workflow.slice(workflow.indexOf("- name: Baca deploy.json"));
  const start = step.indexOf("node --input-type=module -e '") + "node --input-type=module -e '".length;
  const end = step.indexOf("\n          '", start);
  assert.ok(start > 0 && end > start, "skrip inline tidak ditemukan");
  return step.slice(start, end);
}

/**
 * @param {unknown} manifest isi deploy.json
 * @returns {{ status: number | null, output: string }}
 */
function runStep(manifest) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "server-platform-wf-"));
  try {
    fs.writeFileSync(path.join(dir, "deploy.json"), JSON.stringify(manifest));
    const out = path.join(dir, "github-output");
    fs.writeFileSync(out, "");
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", manifestScript()], {
      cwd: dir,
      env: { ...process.env, GITHUB_OUTPUT: out },
      encoding: "utf8",
    });
    return { status: r.status, output: fs.readFileSync(out, "utf8") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** @param {string} name */
function template(name) {
  return JSON.parse(fs.readFileSync(path.join(root, "templates", name), "utf8"));
}

describe("workflow deploy.yml: langkah Baca deploy.json", () => {
  it("app node lama: output persis node=24, sisanya kosong", () => {
    const r = runStep(template("deploy.node.json"));
    assert.equal(r.status, 0);
    assert.equal(r.output, "node=24\npython=\nphp=\ngo=\n");
  });

  it("app python: python=3.12", () => {
    const r = runStep(template("deploy.python.json"));
    assert.equal(r.status, 0);
    assert.equal(r.output, "node=\npython=3.12\nphp=\ngo=\n");
  });

  it("app php: php=8.6", () => {
    const r = runStep(template("deploy.php.json"));
    assert.equal(r.status, 0);
    assert.equal(r.output, "node=\npython=\nphp=8.6\ngo=\n");
  });

  it("app binary: go=1.27", () => {
    const r = runStep(template("deploy.binary.json"));
    assert.equal(r.status, 0);
    assert.equal(r.output, "node=\npython=\nphp=\ngo=1.27\n");
  });

  it("versi php tidak valid → gagal", () => {
    const r = runStep({ ...template("deploy.php.json"), php: "7" });
    assert.notEqual(r.status, 0);
  });

  it("versi go tidak valid → gagal", () => {
    const r = runStep({ ...template("deploy.binary.json"), go: "latest" });
    assert.notEqual(r.status, 0);
  });
});

describe("workflow deploy.yml: action", () => {
  it("action baru dikunci ke commit", () => {
    for (const action of ["shivammathur/setup-php", "actions/setup-go"]) {
      const line = workflow.split("\n").find((l) => l.includes(`uses: ${action}@`));
      assert.ok(line, `${action} tidak dipakai`);
      assert.match(line, /@[0-9a-f]{40} # v?\d/);
    }
  });
});

describe("templates", () => {
  it("template contoh lolos parseManifest", () => {
    const names = fs.readdirSync(path.join(root, "templates")).filter((n) => /^deploy\..+\.json$/.test(n));
    assert.deepEqual(names.sort(), ["deploy.binary.json", "deploy.node.json", "deploy.php.json", "deploy.python.json", "deploy.static.json"]);
    for (const n of names) assert.doesNotThrow(() => parseManifest(template(n)), n);
  });
});
