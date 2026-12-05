import { rmSync } from "node:fs";
import { generatePrivateKey } from "viem/accounts";
import type { Address, Hex } from "viem";

// Paso 63: cobros que sí entraron aunque la RPC respondió mal, llaves fuera de los logs y salud de la RPC propia.
// Base temporal y llave de operador desechable: nada toca la cadena.
const TEST_DB = "data/test-rpc-resilience.db";
const cleanup = () => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(TEST_DB + suffix, { force: true });
};
cleanup();
process.env.DB_PATH = TEST_DB;
process.env.OPERATOR_PRIVATE_KEY ??= generatePrivateKey();

const { db } = await import("../db.js");
const store = await import("../store.js");
const recovery = await import("../settle-recovery.js");
const { rescueFailedSettlement } = await import("../order-payment.js");
const { redact } = await import("../log-redact.js");
const health = await import("../rpc-health.js");

let failures = 0;
function check(label: string, condition: boolean): void {
  console.log(`${condition ? "✔" : "✘"} ${label}`);
  if (!condition) failures++;
}

const FROM = "0x1111111111111111111111111111111111111111" as Address;
const NONCE = `0x${"11".repeat(32)}` as Hex;
const TX = `0x${"ee".repeat(32)}` as Hex;
const payload = { payload: { authorization: { from: FROM, nonce: NONCE, to: "0x2222222222222222222222222222222222222222", value: "1500000" } } };

console.log("─── Autorización del pago ───");
check("Lee from y nonce del pago x402", JSON.stringify(recovery.authorizationOf(payload)) === JSON.stringify({ from: FROM, nonce: NONCE }));
check("Un pago sin autorización o con datos raros → null", recovery.authorizationOf({}) === null && recovery.authorizationOf({ payload: { authorization: { from: "x", nonce: NONCE } } }) === null);

console.log("─── ¿Entró o no entró? ───");
{
  let calls = 0;
  const later = { isUsed: async () => ++calls >= 3, findTx: async () => TX };
  const r = await recovery.recoverSettlement(later, { from: FROM, nonce: NONCE }, { attempts: 5, delayMs: 1 });
  check("La transacción tarda en minarse: a la tercera revisión ya está usada → settled con su hash", r.status === "settled" && r.tx === TX && calls === 3);

  let flaky = 0;
  const rpcDown = { isUsed: async () => { if (++flaky < 3) throw new Error("timeout"); return true; }, findTx: async () => TX };
  check("Si la RPC falla al revisar, se reintenta (nunca lanza)", (await recovery.recoverSettlement(rpcDown, { from: FROM, nonce: NONCE }, { attempts: 4, delayMs: 1 })).status === "settled");

  const never = { isUsed: async () => false, findTx: async () => null };
  check("Nunca se usó → not-settled", (await recovery.recoverSettlement(never, { from: FROM, nonce: NONCE }, { attempts: 3, delayMs: 1 })).status === "not-settled");

  const noLog = { isUsed: async () => true, findTx: async () => null };
  check("Usada pero sin evento encontrado → used-no-tx (para avisar al admin)", (await recovery.recoverSettlement(noLog, { from: FROM, nonce: NONCE }, { attempts: 2, delayMs: 1 })).status === "used-no-tx");
}

console.log("─── Rescate de un pedido ───");
db.prepare("INSERT INTO stores (id, name, merchant_address) VALUES ('t', 'Tienda', '0x0000000000000000000000000000000000000001')").run();
const productId = Number(db.prepare("INSERT INTO products (store_id, name, price_atomic, stock) VALUES ('t', 'Café', 1500000, 10)").run().lastInsertRowid);
store.upsertCustomer("tg-1", "Cliente");
{
  const order = store.createOrder("t", "tg-1", [{ productId, quantity: 1 }]).order;
  const after: string[] = [];
  const reader = { isUsed: async () => true, findTx: async () => TX };
  const tx = await rescueFailedSettlement(order.id, payload, 1_500_000, { reader, attempts: 1, delayMs: 1, lateChecksMs: [], after: async (id) => void after.push(id) });
  const row = store.getOrder(order.id)!.order;
  check("Se registra el pedido como pagado con la transacción encontrada", tx === TX && row.status === "paid" && row.payment_tx === TX && after.includes(order.id));
}
{
  // La transacción se quedó en el mempool: entra después de que el cliente ya vio el error
  const order = store.createOrder("t", "tg-1", [{ productId, quantity: 1 }]).order;
  let mined = false;
  const reader = { isUsed: async () => mined, findTx: async () => (mined ? (`0x${"ff".repeat(32)}` as Hex) : null) };
  const tx = await rescueFailedSettlement(order.id, payload, 1_500_000, { reader, attempts: 1, delayMs: 1, lateChecksMs: [30], after: async () => {} });
  check("No entró a tiempo → devuelve null y el pedido sigue sin pagar", tx === null && store.getOrder(order.id)!.order.status === "pending_payment");
  mined = true;
  await new Promise((r) => setTimeout(r, 80));
  check("…la revisión tardía lo encuentra y lo marca pagado", store.getOrder(order.id)!.order.status === "paid");
}
{
  const order = store.createOrder("t", "tg-1", [{ productId, quantity: 1 }]).order;
  const tx = await rescueFailedSettlement(order.id, { payload: {} }, 1_500_000, { reader: { isUsed: async () => true, findTx: async () => TX }, lateChecksMs: [] });
  check("Un pago sin autorización legible no se toca", tx === null && store.getOrder(order.id)!.order.status === "pending_payment");
}

console.log("─── Llaves fuera de los logs ───");
{
  const env = { AVALANCHE_RPC_URL: "https://lb.drpc.org/ogrpc?network=avalanche&dkey=SECRETO123", AVALANCHE_FUJI_RPC_URL: "https://avax-fuji.g.alchemy.com/v2/LLAVEFUJI" } as NodeJS.ProcessEnv;
  const viemLike = `HTTP request failed.\n\nURL: ${env.AVALANCHE_RPC_URL}\nRequest body: {"method":"eth_sendRawTransaction"}`;
  const out = redact(viemLike, env);
  check("La URL de dRPC queda como su origen, sin la llave", out.includes("URL: https://lb.drpc.org/…") && !out.includes("SECRETO123"));
  check("La de Alchemy (llave en la ruta) también", redact(`URL: ${env.AVALANCHE_FUJI_RPC_URL}`, env) === "URL: https://avax-fuji.g.alchemy.com/…");
  check("Cualquier ?apikey=… o &key=… se tapa aunque no sea la RPC configurada", redact("https://x.io/rpc?apikey=abc&key=def&chain=1", {}) === "https://x.io/rpc?apikey=***&key=***&chain=1");
  check("Las RPC públicas sin llave quedan iguales", redact("URL: https://api.avax.network/ext/bc/C/rpc", {}) === "URL: https://api.avax.network/ext/bc/C/rpc");
}

console.log("─── Salud de la RPC propia ───");
{
  const ok = (async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x4b7" }))) as unknown as typeof fetch;
  const limited = (async () => new Response("rate limited", { status: 429 })) as unknown as typeof fetch;
  const slow = (async () => { const e = new Error("t"); e.name = "TimeoutError"; throw e; }) as unknown as typeof fetch;
  const rpcErr = (async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "key https://lb.drpc.org/?dkey=X" } }))) as unknown as typeof fetch;
  check("Responde con un bloque → ok", (await health.pingRpc("https://rpc.example/key", ok)).ok);
  check("429 → 'HTTP 429'", JSON.stringify(await health.pingRpc("https://rpc.example/key", limited)) === JSON.stringify({ ok: false, error: "HTTP 429" }));
  check("Timeout → 'timeout'", JSON.stringify(await health.pingRpc("https://rpc.example/key", slow)) === JSON.stringify({ ok: false, error: "timeout" }));
  check("Error JSON-RPC → solo el código, nunca el mensaje del proveedor", JSON.stringify(await health.pingRpc("https://rpc.example/key", rpcErr)) === JSON.stringify({ ok: false, error: "error RPC -32001" }));

  health.resetRpcHealth();
  const t0 = new Date("2026-12-05T10:00:00Z");
  health.noteRpcResult({ ok: false, error: "timeout" }, t0);
  health.noteRpcResult({ ok: false, error: "HTTP 429" }, new Date("2026-12-05T10:05:00Z"));
  const failing = health.rpcHealth();
  check("Falla seguida: failingSince es la primera falla y lastError la última", failing.ok === false && failing.failingSince === t0.toISOString() && failing.lastError === "HTTP 429");
  health.noteRpcResult({ ok: true }, new Date("2026-12-05T10:10:00Z"));
  const back = health.rpcHealth();
  check("Vuelve a responder → se limpia", back.ok === true && back.failingSince === null && back.lastError === null);

  const status = await import("../status.js");
  const s = status.kanjoStatus({ network: "avalanche", chainId: 43114, operator: "0x9953e42a0bB322756017EE66AdfefA7315Da9a4a" });
  check("/status trae rpc { custom, ok, failingSince } y nunca la URL", s.rpc.custom === true && s.rpc.ok === true && !JSON.stringify(s).includes("http"));
}

db.close();
cleanup();
console.log(failures === 0 ? "\n✅ Todas las pruebas pasaron" : `\n❌ ${failures} prueba(s) fallaron`);
process.exit(failures === 0 ? 0 : 1);
