// Pruebas de la puerta de auditoría: corre el script con un `npm` falso en el PATH.
// Uso: node --test scripts/audit-gate.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const GATE = fileURLToPath(new URL("./audit-gate.mjs", import.meta.url));

function run(auditJson, { exitCode = 0, allowlist } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "audit-gate-"));
  const bin = join(dir, "bin");
  spawnSync("mkdir", ["-p", bin]);
  writeFileSync(join(dir, "audit.json"), JSON.stringify(auditJson));
  writeFileSync(join(bin, "npm"), `#!/bin/sh\ncat "${join(dir, "audit.json")}"\nexit ${exitCode}\n`);
  chmodSync(join(bin, "npm"), 0o755);
  if (allowlist) writeFileSync(join(dir, "audit-allowlist.json"), JSON.stringify(allowlist));
  const r = spawnSync(process.execPath, [GATE], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
}

const clean = { vulnerabilities: {}, metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } } };
const withHigh = (pkg, ghsa) => ({
  vulnerabilities: { [pkg]: { via: [{ url: `https://github.com/advisories/${ghsa}`, severity: "high", title: "ReDoS", range: "<=1.0.0" }] } },
  metadata: { vulnerabilities: { high: 1, total: 1 } },
});

test("sin avisos → pasa", () => {
  assert.equal(run(clean).code, 0);
});

test("el registro falla (npm sale con 0 y un JSON de error) → falla cerrado", () => {
  const r = run({ message: "request to https://registry.npmjs.org failed", error: { code: "ENOTFOUND", summary: "registry down" } });
  assert.equal(r.code, 1);
  assert.match(r.out, /npm audit falló/);
});

test("una respuesta sin metadata.vulnerabilities → falla cerrado", () => {
  const r = run({ vulnerabilities: {} });
  assert.equal(r.code, 1);
  assert.match(r.out, /sin el resumen/);
});

test("un aviso alto sin excepción → falla", () => {
  assert.equal(run(withHigh("pkg-a", "GHSA-aaaa-bbbb-cccc"), { exitCode: 1 }).code, 1);
});

test("la excepción cubre su aviso en su paquete, no el mismo aviso en otro paquete", () => {
  const allowlist = [{ id: "GHSA-aaaa-bbbb-cccc", package: "pkg-a", reason: "prueba", expires: "2999-01-01" }];
  assert.equal(run(withHigh("pkg-a", "GHSA-aaaa-bbbb-cccc"), { exitCode: 1, allowlist }).code, 0);
  assert.equal(run(withHigh("pkg-b", "GHSA-aaaa-bbbb-cccc"), { exitCode: 1, allowlist }).code, 1);
});

test("una excepción sin paquete está mal formada → falla", () => {
  const allowlist = [{ id: "GHSA-aaaa-bbbb-cccc", reason: "prueba", expires: "2999-01-01" }];
  assert.equal(run(clean, { allowlist }).code, 1);
});
