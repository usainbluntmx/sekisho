import { rmSync } from "node:fs";
import { generatePrivateKey } from "viem/accounts";

// Base temporal y un token de bot falso: ninguna llamada sale a Telegram (fetch simulado)
const TEST_DB = "data/test-telegram.db";
const cleanup = () => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(TEST_DB + suffix, { force: true });
};
cleanup();
process.env.DB_PATH = TEST_DB;
process.env.OPERATOR_PRIVATE_KEY ??= generatePrivateKey();
const FAKE_TOKEN = "123456789:AAFakeTokenForTestsOnly_abcdefghijklmn";
process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;

const { db } = await import("../db.js");
const store = await import("../store.js");
const tg = await import("../telegram.js");
const { saveIncoming, markDone, recoverPendingMessages } = await import("../inbox.js");
const { defaultDeliver } = await import("../outbox.js");
const { enqueueOrderPaid } = await import("../notify.js");
const { handleMessage } = await import("../bot.js");
const { Hono } = await import("hono");

let failures = 0;
function check(label: string, condition: boolean): void {
  console.log(`${condition ? "✔" : "✘"} ${label}`);
  if (!condition) failures++;
}

// fetch simulado: registra cada llamada a la API de Telegram y responde ok (o el error que se le pida)
const calls: { method: string; body: any }[] = [];
let failNext: string | null = null;
let failChat: number | null = null; // falla solo las llamadas para ese chat
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const method = String(url).split("/").pop()!;
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  calls.push({ method, body });
  if (failChat !== null && body.scope?.chat_id === failChat) {
    return new Response(JSON.stringify({ ok: false, description: "Bad Request: chat not found" }), { status: 400 });
  }
  if (failNext) {
    const description = failNext;
    failNext = null;
    return new Response(JSON.stringify({ ok: false, description }), { status: 400 });
  }
  return new Response(JSON.stringify({ ok: true, result: { username: "kanjo_test_bot", message_id: 1 } }), { status: 200 });
}) as typeof fetch;

const update = (id: number, message: Record<string, unknown>) => ({
  update_id: id,
  message: { message_id: id, chat: { id: 555, type: "private" }, from: { id: 555, first_name: "Ana", last_name: "López", is_bot: false }, ...message },
});

console.log("─── Mensajes entrantes ───");
const text = tg.parseTelegramUpdate(update(1, { text: "hola" }));
check("Texto en chat privado → cliente tg-555 con nombre", text?.from === "tg-555" && text.name === "Ana López" && text.text === "hola" && text.id === "tg-u1");
const voice = tg.parseTelegramUpdate(update(2, { voice: { file_id: "F1", mime_type: "audio/ogg" } }));
check("Nota de voz → audio con su file_id", voice?.type === "audio" && voice.audioId === "F1" && voice.text === undefined);
check("Grupos → se ignoran", tg.parseTelegramUpdate({ update_id: 3, message: { chat: { id: -1, type: "group" }, from: { is_bot: false }, text: "x" } }) === null);
check("Mensajes de bots → se ignoran", tg.parseTelegramUpdate(update(4, { from: { id: 9, is_bot: true }, text: "x" })) === null);
check("Mensajes editados → se ignoran", tg.parseTelegramUpdate({ update_id: 5, edited_message: { chat: { type: "private" } } }) === null);
check("Texto más largo que Telegram → se corta a 4096", tg.parseTelegramUpdate(update(6, { text: "a".repeat(5000) }))?.text?.length === 4096);
{
  // SEKISHO-BUG-015: un catálogo de 50 productos (≈1,500 caracteres) llega completo al alta
  const { parseCatalogLines } = await import("../catalog-lines.js");
  const list = Array.from({ length: 50 }, (_, i) => `Clavo para madera de ${i + 1} pulgadas, ${10 + i}`).join("\n");
  const received = tg.parseTelegramUpdate(update(60, { text: list }))?.text ?? "";
  const parsed = parseCatalogLines(received, 18.5);
  check(`Catálogo de 50 productos (${list.length} caracteres) → llegan los 50`, received === list && parsed.ok && parsed.items.length === 50);
}
console.log("─── Mensajes largos de salida ───");
{
  const long = Array.from({ length: 120 }, (_, i) => `• Producto número ${i + 1} — 12.34 USDC / kg (≈230 MXN) · hay 10 kg`).join("\n");
  const parts = tg.splitForTelegram(long);
  check(`Una vista previa de ${long.length} caracteres se parte en ${parts.length} mensajes de ≤ 3500`, parts.length > 1 && parts.every((p) => p.length <= 3500));
  check("…sin perder ni cortar renglones", parts.join("\n") === long);
  check("Un texto corto va en un solo mensaje", tg.splitForTelegram("hola").length === 1);
  const oneHugeLine = "x".repeat(8000);
  check("Un renglón larguísimo se corta a la fuerza", tg.splitForTelegram(oneHugeLine).every((p) => p.length <= 3500) && tg.splitForTelegram(oneHugeLine).join("") === oneHugeLine);
}

console.log("─── Menú de comandos ───");
{
  calls.length = 0;
  const r = await tg.setupTelegramCommands("tg-1221618666");
  const general = calls.find((c) => c.method === "setMyCommands" && c.body.scope?.type === "default");
  const admin = calls.find((c) => c.method === "setMyCommands" && c.body.scope?.type === "chat");
  check("Registra el menú general para todos", Boolean(general) && general!.body.commands.some((c: any) => c.command === "vender"));
  check("…y el del admin solo en su chat (con /baja y /pendientes)", r.admin && admin?.body.scope.chat_id === 1221618666 && admin.body.commands.some((c: any) => c.command === "baja"));
  const valid = (list: { command: string; description: string }[]) => list.every((c) => /^[a-z0-9_]{1,32}$/.test(c.command) && c.description.length >= 3 && c.description.length <= 256);
  check("Los comandos cumplen el formato de Telegram (a-z, 0-9, _ y descripción de 3 a 256)", valid(tg.CUSTOMER_COMMANDS) && valid(tg.ADMIN_COMMANDS));
  check("El menú general no muestra los comandos del admin", !tg.CUSTOMER_COMMANDS.some((c) => ["aprobar", "baja", "pendientes"].includes(c.command)));
  calls.length = 0;
  const noAdmin = await tg.setupTelegramCommands("5215550000");
  check("Si el admin no es de Telegram, solo registra el general", !noAdmin.admin && calls.length === 1);
}

console.log("─── Menú de cada dueño (paso 62) ───");
{
  const names = (list: { command: string }[]) => list.map((c) => c.command);
  const valid = (list: { command: string; description: string }[]) => list.every((c) => /^[a-z0-9_]{1,32}$/.test(c.command) && c.description.length >= 3 && c.description.length <= 256);
  const owner = tg.commandsFor({ admin: false, owner: true });
  check("El dueño ve primero los comandos de su tienda (/vender, /probar, /agregar…)", names(owner).slice(0, 3).join() === "vender,probar,agregar" && names(owner).includes("ventas") && names(owner).includes("mensaje"));
  check("…y también los generales (/feedback, /responder), sin repetir ninguno", names(owner).includes("feedback") && names(owner).includes("responder") && new Set(names(owner)).size === owner.length);
  check("…pero no los del admin", !names(owner).some((c) => ["aprobar", "baja"].includes(c)));
  const both = tg.commandsFor({ admin: true, owner: true });
  check("Admin que también es dueño: los dos menús juntos, sin repetir", names(both).includes("probar") && names(both).includes("baja") && new Set(names(both)).size === both.length);
  check("Sin tienda ni admin → el general", tg.commandsFor({ admin: false, owner: false }) === tg.CUSTOMER_COMMANDS);
  check("Todos los menús cumplen el formato de Telegram y caben (≤ 100)", valid(owner) && valid(both) && both.length <= 100);

  calls.length = 0;
  const r = await tg.setupTelegramCommands("tg-1221618666", ["tg-1221618666", "tg-777", "tg-777", "5215551111"]);
  const forChat = (id: number) => calls.find((c) => c.body.scope?.chat_id === id);
  check("Al arrancar: general + admin (que también es dueño) + cada dueño de Telegram una vez", r.admin && r.owners === 2 && calls.length === 3);
  check("…el admin-dueño recibe el menú combinado", names(forChat(1221618666)!.body.commands).includes("probar") && names(forChat(1221618666)!.body.commands).includes("baja"));
  check("…el dueño recibe el suyo; un dueño de WhatsApp no se toca", names(forChat(777)!.body.commands).includes("agregar") && !calls.some((c) => JSON.stringify(c.body).includes("5215551111")));

  calls.length = 0;
  failChat = 1;
  const partial = await tg.setupTelegramCommands(undefined, ["tg-1", "tg-2"]);
  failChat = null;
  check("Un dueño que falla (bloqueó al bot) no detiene a los demás", partial.failed === 1 && Boolean(calls.find((c) => c.body.scope?.chat_id === 2)));

  calls.length = 0;
  check("Tienda nueva → su menú de dueño al momento", (await tg.refreshOwnerMenu("tg-888", true, "tg-1221618666")) && calls[0]?.method === "setMyCommands" && names(calls[0].body.commands).includes("probar"));
  calls.length = 0;
  check("Tienda borrada → se quita su menú propio (vuelve al general)", (await tg.refreshOwnerMenu("tg-888", false, "tg-1221618666")) && calls[0]?.method === "deleteMyCommands" && calls[0].body.scope.chat_id === 888);
  calls.length = 0;
  check("El admin sin tienda conserva el menú del admin", (await tg.refreshOwnerMenu("tg-1221618666", false, "tg-1221618666")) && names(calls[0].body.commands).includes("baja") && !names(calls[0].body.commands).includes("probar"));
  calls.length = 0;
  check("Un dueño de WhatsApp no llama a Telegram", !(await tg.refreshOwnerMenu("5215550000", true)) && calls.length === 0);
  failNext = "Too Many Requests";
  check("Si Telegram falla, no lanza (el alta sigue)", (await tg.refreshOwnerMenu("tg-999", true)) === false);
}

console.log("─── Formato ───");
check("*Negritas* de WhatsApp → <b> de Telegram", tg.toTelegramHtml("*Total:* 5.21 USDC") === "<b>Total:</b> 5.21 USDC");
check("HTML del texto se escapa (no se puede inyectar)", tg.toTelegramHtml("<b>hola</b> & más") === "&lt;b&gt;hola&lt;/b&gt; &amp; más");
const link = "https://kanjo.zerotwolabs.xyz/pay/AB12?t=a_b*c-d*e";
check("Un link con _ y * queda intacto", tg.toTelegramHtml(`Paga aquí: ${link}`) === `Paga aquí: ${link}`);

console.log("─── Envío ───");
calls.length = 0;
await tg.sendTelegramText("tg-555", "*Hola*");
check("Envía al chat_id correcto, en HTML y sin vista previa", calls[0]?.method === "sendMessage" && calls[0].body.chat_id === "555" && calls[0].body.parse_mode === "HTML" && calls[0].body.text === "<b>Hola</b>");
calls.length = 0;
failNext = "Bad Request: can't parse entities";
await tg.sendTelegramText("tg-555", "*raro");
check("Si el HTML falla, reintenta como texto plano", calls.length === 2 && calls[1].body.parse_mode === undefined && calls[1].body.text === "*raro");
failNext = "Forbidden: bot was blocked by the user";
const blocked = await tg.sendTelegramText("tg-555", "hola").then(() => "", (e: Error) => e.message);
check("Otro error → lanza (la bandeja reintenta) y nunca incluye el token", /blocked/.test(blocked) && !blocked.includes(FAKE_TOKEN));
calls.length = 0;
await defaultDeliver("tg-555", "Pedido pagado");
check("La bandeja de avisos manda a tg-… por Telegram", calls[0]?.method === "sendMessage" && calls[0].body.chat_id === "555");

console.log("─── Webhook ───");
const SECRET = "s".repeat(40);
const processed: string[] = [];
const limited: string[] = [];
const app = new Hono();
tg.registerTelegramWebhook(app, {
  secret: SECRET,
  save: saveIncoming,
  process: (m) => {
    processed.push(m.id);
    markDone(m.id);
  },
  discard: (m) => markDone(m.id),
  notifyLimited: (to) => limited.push(to),
  perUser: { max: 3, windowMs: 60_000 },
});
const post = (body: unknown, secret?: string) =>
  app.request(tg.TELEGRAM_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(secret ? { "x-telegram-bot-api-secret-token": secret } : {}) },
    body: JSON.stringify(body),
  });
check("Sin el secreto → 401 y no se procesa", (await post(update(10, { text: "x" }))).status === 401 && processed.length === 0);
check("Secreto incorrecto → 401", (await post(update(10, { text: "x" }), "t".repeat(40))).status === 401 && processed.length === 0);
check("Con el secreto → 200 y se procesa", (await post(update(10, { text: "x" }), SECRET)).status === 200 && processed.join() === "tg-u10");
check("El mismo update otra vez (reintento de Telegram) → no se procesa dos veces", (await post(update(10, { text: "x" }), SECRET)).status === 200 && processed.length === 1);
check("Un grupo → 200 sin procesar (Telegram no reintenta)", (await post({ update_id: 11, message: { chat: { id: -5, type: "group" }, from: {}, text: "x" } }, SECRET)).status === 200 && processed.length === 1);
for (const id of [12, 13, 14, 15]) await post(update(id, { text: "spam" }), SECRET);
check("Límite por persona: pasan 3 mensajes (contando el primero) y el resto no llega al agente", processed.length === 3);
check("…y se le avisa una sola vez", limited.join() === "tg-555");
check("Lo descartado por el límite no se recupera al reiniciar", recoverPendingMessages().length === 0);

console.log("─── Tiendas por link ───");
db.prepare("INSERT INTO stores (id, name, merchant_address) VALUES ('cafe-kanjo', 'Café Kanjō', '0x0000000000000000000000000000000000000001')").run();
db.prepare("INSERT INTO stores (id, name, merchant_address) VALUES ('don-pepe', 'Carnicería Don Pepe', '0x0000000000000000000000000000000000000002')").run();
const said: string[] = [];
const reply = async (_to: string, t: string) => {
  said.push(t);
};
check("El link de cada tienda", tg.storeLink("kanjo_test_bot", "don-pepe") === "https://t.me/kanjo_test_bot?start=don-pepe");
await handleMessage({ from: "tg-777", name: "Luis", type: "text", text: "/start don-pepe" }, reply);
check("/start <tienda> (abrir el link) → queda con esa tienda", store.getCustomerStore("tg-777")?.id === "don-pepe" && /Carnicería Don Pepe/.test(said.at(-1)!));
await handleMessage({ from: "tg-777", name: "Luis", type: "text", text: "/start" }, reply);
check("/start solo → saluda con su tienda actual, sin llamar al agente", /Estás con \*Carnicería Don Pepe\*/.test(said.at(-1)!));

console.log("─── Avisos al cliente de Telegram ───");
const product = Number(db.prepare("INSERT INTO products (store_id, name, price_atomic, stock) VALUES ('don-pepe', 'Chorizo', 1000000, 5)").run().lastInsertRowid);
const order = store.createOrder("don-pepe", "tg-777", [{ productId: product, quantity: 1 }]);
store.markOrderPaid(order.order.id, "0xabc");
enqueueOrderPaid(order.order.id);
const queued = db.prepare("SELECT recipient FROM outbox WHERE dedupe_key = ?").get(`order-paid:${order.order.id}:customer`) as { recipient: string } | undefined;
check("Al pagar, el cliente de Telegram recibe su aviso (tg-777)", queued?.recipient === "tg-777");

db.close();
cleanup();
console.log(failures === 0 ? "\n✅ Todas las pruebas pasaron" : `\n❌ ${failures} prueba(s) fallaron`);
process.exit(failures === 0 ? 0 : 1);
