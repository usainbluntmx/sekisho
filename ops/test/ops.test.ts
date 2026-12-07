import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEther, parseUnits, type Address, type Hash } from "viem";
import { evaluate } from "../src/rules.js";
import { withKanjo } from "../src/collect.js";
import { blindedPrefixes, emptyState, loadState, planNotification, saveState } from "../src/state.js";
import { formatNotification, formatReport } from "../src/report.js";
import { chunks, sendTelegram, telegramFromEnv } from "../src/telegram.js";
import type { Facts, KanjoStatusJson, Watch } from "../src/types.js";
import watchJson from "../watch.json" with { type: "json" };

const rules = (watchJson as unknown as Watch).rules;
const NOW = new Date("2026-11-02T14:00:00Z");
const OP = "0xb4841B636051fE20748E6723a5dB9336b5568732" as Address;
const MERCHANT = "0xAdc41EBCd5e6cBaC36B688a1c447262A17c56dae" as Address;
const VAULT = "0xBF15daBBA09b63ee956c06C0234F8992443B8e36" as Address;
const TX = `0x${"ab".repeat(32)}` as Hash;

function healthy(): Facts {
  return {
    at: NOW,
    balances: [{ network: "avalanche", label: "operador sekisho-api", address: OP, wei: parseEther("0.09"), minWei: parseEther("0.05") }],
    vaults: [
      {
        network: "avalanche",
        label: "sekisho-api",
        merchant: MERCHANT,
        vault: VAULT,
        deployed: true,
        pending: parseUnits("0.01", 6),
        splitAt: parseUnits("1", 6),
        lastPaymentAt: new Date("2026-10-28T03:53:19Z"),
      },
    ],
    endpoints: [{ label: "Sekisho API", url: "https://x/health", ok: true, status: 200, ms: 120 }],
    kanjo: [],
    metrics: {
      syncing: false,
      syncedBlock: 1000n,
      chainHead: 1010n,
      totalPayments: 3,
      x402Payments: 2,
      externalPayments: 0,
      last24h: { payments: 0, external: 0, x402: 0, capped: false },
    },
    admin: [],
    adminScannedTo: { avalanche: 1010n },
    services: [{ id: "avalanche-snapshot-http", name: "Avalanche snapshot", problems: [] }],
    ci: { id: 49, status: "completed", conclusion: "success", title: "chore", sha: "4bf541e00", url: "https://ci" },
    errors: [],
  };
}

test("un sistema sano no genera alertas (polvo viejo en el vault no cuenta)", () => {
  assert.deepEqual(evaluate(healthy(), rules), []);
});

test("cada regla genera su alerta con clave estable", () => {
  const f = healthy();
  f.balances[0].wei = parseEther("0.01");
  f.endpoints[0] = { label: "Sekisho API", url: "https://x/health", ok: false, status: 502 };
  f.vaults.push({ ...f.vaults[0], network: "avalancheFuji", label: "Café Kanjō", pending: parseUnits("6", 6), splitAt: parseUnits("5", 6), lastPaymentAt: null });
  f.metrics!.chainHead = 5000n;
  f.admin.push({ network: "avalanche", contract: "safe", event: "ExecutionSuccess", tx: TX, block: 999n });
  f.ci = { ...f.ci!, conclusion: "failure" };
  f.errors.push({ key: "metrics", text: "las métricas: HTTP 500" });
  f.services[0].problems.push("precio 20000 atómico ≠ 10000 (0.01 USDC)");

  const keys = evaluate(f, rules).map((a) => a.key);
  assert.deepEqual(keys, [
    `avax:avalanche:${OP.toLowerCase()}`,
    "down:Sekisho API",
    `split:avalancheFuji:${MERCHANT.toLowerCase()}`,
    "metrics:lag",
    `admin:${TX}:ExecutionSuccess`,
    "service:avalanche-snapshot-http",
    "ci:49",
    "error:metrics",
  ]);
});

test("reparto atrasado por antigüedad: ≥ 0.25 USDC y último pago hace más de 26 h", () => {
  const f = healthy();
  f.vaults[0].pending = parseUnits("0.30", 6);
  assert.equal(evaluate(f, rules)[0]?.key, `stale:avalanche:${MERCHANT.toLowerCase()}`);
  f.vaults[0].lastPaymentAt = new Date(NOW.getTime() - 3_600_000); // hace 1 h: todavía no toca
  assert.deepEqual(evaluate(f, rules), []);
});

test("el CI en curso no alerta; el indexador en lectura inicial tampoco", () => {
  const f = healthy();
  f.ci = { ...f.ci!, status: "in_progress", conclusion: null };
  f.metrics = { ...f.metrics!, syncing: true, chainHead: 999_999n };
  assert.deepEqual(evaluate(f, rules), []);
});

test("avisos: nueva → se envía; sigue igual → silencio; tras 6 h → recordatorio; se arregla → resuelta", () => {
  const alert = { key: "down:Kanjō", text: "Kanjō no responde" };
  const t0 = NOW;
  const p1 = planNotification(emptyState(), [alert], t0, 6);
  assert.deepEqual([p1.opened.length, p1.shouldSend], [1, true]);

  const p2 = planNotification(p1.next, [alert], new Date(t0.getTime() + 30 * 60_000), 6);
  assert.equal(p2.shouldSend, false);

  const p3 = planNotification(p2.next, [alert], new Date(t0.getTime() + 6 * 3_600_000), 6);
  assert.deepEqual([p3.ongoing.length, p3.shouldSend], [1, true]);
  assert.equal(p3.next.alerts[alert.key].since, t0.toISOString(), "conserva desde cuándo está abierta");

  const p4 = planNotification(p3.next, [], new Date(t0.getTime() + 7 * 3_600_000), 6);
  assert.deepEqual(p4.resolved, ["Kanjō no responde"]);
  assert.deepEqual(p4.next.alerts, {});
});

test("los eventos de administración se avisan una vez y no aparecen como 'resueltos'", () => {
  const admin = { key: `admin:${TX}:FeeUpdated`, text: "FeeUpdated" };
  const p1 = planNotification(emptyState(), [admin], NOW, 6);
  const p2 = planNotification(p1.next, [], new Date(NOW.getTime() + 60_000), 6);
  assert.deepEqual([p2.resolved, p2.shouldSend], [[], false]);
});

test("el estado se guarda y se recupera; uno dañado no rompe el monitor", () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-"));
  const path = join(dir, "nested", "state.json");
  const state = planNotification(emptyState(), [{ key: "k", text: "t" }], NOW, 6).next;
  state.adminScannedTo.avalanche = "123";
  saveState(path, state);
  assert.deepEqual(loadState(path), state);
  writeFileSync(path, "{no es json");
  assert.deepEqual(loadState(path), emptyState());
});

test("el reporte y el aviso salen en texto plano con lo esencial", () => {
  const f = healthy();
  const report = formatReport(f, []);
  assert.match(report, /Estado: OK, sin alertas/);
  assert.match(report, /0\.0900 AVAX \(mín 0\.0500\)/);
  assert.match(report, /0\.01 USDC \(reparte desde 1\)/);
  assert.match(report, /Histórico: 3 pagos \(2 x402, 0 externos\)/);
  const msg = formatNotification(
    { opened: [{ key: "a", text: "nueva" }], ongoing: [], resolved: ["vieja"], shouldSend: true, next: emptyState() },
    NOW
  );
  assert.match(msg, /🔴 Nuevas\n• nueva/);
  assert.match(msg, /🟢 Resueltas\n• vieja/);
});

test("Telegram: valida el token, parte mensajes largos y nunca expone el token en errores", async () => {
  assert.equal(telegramFromEnv({}), undefined);
  assert.throws(() => telegramFromEnv({ TELEGRAM_BOT_TOKEN: "malo", TELEGRAM_CHAT_ID: "1" }));
  const token = `123456:${"A".repeat(35)}`;
  const config = telegramFromEnv({ TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: "42" })!;

  const parts = chunks(Array.from({ length: 300 }, (_, i) => `línea ${i} ${"x".repeat(20)}`).join("\n"), 1000);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 1000));

  const sent: any[] = [];
  const ok = (async (url: string, init: any) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  await sendTelegram(config, "hola", ok);
  assert.deepEqual(sent[0].body, { chat_id: "42", text: "hola", disable_web_page_preview: true });

  const denied = (async () => new Response(JSON.stringify({ description: "Unauthorized" }), { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(sendTelegram(config, "hola", denied), (error: Error) => {
    assert.match(error.message, /401: Unauthorized/);
    assert.ok(!error.message.includes(token), "el error no debe incluir el token");
    return true;
  });
});

test("endpoint con respuesta esperada: la página de pago de Kanjō", async () => {
  const { endpointProblem } = await import("../src/collect.js");
  const expect = { status: 404, contentType: "text/html" };
  assert.equal(endpointProblem(expect, 404, "text/html; charset=UTF-8"), null);
  // El 404 genérico de Hono (texto plano) significa que la ruta desapareció
  assert.equal(endpointProblem(expect, 404, "text/plain; charset=UTF-8"), "esperaba HTTP 404 text/html, llegó HTTP 404 text/plain");
  assert.match(endpointProblem(expect, 502, null)!, /llegó HTTP 502 sin content-type/);
  // Sin expect: cualquier 2xx está bien
  assert.equal(endpointProblem(undefined, 200, "text/html"), null);
  assert.equal(endpointProblem(undefined, 503, "text/html"), "HTTP 503");
  const page = (watchJson as Watch).endpoints.find((e) => e.url.includes("/pay/"));
  assert.deepEqual(page?.expect, expect);
});

test("una alerta abierta no se da por resuelta si su fuente falló (SEKISHO-BUG-013)", () => {
  const t0 = new Date("2026-11-13T10:00:00Z");
  const OPX = "0xB4841B636051fE20748E6723a5dB9336b5568732";
  const low = { key: `avax:avalanche:${OPX.toLowerCase()}`, text: "operador sin gas" };
  const opened = planNotification(emptyState(), [low], t0, 6);

  // Corrida siguiente: la RPC de mainnet no responde → no hay alerta de saldo, pero tampoco se sabe si se arregló
  const errors = [{ key: "rpc:avalanche" }];
  const blind = blindedPrefixes(errors);
  const rpcDown = { key: "error:rpc:avalanche", text: "No se pudo leer la RPC de avalanche" };
  const p = planNotification(opened.next, [rpcDown], new Date(t0.getTime() + 30 * 60_000), 6, blind);
  assert.deepEqual(p.resolved, [], "no se avisa como resuelta");
  assert.ok(p.next.alerts[low.key], "sigue abierta en el estado");
  assert.equal(p.next.alerts[low.key].since, opened.next.alerts[low.key].since);
  assert.deepEqual(p.opened.map((a) => a.key), ["error:rpc:avalanche"], "lo que sí se avisa es que la fuente cayó");

  // La RPC vuelve y el saldo ya está bien → ahora sí se resuelve
  const back = planNotification(p.next, [], new Date(t0.getTime() + 60 * 60_000), 6, []);
  assert.deepEqual(back.resolved.sort(), ["No se pudo leer la RPC de avalanche", "operador sin gas"]);

  // Cada fuente cubre solo lo suyo
  assert.deepEqual(blindedPrefixes([{ key: `balance:avalanche:${OPX}` }]), [`avax:avalanche:${OPX.toLowerCase()}`]);
  assert.deepEqual(blindedPrefixes([{ key: "metrics" }, { key: "ci" }, { key: "services" }]), ["metrics:", "stale:", "ci:", "service:"]);
  assert.deepEqual(blindedPrefixes([{ key: "services:file" }]), ["service:"]);
});

const KANJO_OP = "0x9953e42a0bB322756017EE66AdfefA7315Da9a4a" as Address;
const STORE_WALLET = "0x9dabBF114698bd9bFBF6222b9FD6Cd967ECD3850" as Address;
function kanjoStatus(over: Partial<KanjoStatusJson> = {}): KanjoStatusJson {
  return {
    service: "Kanjō",
    network: "avalanche",
    chainId: 43114,
    operator: KANJO_OP,
    stores: [{ id: "tornillo", merchant: STORE_WALLET, lastPaidAt: "2026-11-02T10:00:00Z" }],
    outbox: { pending: 0, oldestPendingMinutes: null, failed24h: 0 },
    distributor: { lastRunAt: "2026-11-02T13:50:00Z", lastError: null },
    paidOrders24h: 1,
    ...over,
  };
}
const kanjoEntry = (status?: KanjoStatusJson, active = true) => ({ label: "Kanjō", url: "https://kanjo.x", network: "avalanche" as const, active, status });

test("Kanjō sano no alerta y aparece en el reporte con sus tiendas", () => {
  const f = healthy();
  f.kanjo = [kanjoEntry(kanjoStatus()), { ...kanjoEntry(undefined, false), label: "Kanjō demo", network: "avalancheFuji" }];
  assert.deepEqual(evaluate(f, rules), []);
  const report = formatReport(f, []);
  assert.match(report, /mainnet · Kanjō: 1 tienda\(s\) publicada\(s\) · 1 pedido\(s\) pagado\(s\) en 24 h/);
  assert.match(report, /Fuji · Kanjō demo: inactiva/);
});

test("Kanjō: red cruzada, avisos fallidos o atascados y repartidor detenido alertan", () => {
  const f = healthy();
  f.kanjo = [kanjoEntry(kanjoStatus({ network: "avalancheFuji", chainId: 43113 }))];
  assert.deepEqual(evaluate(f, rules).map((a) => a.key), ["kanjo:avalanche:network"]);

  f.kanjo = [
    kanjoEntry(
      kanjoStatus({
        outbox: { pending: 3, oldestPendingMinutes: 45, failed24h: 2 },
        distributor: { lastRunAt: "2026-11-02T12:30:00Z", lastError: { at: "2026-11-02T12:30:00Z", message: "timeout" } },
      })
    ),
  ];
  assert.deepEqual(evaluate(f, rules).map((a) => a.key), ["kanjo:avalanche:outbox-failed", "kanjo:avalanche:outbox-stuck", "kanjo:avalanche:distributor"]);
  assert.match(formatReport(f, []), /Último error del repartidor .*: timeout/);
});

test("Kanjō: tipos de cambio viejos o faltantes alertan; sin el campo fx (instancia vieja) no", () => {
  const f = healthy();
  f.kanjo = [kanjoEntry(kanjoStatus({ fx: { date: "2026-11-01", inUse: ["ARS", "MXN"], stale: ["ARS", "MXN"], missing: [] } }))];
  const [alert] = evaluate(f, rules);
  assert.equal(alert?.key, "kanjo:avalanche:fx");
  assert.match(alert!.text, /viejos: ARS, MXN \(revisados 2026-11-01\)/);
  assert.match(formatReport(f, []), /Tipos de cambio: ARS, MXN · revisados 2026-11-01/);
  f.kanjo = [kanjoEntry(kanjoStatus({ fx: { date: "2026-11-02", inUse: ["COP"], stale: [], missing: ["COP"] } }))];
  assert.match(evaluate(f, rules)[0]!.text, /sin tipo de cambio: COP/);
  f.kanjo = [kanjoEntry(kanjoStatus({ fx: { date: "2026-11-02", inUse: ["MXN"], stale: [], missing: [] } }))];
  assert.deepEqual(evaluate(f, rules), []);
  f.kanjo = [kanjoEntry(kanjoStatus())];
  assert.deepEqual(evaluate(f, rules), []);
});

test("Kanjō: la RPC propia caída más de 15 min alerta; una falla reciente o sin RPC propia no", () => {
  const f = healthy();
  const rpc = (failingMinutes: number | null, custom = true) => ({
    custom,
    ok: failingMinutes === null ? true : false,
    checkedAt: f.at.toISOString(),
    failingSince: failingMinutes === null ? null : new Date(f.at.getTime() - failingMinutes * 60_000).toISOString(),
    lastError: failingMinutes === null ? null : "HTTP 429",
  });
  f.kanjo = [kanjoEntry(kanjoStatus({ rpc: rpc(20) }))];
  const [alert] = evaluate(f, rules);
  assert.equal(alert?.key, "kanjo:avalanche:rpc");
  assert.match(alert!.text, /no responde desde .* \(HTTP 429\)/);
  assert.match(formatReport(f, []), /RPC propia: ❌ falla desde/);
  f.kanjo = [kanjoEntry(kanjoStatus({ rpc: rpc(5) }))];
  assert.deepEqual(evaluate(f, rules), []);
  f.kanjo = [kanjoEntry(kanjoStatus({ rpc: rpc(null) }))];
  assert.deepEqual(evaluate(f, rules), []);
  assert.match(formatReport(f, []), /RPC propia: ✅ responde/);
  f.kanjo = [kanjoEntry(kanjoStatus({ rpc: { ...rpc(60), custom: false } }))];
  assert.deepEqual(evaluate(f, rules), []);
});

test("Kanjō (paso 67): respaldo viejo, fallido o ausente alerta; apagado o instancia vieja no; cobros sin conciliar alertan", () => {
  const f = healthy();
  const hoursAgo = (h: number) => new Date(f.at.getTime() - h * 3_600_000).toISOString();
  f.kanjo = [kanjoEntry(kanjoStatus({ backup: { enabled: true, lastAt: hoursAgo(3), lastError: null }, payments: { unreconciled: 0 } }))];
  assert.deepEqual(evaluate(f, rules), []);
  assert.match(formatReport(f, []), /Respaldo de la base: ✅ última copia/);
  f.kanjo = [kanjoEntry(kanjoStatus({ backup: { enabled: true, lastAt: hoursAgo(30), lastError: null } }))];
  assert.equal(evaluate(f, rules)[0]?.key, "kanjo:avalanche:backup");
  assert.match(evaluate(f, rules)[0]!.text, /no hay copia de la base desde/);
  f.kanjo = [kanjoEntry(kanjoStatus({ backup: { enabled: true, lastAt: null, lastError: null } }))];
  assert.match(evaluate(f, rules)[0]!.text, /desde nunca/);
  f.kanjo = [kanjoEntry(kanjoStatus({ backup: { enabled: true, lastAt: hoursAgo(3), lastError: { at: hoursAgo(1), message: "disk full" } } }))];
  assert.match(evaluate(f, rules)[0]!.text, /falló \(disk full\)/);
  f.kanjo = [kanjoEntry(kanjoStatus({ backup: { enabled: false, lastAt: null, lastError: null } }))];
  assert.deepEqual(evaluate(f, rules), []);
  assert.match(formatReport(f, []), /apagado \(BACKUP=off\)/);
  f.kanjo = [kanjoEntry(kanjoStatus())];
  assert.deepEqual(evaluate(f, rules), [], "una instancia sin los campos nuevos no alerta");
  f.kanjo = [kanjoEntry(kanjoStatus({ payments: { unreconciled: 2 } }))];
  assert.equal(evaluate(f, rules)[0]?.key, "kanjo:avalanche:unreconciled");
  assert.match(formatReport(f, []), /Cobros sin aplicar a su pedido: 2/);
});

test("withKanjo suma el operador y las tiendas de Kanjō sin duplicar direcciones", () => {
  const watch = structuredClone(watchJson) as unknown as Watch;
  const status = kanjoStatus({ stores: [{ id: "tornillo", merchant: STORE_WALLET, lastPaidAt: null }, { id: "dup", merchant: MERCHANT, lastPaidAt: null }] });
  const targets = withKanjo(watch, [kanjoEntry(status)]);
  const main = targets.avalanche!;
  assert.ok(main.operators.some((o) => o.address === KANJO_OP && o.minAvax === "0.2"));
  assert.ok(main.merchants.some((m) => m.address === STORE_WALLET && m.label === "Kanjō · tornillo" && m.splitAtUsdc === "5"));
  assert.equal(main.merchants.filter((m) => m.address.toLowerCase() === MERCHANT.toLowerCase()).length, 1, "la wallet de sekisho-api no se duplica");
  assert.equal(watch.networks.avalanche!.merchants.length, 1, "no modifica watch.json en memoria");

  const fuji = withKanjo(watch, [{ ...kanjoEntry(kanjoStatus({ network: "avalancheFuji", chainId: 43113 })), label: "Kanjō demo", network: "avalancheFuji" as const }]);
  assert.ok(fuji.avalancheFuji!.operators.length === 1, "crea la red de la demo aunque watch.json no la tenga");
  const crossed = withKanjo(watch, [kanjoEntry(kanjoStatus({ network: "avalancheFuji" }))]);
  assert.equal(crossed.avalanche!.operators.length, 1, "un Kanjō de otra red no aporta direcciones");
  assert.deepEqual(withKanjo(watch, [kanjoEntry(undefined, false)]).avalanche!.operators.length, 1, "inactivo: no aporta nada");
});

test("si el /status de Kanjō no responde, sus alertas siguen abiertas en vez de 'resolverse'", () => {
  const blind = blindedPrefixes([{ key: "kanjo:avalanche" }]);
  const open = { key: `split:avalanche:${STORE_WALLET.toLowerCase()}`, text: "Reparto atrasado" };
  const p1 = planNotification(emptyState(), [open, { key: "kanjo:avalanche:outbox-failed", text: "fallidos" }], NOW, 6);
  const p2 = planNotification(p1.next, [], new Date(NOW.getTime() + 60_000), 6, blind);
  assert.deepEqual(p2.resolved, []);
  assert.ok(p2.next.alerts[open.key] && p2.next.alerts["kanjo:avalanche:outbox-failed"]);
});

test("watch.json: la demo y mainnet de Kanjō están activas, cada una en su dominio", () => {
  const kanjo = (watchJson as unknown as Watch).kanjo!;
  assert.deepEqual(kanjo.map((k) => [k.network, k.url, k.active]), [
    ["avalancheFuji", "https://kanjo-demo.zerotwolabs.xyz", true],
    ["avalanche", "https://kanjo.zerotwolabs.xyz", true],
  ]);
});
