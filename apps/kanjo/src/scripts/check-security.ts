import { rmSync } from "node:fs";

// Base de datos temporal y avisos por consola
const TEST_DB = "data/test-security.db";
const cleanup = () => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(TEST_DB + suffix, { force: true });
};
cleanup();
process.env.DB_PATH = TEST_DB;
process.env.NOTIFY_CHANNEL = "console";

const { Hono } = await import("hono");
const { db, backfillPayTokens } = await import("../db.js");
const store = await import("../store.js");
const { canonicalPath, canonicalPaths, clientIp, ipKey, limitBody, MAX_BODY_BYTES, pageSecurityHeaders, rateLimit, safeEqual, SIGNING_PAGE_CSP } = await import("../security.js");
const outbox = await import("../outbox.js");

let failures = 0;
function check(label: string, condition: boolean): void {
  console.log(`${condition ? "✔" : "✘"} ${label}`);
  if (!condition) failures++;
}

console.log("─── Comparación segura ───");
check("Tokens iguales coinciden", safeEqual("abc123", "abc123"));
check("Tokens distintos no coinciden", !safeEqual("abc123", "abc124"));
check("Tokens de distinta longitud no coinciden", !safeEqual("abc", "abcd"));

console.log("─── Rate limit (SEC-001/002) ───");
const app = new Hono();
app.use("/x", rateLimit({ max: 3, windowMs: 60_000 }));
app.get("/x", (c) => c.text("ok"));
const ipA = { headers: { "cf-connecting-ip": "1.1.1.1" } };
const statuses: number[] = [];
for (let i = 0; i < 4; i++) statuses.push((await app.request("/x", ipA)).status);
const blocked = await app.request("/x", ipA);
check("Las 3 primeras peticiones pasan", statuses.slice(0, 3).every((s) => s === 200));
check("La 4.ª petición de la misma IP recibe 429", statuses[3] === 429);
check("El 429 indica cuándo reintentar (Retry-After)", Number(blocked.headers.get("retry-after")) > 0);
check("Otra IP no se ve afectada", (await app.request("/x", { headers: { "cf-connecting-ip": "2.2.2.2" } })).status === 200);

console.log("─── Token del link de pago ───");
db.prepare("INSERT INTO stores (id, name, merchant_address) VALUES ('test', 'Test', '0x0000000000000000000000000000000000000001')").run();
const { lastInsertRowid } = db
  .prepare("INSERT INTO products (store_id, name, price_atomic, stock) VALUES ('test', 'Café', 20000, 10)")
  .run();
store.upsertCustomer("5210000000001", "Cliente");
const o1 = store.createOrder("test", "5210000000001", [{ productId: Number(lastInsertRowid), quantity: 1 }]).order;
const o2 = store.createOrder("test", "5210000000001", [{ productId: Number(lastInsertRowid), quantity: 1 }]).order;
check("Cada pedido tiene un token de 128 bits (22 caracteres base64url)", o1.pay_token?.length === 22);
check("Los tokens son distintos entre pedidos", o1.pay_token !== o2.pay_token);


// Pedidos viejos (sin token): los pendientes reciben uno; los pagados no se tocan
db.prepare("UPDATE orders SET pay_token = NULL WHERE id IN (?, ?)").run(o1.id, o2.id);
db.prepare("UPDATE orders SET status = 'paid' WHERE id = ?").run(o2.id);
check("El backfill asigna token solo a pedidos pendientes", backfillPayTokens() === 1);
const tokenOf = (id: string) =>
  (db.prepare("SELECT pay_token FROM orders WHERE id = ?").get(id) as { pay_token: string | null }).pay_token;
check("El pedido pendiente queda con un token de 128 bits", tokenOf(o1.id)?.length === 22);
check("El pedido pagado sigue sin token", tokenOf(o2.id) === null);
check("Correr el backfill otra vez no cambia nada", backfillPayTokens() === 0);

console.log("─── Bandeja de salida (BUG-005) ───");
const fail: (to: string, body: string) => Promise<void> = async () => {
  throw new Error("simulado");
};
const ok: (to: string, body: string) => Promise<void> = async () => {};

check("Encolar un aviso nuevo", outbox.enqueueNotification("k1", "521", "hola"));
check("El mismo aviso no se duplica", !outbox.enqueueNotification("k1", "521", "hola"));

const r1 = await outbox.processOutbox(fail);
const row1 = db.prepare("SELECT status, attempts FROM outbox WHERE dedupe_key = 'k1'").get() as { status: string; attempts: number };
check("Un envío fallido queda pendiente para reintento", r1.retrying === 1 && row1.status === "pending" && row1.attempts === 1);

const r2 = await outbox.processOutbox(ok);
check("No se reintenta antes de su hora", r2.sent === 0);

db.prepare("UPDATE outbox SET next_attempt_at = datetime('now', '-1 second') WHERE dedupe_key = 'k1'").run();
const r3 = await outbox.processOutbox(ok);
const row3 = db.prepare("SELECT status FROM outbox WHERE dedupe_key = 'k1'").get() as { status: string };
check("Al llegar su hora, el reintento se entrega", r3.sent === 1 && row3.status === "sent");

outbox.enqueueNotification("k2", "521", "hola");
db.prepare("UPDATE outbox SET attempts = ? WHERE dedupe_key = 'k2'").run(outbox.MAX_ATTEMPTS - 1);
const r4 = await outbox.processOutbox(fail);
const row4 = db.prepare("SELECT status FROM outbox WHERE dedupe_key = 'k2'").get() as { status: string };
check("Tras el último intento queda como fallido", r4.failed === 1 && row4.status === "failed");

console.log("─── Tamaño de body ───");
const limited = new Hono();
limited.use("*", limitBody);
limited.post("/x", async (c) => c.text(String((await c.req.text()).length)));
const small = await limited.request("/x", { method: "POST", body: "a".repeat(1024) });
const big = await limited.request("/x", { method: "POST", body: "a".repeat(MAX_BODY_BYTES + 1) });
check("Un body normal pasa", small.status === 200);
check("Un body mayor a 64 KB recibe 413 sin procesarse", big.status === 413);

console.log("─── Chat de prueba /dev/chat (BUG-017) ───");
{
  const { devChatSender } = await import("../notify.js");
  check("Pedir ser el admin (tg-…) → queda como dev-tg-…", devChatSender("tg-100000001") === "dev-tg-100000001");
  check("Un número de WhatsApp tampoco se suplanta", devChatSender("5215512345678") === "dev-5215512345678");
  check("Caracteres raros se quitan y sin from → dev-tester", devChatSender("a b/c<d>") === "dev-abcd" && devChatSender(undefined) === "dev-tester");
}

console.log("─── Paso 65: rutas canónicas (x402 normaliza /api/pay; Hono no) ───");
{
  const site = new Hono();
  site.use("*", canonicalPaths(["/api/pay"]));
  site.use("/api/pay", async (c, next) => {
    c.header("x-guard", "1");
    await next();
  });
  site.all("*", (c) => c.text("ok"));
  const guarded = async (path: string) => {
    const res = await site.request(path);
    return { status: res.status, guard: res.headers.get("x-guard") };
  };
  check("/api/pay pasa por su guarda (token y límite)", (await guarded("/api/pay?order=A&t=x")).guard === "1");
  for (const variant of ["/API/PAY", "/Api/Pay", "/api/pay/", "//api/pay", "/api//pay", "/api/%70ay"]) {
    check(`${variant} → 404 antes de llegar al cobro`, (await guarded(variant)).status === 404);
  }
  check("Ids y tokens con mayúsculas en otras rutas siguen funcionando", (await guarded("/pay/ABC123?t=xYz")).status === 200 && (await guarded("/wallet/AbC-_9")).status === 200);
  check("La raíz / sigue respondiendo", (await guarded("/")).status === 200);
  check("canonicalPath: decodifica, junta barras y quita la final", canonicalPath("//api/%70ay/") === "/api/pay" && canonicalPath("/") === "/");
}

console.log("─── Paso 69: de qué cabecera sale la IP (TRUST_PROXY) ───");
{
  const site = new Hono();
  site.get("/ip/:mode", (c) => c.text(clientIp(c, c.req.param("mode"))));
  const ip = async (mode: string, headers: Record<string, string>) => (await site.request(`/ip/${mode}`, { headers })).text();
  const both = { "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "6.6.6.6, 10.0.0.1" };
  check("cloudflare (por defecto): solo CF-Connecting-IP", (await ip("cloudflare", both)) === "1.1.1.1");
  check("…un X-Forwarded-For inventado ya no elige la IP", (await ip("cloudflare", { "x-forwarded-for": "6.6.6.6" })) === "local");
  check("forwarded: el primer X-Forwarded-For", (await ip("forwarded", both)) === "6.6.6.6");
  check("none: ninguna cabecera", (await ip("none", both)) === "local");
  check("IPv6 se agrupa por /64 (un hogar tiene millones de direcciones)", ipKey("2001:db8:abcd:12:1:2:3:4") === "2001:db8:abcd:12::/64" && ipKey("2001:db8::1") === "2001:db8:0:0::/64");
  check("…y una IPv4 mapeada vuelve a IPv4", ipKey("::ffff:203.0.113.9") === "203.0.113.9" && ipKey("203.0.113.9") === "203.0.113.9");
}

console.log("─── Paso 65: cabeceras de seguridad en las páginas de firma ───");
{
  const site = new Hono();
  site.use("/pay/*", pageSecurityHeaders(SIGNING_PAGE_CSP));
  site.get("/pay/:id", (c) => c.html("<p>pago</p>"));
  const res = await site.request("/pay/ABC");
  const csp = res.headers.get("content-security-policy") ?? "";
  check("CSP: solo scripts propios y sin embeber la página", /script-src 'self'(;|$)/.test(csp) && csp.includes("frame-ancestors 'none'") && !/script-src[^;]*unsafe-inline/.test(csp));
  check(
    "Sin Referer, sin caché, sin iframes y sin adivinar el tipo",
    res.headers.get("referrer-policy") === "no-referrer" &&
      res.headers.get("cache-control") === "no-store" &&
      res.headers.get("x-frame-options") === "DENY" &&
      res.headers.get("x-content-type-options") === "nosniff"
  );
}

console.log("─── Paso 65: la página de voz no arma HTML con texto del agente ───");
{
  const { renderVoicePage } = await import("../web/voice-page.js");
  const { default: vm } = await import("node:vm");
  const html = renderVoicePage({ store: { id: "t", name: "T", merchant_address: "0x0", profile: {} as never, status: "published", owner: null, contact: null }, products: [], voice: false });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
  let parses = true;
  try {
    new vm.Script(script);
  } catch {
    parses = false;
  }
  check("El script en línea de /voice es JavaScript válido", script.length > 0 && parses);
  check("Ya no usa innerHTML y solo enlaza links de pago de este sitio", !script.includes("innerHTML") && script.includes('location.origin + "/pay/"'));
}

console.log("─── Paso 70: enlace al aviso de privacidad en las páginas ───");
{
  const { renderVoicePage } = await import("../web/voice-page.js");
  const { layout } = await import("../web/checkout-page.js");
  const { PRIVACY_URL } = await import("../privacy.js");
  const voice = renderVoicePage({ store: { id: "t", name: "T", merchant_address: "0x0", profile: {} as never, status: "published", owner: null, contact: null }, products: [], voice: false });
  check("La página de voz enlaza el aviso y dice que habla con una IA", voice.includes(`href="${PRIVACY_URL}"`) && /inteligencia artificial/.test(voice));
  check("Las páginas de pago y de firma de wallet enlazan el aviso", layout("x", "<p>y</p>").includes(`href="${PRIVACY_URL}"`));
}

db.close();
cleanup();

console.log(failures === 0 ? "\n✅ Todas las pruebas pasaron" : `\n❌ ${failures} prueba(s) fallaron`);
if (failures > 0) process.exitCode = 1;