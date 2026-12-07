import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { checkAccepts, probeService, validateDirectory, type Directory, type Service } from "../src/services.js";

const directory = JSON.parse(readFileSync(new URL("../../apps/web/public/services.json", import.meta.url), "utf8")) as Directory;
const http = directory.services.find((s) => s.kind === "http")!;

test("el directorio publicado en el sitio es válido", () => {
  assert.deepEqual(validateDirectory(directory), []);
  assert.ok(directory.services.length >= 2);
});

test("el validador detecta entradas mal formadas", () => {
  const bad = structuredClone(directory);
  bad.services.push({ ...bad.services[0], url: "http://inseguro.example", payTo: "0x123", priceUsdc: "0" });
  const problems = validateDirectory(bad).join(" | ");
  assert.match(problems, /id repetido/);
  assert.match(problems, /url debe ser https/);
  assert.match(problems, /payTo no es una dirección/);
  assert.match(problems, /priceUsdc inválido/);
});

test("paso 69: docs y provider.url deben ser https (un javascript: sería un link ejecutable en el sitio)", () => {
  const bad = structuredClone(directory);
  bad.services[0] = { ...bad.services[0], docs: "javascript:alert(1)", provider: { name: "X", url: "http://x.example" } };
  const problems = validateDirectory(bad).join(" | ");
  assert.match(problems, /docs debe ser https/);
  assert.match(problems, /provider\.url debe ser https/);
});

test("checkAccepts compara precio, red, USDC y payTo con lo prometido", () => {
  const ok = { scheme: "exact", network: http.network, asset: http.asset.toLowerCase(), amount: "10000", payTo: http.payTo };
  assert.deepEqual(checkAccepts(http, [ok]), []);
  assert.match(checkAccepts(http, [{ ...ok, amount: "20000" }]).join(), /precio 20000/);
  assert.match(checkAccepts(http, [{ ...ok, payTo: "0x000000000000000000000000000000000000dEaD" }]).join(), /payTo/);
  assert.match(checkAccepts(http, [{ ...ok, network: "eip155:8453" }]).join(), /no acepta pago en eip155:43114/);
  assert.match(checkAccepts(http, []).join(), /no pidió pago/);
  // Paso 69: una opción señuelo primero (otro token) no tapa la de USDC, que es la que firmaría un cliente
  assert.deepEqual(checkAccepts(http, [{ ...ok, asset: "0x000000000000000000000000000000000000bEEF", amount: "1" }, ok]), []);
});

test("probeService lee el 402 real de un servidor HTTP sin pagar", async () => {
  const accepts = [{ scheme: "exact", network: http.network, asset: http.asset, amount: "10000", payTo: http.payTo }];
  const server = createServer((_req, res) => {
    res.writeHead(402, { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString("base64") });
    res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const local: Service = { ...http, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/x` };
  try {
    assert.deepEqual(await probeService(local), []);
    assert.match((await probeService({ ...local, priceUsdc: "0.02" })).join(), /precio 10000 atómico ≠ 20000/);
  } finally {
    server.close();
  }
});

const storeEntry = directory.services.find((s) => s.kind === "mcp-store")!;

test("la tienda de Kanjō está en el directorio como mcp-store, por pedido y sin payTo fijo", () => {
  assert.equal(storeEntry.id, "kanjo-stores-mcp");
  assert.equal(storeEntry.url, "https://kanjo.zerotwolabs.xyz/mcp");
  assert.equal(storeEntry.network, "eip155:43114");
  assert.equal(storeEntry.pricing, "per-order");
  assert.equal(storeEntry.payTo, undefined);
});

test("el validador de tiendas MCP pide pricing por pedido, sus tools y nada de precio fijo", () => {
  const bad = structuredClone(directory);
  const i = bad.services.findIndex((s) => s.kind === "mcp-store");
  bad.services[i] = { ...bad.services[i], pricing: "per-call", tools: ["stores", "menu"], priceUsdc: "1", minOrderUsdc: "medio" };
  const problems = validateDirectory(bad).join(" | ");
  assert.match(problems, /pricing "per-order"/);
  assert.match(problems, /le faltan tools: place_order, pay_order/);
  assert.match(problems, /no lleva priceUsdc ni payTo/);
  assert.match(problems, /minOrderUsdc inválido/);
});

test("probeStore revisa una tienda MCP real sin crear pedidos ni pagar", async () => {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const { z } = await import("zod");
  let products: unknown[] = [{ id: 1, name: "Café", price_usdc: "1.50" }];
  let stores = [{ id: "cafe", name: "Café" }];
  const called: string[] = [];
  const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }] });
  const build = () => {
    const server = new McpServer({ name: "tienda-falsa", version: "1" });
    server.tool("stores", "", {}, async () => (called.push("stores"), json({ stores })));
    server.tool("menu", "", { store_id: z.string() }, async () => (called.push("menu"), json({ currency: "USDC", products })));
    server.tool("place_order", "", {}, async () => (called.push("place_order"), json({})));
    server.tool("pay_order", "", {}, async () => (called.push("pay_order"), json({})));
    return server;
  };
  const http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await build().connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const local: Service = { ...storeEntry, url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp` };
  try {
    assert.deepEqual(await probeService(local), []);
    assert.ok(!called.includes("place_order") && !called.includes("pay_order"), "nunca crea pedidos ni paga");
    products = [{ id: 1, name: "Café", price_usdc: "gratis" }];
    assert.match((await probeService(local)).join(), /precios inválidos/);
    products = [];
    assert.match((await probeService(local)).join(), /no tiene productos/);
    stores = [];
    assert.match((await probeService(local)).join(), /no hay tiendas publicadas/);
  } finally {
    http.close();
  }
});
