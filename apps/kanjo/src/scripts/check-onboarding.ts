import { rmSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

// Base temporal; Telegram simulado (nada sale a la red)
const TEST_DB = "data/test-onboarding.db";
const cleanup = () => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(TEST_DB + suffix, { force: true });
};
cleanup();
process.env.DB_PATH = TEST_DB;
process.env.OPERATOR_PRIVATE_KEY ??= generatePrivateKey();
process.env.MERCHANT_ONBOARDING = "on";
process.env.KANJO_ADMIN_ID = "tg-1";
process.env.FX_MXN_PER_USDC = "18.5";
process.env.TELEGRAM_BOT_TOKEN = "123456789:AAFakeTokenForTestsOnly_abcdefghijklmn";
globalThis.fetch = (async () =>
  new Response(JSON.stringify({ ok: true, result: { username: "kanjo_test_bot" } }), { status: 200 })) as typeof fetch;

const { db } = await import("../db.js");
const store = await import("../store.js");
const { handleMerchant, slugFor, skipsChatLimit, expireStaleDrafts, termsAccepted, TERMS_VERSION, notifyTermsUpdate } = await import("../onboarding.js");
const { parseCatalogLines } = await import("../catalog-lines.js");
const { enqueueOrderPaid } = await import("../notify.js");
const wl = await import("../wallet-link.js");
const { registerWalletRoutes } = await import("../wallet-routes.js");
const { tryStartSettlement, endSettlement } = await import("../settlement-guard.js");
const { blockReason, UNPUBLISHED_MESSAGE } = await import("../order-payment.js");
const { formatUsdc } = await import("../money.js");
const salesSummaryFor = (id: string) => store.salesSummary(id);
const refunds = await import("../refunds.js");
const { Hono } = await import("hono");

// Página de firma montada como en producción; las wallets de contrato se consultan a la red: aquí no
wl.setContractSignatureCheck(async () => false);
const web = new Hono();
registerWalletRoutes(web);
const tokenIn = (text: string | null) => text?.match(/\/wallet\/([A-Za-z0-9_-]+)/)?.[1] ?? "";
const sign = async (account: ReturnType<typeof privateKeyToAccount>, token: string, claimed = account.address) => {
  const link = wl.getWalletLink(token)!;
  const signature = await account.signMessage({ message: wl.walletMessage(link) });
  const res = await web.request(`/api/wallet/${token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: claimed, signature }),
  });
  return { status: res.status, body: (await res.json()) as { ok?: boolean; message?: string; error?: string } };
};
const pepeWallet = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());

let failures = 0;
function check(label: string, condition: boolean): void {
  console.log(`${condition ? "✔" : "✘"} ${label}`);
  if (!condition) failures++;
}

const ADMIN = "tg-1";
const PEPE = "tg-2";
const CLIENTE = "tg-3";
const WALLET = "0xa0B6Ce98E5744E0B7523F9e2DA67d73b24727485";
const say = async (from: string, text: string) => (await handleMerchant(from, text))?.join("\n---\n") ?? null;
const outbox = (prefix: string) =>
  db.prepare("SELECT recipient, body FROM outbox WHERE dedupe_key LIKE ? || '%' ORDER BY id DESC").get(prefix) as { recipient: string; body: string } | undefined;
const pepeStore = () => store.getStoreByOwner(PEPE)!;

db.prepare("INSERT INTO stores (id, name, merchant_address) VALUES ('cafe-kanjo', 'Café Kanjō', '0x0000000000000000000000000000000000000001')").run();
for (const id of [ADMIN, PEPE, CLIENTE]) store.upsertCustomer(id, "Persona");

console.log("─── Productos escritos en el chat ───");
const lines = parseCatalogLines("Arrachera, 380, kg, 10\n- Chorizo, $160 mxn, kg\nMartillo, 185, 6", 18.5);
check("3 renglones → 3 productos (kg con existencias, viñetas y $ se limpian)", lines.ok && lines.items.length === 3 && lines.items[0].unit === "kg" && lines.items[0].stock === 10_000 && lines.items[1].price_atomic === 8_650_000);
check("Sin existencias → las de siempre (20)", lines.ok && lines.items[1].stock === 20_000 && lines.items[2].stock === 6);
const bad = parseCatalogLines("Arrachera\nChorizo, 160, docena", 18.5);
check("Sin precio o con una palabra rara → error con el producto", !bad.ok && /producto 1 \(Arrachera\) · falta el precio/.test(bad.problems.join()) && /no entendí "docena"/.test(bad.problems.join()));
check("Un precio con letras → error claro", !parseCatalogLines("Martillo, ciento ochenta", 18.5).ok);

console.log("─── Alta paso a paso ───");
check("Sin /vender, un mensaje normal va al agente (null)", (await say(CLIENTE, "hola")) === null);
check("El canal web no puede dar de alta tiendas", (await say("web-abc", "/vender")) === null);
check("/vender pregunta el nombre", /cómo se llama tu negocio/i.test((await say(PEPE, "/vender"))!));
check("Nombre → pregunta el giro con números", /1\. cafetería/.test((await say(PEPE, "Carnicería Don Pepe"))!));
check("Giro fuera de rango → lo vuelve a pedir", /número del 1 al 5/.test((await say(PEPE, "9"))!));
{
  const ask = (await say(PEPE, "4"))!;
  check("Giro 4 (carnicería) → pregunta la moneda, solo las que tienen tipo de cambio", /En qué moneda pones tus precios/.test(ask) && /1\. pesos mexicanos \(MXN\)/.test(ask) && /2\. dólares \(USD\)/.test(ask) && !/COP/.test(ask));
}
check("Moneda fuera de rango → la vuelve a pedir", /número del 1 al 2/.test((await say(PEPE, "7"))!));
check("Moneda 1 (MXN) → pregunta la entrega", /Pasan a recogerlo/.test((await say(PEPE, "1"))!));
check("Las dos → pide la dirección", /dirección/.test((await say(PEPE, "3"))!));
check("Dirección → pide la zona de entrega", /zona/.test((await say(PEPE, "Av. Juárez 123, Centro"))!));
check("Zona → pide el horario", /horario/i.test((await say(PEPE, "Centro y Roma"))!));
check("Un comando a mitad del alta no se toma como respuesta", /no aplica en este paso/.test((await say(PEPE, "/probar"))!));
check("Horario → pide el tiempo, con ejemplos en minutos, horas o días", /20 min\*, \*2 horas\* o \*3 días/.test((await say(PEPE, "Lunes a sábado, 7:00 a 15:00"))!));
check("Tiempo que no se entiende → lo vuelve a pedir con ejemplos", /No entendí el tiempo/.test((await say(PEPE, "veinte"))!));
console.log("─── Wallet con firma (ARCH-010) ───");
const walletReply = (await say(PEPE, "20"))!;
const firstToken = tokenIn(walletReply);
check("Tiempo → manda un link para firmar con la wallet, y avisa de los exchanges", Boolean(firstToken) && /firma/.test(walletReply) && /exchange/.test(walletReply));
check("Pegar la dirección ya no sirve: pide firmar desde el link", /Ya no hace falta pegar/.test((await say(PEPE, pepeWallet.address))!));
const token = tokenIn(await say(PEPE, "/wallet"));
check("/wallet manda un link nuevo y el anterior deja de servir", Boolean(token) && token !== firstToken && wl.getWalletLink(firstToken) === undefined);
const page = await web.request(`/wallet/${token}`);
const pageHtml = await page.text();
const encoded = pageHtml.match(/data-message="([^"]+)"/)?.[1] ?? "";
check("La página de firma muestra el mensaje con la tienda y el código", page.status === 200 && pageHtml.includes("Carnicería Don Pepe") && pageHtml.includes(token) && pageHtml.includes("/public/wallet.js"));
check("…y el mensaje que firma el navegador es idéntico al que verifica el servidor", decodeURIComponent(encoded) === wl.walletMessage(wl.getWalletLink(token)!));
check("Un link que no existe → 404", (await web.request("/wallet/AAAAAAAAAAAAAAAAAAAAAA")).status === 404);
const forged = await sign(stranger, token, pepeWallet.address);
check("Firma de otra wallet para la dirección de Pepe → rechazada", forged.status === 400 && /no corresponde/.test(forged.body.error ?? ""));
check("…y el alta sigue esperando la wallet", /firma/.test((await say(PEPE, "hola"))!));
const signed = await sign(pepeWallet, token);
check("Firma correcta → wallet verificada", signed.status === 200 && /verificada/.test(signed.body.message ?? ""));
check("…y el chat pasa a los productos con ejemplos de su giro", /Wallet verificada[\s\S]*Arrachera, 380, kg, 10/.test(outbox(`wallet-ok:${token}`)?.body ?? "") && outbox(`wallet-ok:${token}`)?.recipient === PEPE);
check("El mismo link no se puede usar dos veces", (await sign(pepeWallet, token)).status === 409);
{
  // Wallet de contrato (Safe, ERC-1271): la firma no es de una llave, se valida con la red
  const safe = "0x000000000000000000000000000000000000dEaD";
  wl.setContractSignatureCheck(async (address) => address === safe);
  const link = wl.createWalletLink("tg-78", "Tienda con Safe");
  const res = await web.request(`/api/wallet/${link.token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: safe, signature: "0x1234" }) });
  check("Wallet de contrato (ERC-1271): la firma se valida con la red y se acepta", wl.getWalletLink(link.token)?.address?.toLowerCase() === safe.toLowerCase() && res.status === 409);
  wl.setContractSignatureCheck(async () => false);
}
const late = wl.createWalletLink("tg-77", "Tienda tardía");
db.prepare("UPDATE wallet_links SET expires_at = datetime('now', '-1 minutes') WHERE token = ?").run(late.token);
check("Un link vencido → 410 y pide otro", (await sign(pepeWallet, late.token)).status === 410 && (await web.request(`/wallet/${late.token}`)).status === 410);
check("Lista con errores → no guarda y explica", /no guardé nada[\s\S]*falta el precio/.test((await say(PEPE, "Arrachera, 380, kg, 10\nChorizo"))!));
const preview = (await say(PEPE, "Arrachera, 380, kg, 10\nChorizo, 160, kg"))!;
check("Lista válida → vista previa en USDC con el precio en pesos de vuelta", /Arrachera — 20.54 USDC \/ kg \(≈ 380 MXN\) · hay 10 kg/.test(preview) && store.getStoreByOwner(PEPE) === undefined);
check("«sí» → crea el borrador", /quedó como borrador/.test((await say(PEPE, "sí"))!));
const draft = pepeStore();
check("Borrador con su dueño, contacto, wallet firmada, perfil y 2 productos por kilo", draft.status === "draft" && draft.owner === PEPE && draft.contact === PEPE && draft.merchant_address === pepeWallet.address && wl.walletVerifiedAt(draft.id) !== null && draft.profile.address === "Av. Juárez 123, Centro" && draft.profile.prepMinutes === 20 && store.listProducts(draft.id).length === 2 && store.listProducts(draft.id)[0].unit === "kg");
check("Id para el link a partir del nombre", draft.id === "carniceria-don-pepe");

console.log("─── Un borrador no lo ve nadie más ───");
check("No aparece en la lista para clientes y agentes", !store.listPublishedStores().some((s) => s.id === draft.id));
check("Otro cliente no puede entrar a la tienda", !store.setCustomerStore(CLIENTE, draft.id) && store.getCustomerStore(CLIENTE)?.id === "cafe-kanjo");
await say(PEPE, "/vender");
check("/probar: el dueño sí entra, como cliente", /como si fueras un cliente/.test((await say(PEPE, "/probar"))!) && store.getCustomerStore(PEPE)?.id === draft.id);
check("Después de /probar, sus mensajes van al agente", (await say(PEPE, "quiero medio kilo de arrachera")) === null);
// Paso 65: un pedido de /probar no se puede cobrar (el link podría compartirse con cualquiera)
const probe = store.createOrder(draft.id, PEPE, [{ productId: store.listProducts(draft.id)[0].id, quantity: 0.5 }]).order;
check("Pedido de /probar en un borrador → el link no cobra (tienda no publicada)", blockReason(probe.id, probe.pay_token!)?.error === UNPUBLISHED_MESSAGE);
{
  // Paso 62: el modo cliente se nota y se sale fácil
  const { handleMessage, TESTING_BANNER } = await import("../bot.js");
  const got: string[] = [];
  // El aviso de privacidad (paso 70) llega antes con el primer mensaje de cada quien; aquí no cuenta
  const collect = async (_to: string, text: string) => void (text.includes("Aviso de privacidad simplificado") || got.push(text));
  await handleMessage({ from: PEPE, name: "Pepe", type: "text", text: "/start" }, collect);
  await handleMessage({ from: PEPE, name: "Pepe", type: "text", text: "/reiniciar" }, collect);
  check("Probando su tienda, el saludo y /reiniciar traen el recordatorio de modo cliente", got.length === 2 && got.every((t) => t.endsWith(TESTING_BANNER)));
  got.length = 0;
  await handleMessage({ from: CLIENTE, name: "Ana", type: "text", text: "/start" }, collect);
  check("Un cliente normal no ve el recordatorio", got.length === 1 && !got[0].includes(TESTING_BANNER));
  check("/salir en modo cliente → dice dónde está y cómo volver al panel", /Ya estás en el chat normal, viendo \*Carnicería Don Pepe\* como cliente[\s\S]*\/vender/.test((await say(PEPE, "/salir"))!));
  check("…y no lo saca de su tienda", store.getCustomerStore(PEPE)?.id === draft.id);
  check("Un comando del menú del dueño desde el modo cliente abre el panel (/ventas)", /Ventas|ventas|vendido/.test((await say(PEPE, "/ventas")) ?? ""));
  check("…y queda en el panel: lo siguiente que escriba no va al agente", (await say(PEPE, "hola")) !== null);
  check("Un cliente sin tienda que escribe /agregar o /salir sigue yendo al agente", (await say(CLIENTE, "/agregar")) === null && (await say(CLIENTE, "/salir")) === null);
  await say(PEPE, "/probar");
}

console.log("─── Revisión ───");
await say(PEPE, "/vender");
const terms = (await say(PEPE, "/enviar"))!;
check("/enviar primero muestra las responsabilidades (USDC, 1.5 %, conversión e impuestos, reembolsos)", /98\.5 %[\s\S]*1\.5 %[\s\S]*impuestos[\s\S]*reembolso[\s\S]*\/enviar acepto/.test(terms) && pepeStore().status === "draft");
check("Los términos incluyen el aviso de privacidad y el cuidado de los datos de sus clientes (paso 70)", /aviso de privacidad \(https:\/\/[^)]+\/privacidad\)[\s\S]*datos de tus clientes/.test(terms));
check("/enviar acepto → en revisión, con los términos registrados", /Enviada/.test((await say(PEPE, "/enviar acepto"))!) && pepeStore().status === "pending" && termsAccepted(pepeStore().id) === TERMS_VERSION);
const review = outbox("store-review:");
check("Al administrador le llega el resumen con wallet, productos y /aprobar", review?.recipient === ADMIN && review.body.includes(`${pepeWallet.address} (✅ firmada)`) && review.body.includes(`Términos: ✅ aceptados (${TERMS_VERSION})`) && /Arrachera/.test(review.body) && review.body.includes(`/aprobar ${draft.id}`));
check("Un cliente que escribe /aprobar no aprueba nada (va al agente)", (await say(CLIENTE, `/aprobar ${draft.id}`)) === null && pepeStore().status === "pending");
check("/aprobar sin id → pide el id y dice cuáles están en revisión", /Falta el id[\s\S]*carniceria-don-pepe/.test((await say(ADMIN, "/aprobar"))!) && pepeStore().status === "pending");
check("El administrador no cuenta para el límite de mensajes", skipsChatLimit(ADMIN, "/pendientes") && !skipsChatLimit(CLIENTE, "hola"));
check("/pendientes la lista", /Carnicería Don Pepe — \/ver carniceria-don-pepe/.test((await say(ADMIN, "/pendientes"))!));
check("/rechazar sin motivo → lo pide", /Escribe el motivo/.test((await say(ADMIN, `/rechazar ${draft.id}`))!));
await say(ADMIN, `/rechazar ${draft.id} Agrega el precio del bistec`);
check("/rechazar con motivo → borrador y el comerciante recibe el motivo", pepeStore().status === "draft" && /Agrega el precio del bistec/.test(outbox("store-rejected:")?.body ?? ""));
await say(PEPE, "/vender");
await say(PEPE, "/productos");
await say(PEPE, "Arrachera, 380, kg, 10\nBistec de res, 220, kg, 15");
check("/productos reemplaza el catálogo (1 nuevo, 1 actualizado, 1 quitado)", /1 nuevos, 1 actualizados, 1 quitados/.test((await say(PEPE, "si"))!));
await say(PEPE, "/enviar acepto");
check("/aprobar → publicada", /publicada/.test((await say(ADMIN, `/aprobar ${draft.id}`))!) && pepeStore().status === "published");
check("El comerciante recibe su link de Telegram", (outbox("store-approved:")?.body ?? "").includes("https://t.me/kanjo_test_bot?start=carniceria-don-pepe") && outbox("store-approved:")?.recipient === PEPE);
check("Publicada: aparece para clientes y agentes, y un cliente puede entrar", store.listPublishedStores().some((s) => s.id === draft.id) && store.setCustomerStore(CLIENTE, draft.id));
check("Ya publicada, el mismo pedido sí se puede cobrar", blockReason(probe.id, probe.pay_token!) === null);
// Se quita para no alterar los conteos de pedidos pendientes de las pruebas siguientes
db.prepare("DELETE FROM order_items WHERE order_id = ?").run(probe.id);
db.prepare("DELETE FROM orders WHERE id = ?").run(probe.id);
{
  // Paso 70: una tienda publicada con términos de una versión anterior
  db.prepare("UPDATE stores SET terms_version = '2026-11' WHERE id = ?").run(draft.id);
  check("Términos viejos → el panel pide aceptarlos con /terminos", /Actualizamos los términos[\s\S]*\/terminos/.test((await say(PEPE, "/vender"))!));
  check("Al arrancar se avisa una sola vez a su dueño", notifyTermsUpdate() === 1 && notifyTermsUpdate() === 0 && outbox(`terms:${TERMS_VERSION}:`)?.recipient === PEPE);
  check("/terminos muestra la versión nueva y pide /terminos acepto", /versión 2026-12[\s\S]*aviso de privacidad[\s\S]*\/terminos acepto/.test((await say(PEPE, "/terminos"))!));
  const ok = (await say(PEPE, "/terminos acepto"))!;
  check("/terminos acepto → queda registrada la versión vigente y el panel ya no lo pide", termsAccepted(draft.id) === TERMS_VERSION && /aceptaste/.test(ok) && !/Actualizamos los términos/.test(ok));
  check("La tienda siguió publicada todo el tiempo", pepeStore().status === "published");
}
await say(PEPE, "/vender");
check("Una tienda publicada no se borra desde el chat", /no se puede borrar/.test((await say(PEPE, "/cancelar"))!) && Boolean(store.getStore(draft.id)));

console.log("─── Avisos de sus pedidos ───");
const product = store.listProducts(draft.id)[0];
const order = store.createOrder(draft.id, CLIENTE, [{ productId: product.id, quantity: 0.5 }]);
store.markOrderPaid(order.order.id, "0xabc");
enqueueOrderPaid(order.order.id);
check("El aviso de pedido pagado le llega al dueño (no a MERCHANT_WA_ID)", outbox(`order-paid:${order.order.id}:merchant`)?.recipient === PEPE);

console.log("─── Cancelar y límites ───");
// Un borrador con un pedido de /probar sin pagar sí se puede borrar
const tryOwner = "tg-7";
store.upsertCustomer(tryOwner, "Prueba");
await say(tryOwner, "/vender");
check("Quien está en medio del alta no cuenta para el límite", skipsChatLimit(tryOwner, "Abarrotes Lupita"));
for (const answer of ["Abarrotes Lupita", "2", "1", "1", "Calle 5 número 10", "saltar"]) await say(tryOwner, answer);
await sign(privateKeyToAccount(generatePrivateKey()), tokenIn(await say(tryOwner, "saltar")));
for (const answer of ["Leche 1 L, 28, 10", "sí"]) await say(tryOwner, answer);
const lupita = store.getStoreByOwner(tryOwner)!;
check("La lista de giros invita a escribir el giro con sus palabras", /escríbelo con tus palabras[\s\S]*5\. servicios/.test((await say("tg-8", "/vender")) + ((await say("tg-8", "Tienda X")) ?? "")));
await say("tg-8", "/cancelar");
store.createOrder(lupita.id, tryOwner, [{ productId: store.listProducts(lupita.id)[0].id, quantity: 1 }]);
await say(tryOwner, "/vender");
check("/cancelar borra un borrador con pedidos de prueba sin pagar", /Borré tu borrador/.test((await say(tryOwner, "/cancelar"))!) && store.getStore(lupita.id) === undefined);
const pending = store.createStore({ id: "con-pago", name: "Con pago", merchant: WALLET, status: "draft", owner: "tg-9" });
const paidProduct = Number(db.prepare("INSERT INTO products (store_id, name, price_atomic, stock) VALUES ('con-pago', 'x', 1000000, 5)").run().lastInsertRowid);
store.upsertCustomer("tg-9", "x");
const paidOrder = store.createOrder("con-pago", "tg-9", [{ productId: paidProduct, quantity: 1 }]);
store.markOrderPaid(paidOrder.order.id, "0xdef");
check("Un borrador con un pedido PAGADO no se borra", pending.ok && !store.deleteUnpublishedStore("con-pago") && Boolean(store.getStore("con-pago")));
await say("tg-4", "/vender");
check("/cancelar antes de crear la tienda → borra el avance", /Borré tu borrador/.test((await say("tg-4", "/cancelar"))!) && (await say("tg-4", "hola")) === null);
check("Otra tienda con el mismo nombre → otro id (-2)", slugFor("Carnicería Don Pepe") === "carniceria-don-pepe-2");
check("Un nombre que es comando no se vuelve id", slugFor("Vender") === "vender-2" && store.validateNewStore({ id: "vender", name: "x y", merchant: WALLET }).some((p) => /reservado/.test(p)));
console.log("─── Cambio de wallet ───");
{
  const splits: string[] = [];
  let pendingOld = 2_000_000n;
  let failSplit = false;
  wl.setWalletChain({
    pendingAtomic: async () => pendingOld,
    distribute: async (merchant) => {
      if (failSplit) throw new Error("RPC caída");
      splits.push(merchant);
      return "0xsplit";
    },
  });
  const ADMIN_SAY = (text: string) => say(ADMIN, text);
  const pepeId = pepeStore().id;
  const oldWallet = pepeStore().merchant_address;
  const newWallet = privateKeyToAccount(generatePrivateKey());

  await say(PEPE, "/vender");
  check("El panel muestra la wallet firmada", /Wallet: 0x\w{4}…\w{4} ✅ firmada/.test((await say(PEPE, "/vender"))!));
  const changeReply = (await say(PEPE, "/wallet"))!;
  const t1 = tokenIn(changeReply);
  check("/wallet en una tienda publicada → link y aviso de revisión", Boolean(t1) && /revisamos antes de aplicarlo/.test(changeReply));
  const sent = await sign(newWallet, t1);
  check("Firma de la wallet nueva → queda en revisión, sin cambiar todavía", sent.status === 200 && pepeStore().merchant_address === oldWallet);
  check("Al administrador le llega la actual, la nueva y /aprobarwallet", /Actual: 0x[\s\S]*Nueva \(firmada\)[\s\S]*\/aprobarwallet carniceria-don-pepe/.test(outbox(`wallet-review:${t1}`)?.body ?? ""));
  check("/pendientes lista el cambio de wallet", /aprobarwallet carniceria-don-pepe/.test((await ADMIN_SAY("/pendientes"))!));
  check("Un cliente que escribe /aprobarwallet no cambia nada", (await say(CLIENTE, `/aprobarwallet ${pepeId}`)) === null && pepeStore().merchant_address === oldWallet);

  failSplit = true;
  check("Si el reparto del vault anterior falla → no se cambia nada", /No se aplicó/.test((await ADMIN_SAY(`/aprobarwallet ${pepeId}`))!) && pepeStore().merchant_address === oldWallet);
  failSplit = false;

  const approved = (await ADMIN_SAY(`/aprobarwallet ${pepeId}`))!;
  check("/aprobarwallet → primero reparte lo pendiente a la wallet anterior", splits.join() === oldWallet && /Reparto previo del vault anterior: 0xsplit/.test(approved));
  check("…y luego la tienda cobra en la wallet nueva, firmada", pepeStore().merchant_address === newWallet.address && wl.walletVerifiedAt(pepeId) !== null);
  check("…queda en el historial y el repartidor sigue revisando la anterior", wl.recentPreviousWallets().some((w) => w.storeId === pepeId && w.address === oldWallet));
  check("…y el comerciante recibe el aviso", /ahora llegan a/.test(outbox(`wallet-changed:${pepeId}`)?.body ?? ""));

  const t2 = tokenIn(await say(PEPE, "/wallet"));
  const same = await sign(newWallet, t2);
  check("Firmar con la misma wallet → solo queda firmada (sin revisión ni reparto)", same.status === 200 && /quedó firmada/.test(same.body.message ?? "") && splits.length === 1);

  const t3 = tokenIn(await say(PEPE, "/wallet"));
  await sign(privateKeyToAccount(generatePrivateKey()), t3);
  check("/rechazarwallet → no cambia y avisa al comerciante", /rechazado/.test((await ADMIN_SAY(`/rechazarwallet ${pepeId} no reconozco esa wallet`))!) && pepeStore().merchant_address === newWallet.address && /no reconozco esa wallet/.test(outbox(`wallet-rejected:${t3}`)?.body ?? ""));

  // Borrador: el cambio se aplica al firmar, sin revisión; con un cobro en curso, no
  const OWNER = "tg-31";
  const owner = privateKeyToAccount(generatePrivateKey());
  store.createStore({ id: "borrador-wallet", name: "Borrador wallet", merchant: WALLET, status: "draft", owner: OWNER });
  const productId = Number(db.prepare("INSERT INTO products (store_id, name, price_atomic, stock) VALUES ('borrador-wallet', 'x', 1000000, 5)").run().lastInsertRowid);
  store.upsertCustomer(OWNER, "Dueña");
  const inFlight = store.createOrder("borrador-wallet", OWNER, [{ productId, quantity: 1 }]).order;
  await say(OWNER, "/vender");
  const t4 = tokenIn(await say(OWNER, "/wallet"));
  tryStartSettlement(inFlight.id);
  const busy = await sign(owner, t4);
  endSettlement(inFlight.id);
  check("Con un cobro en curso → no cambia la wallet", busy.status === 409 && /pago en curso/.test(busy.body.error ?? "") && store.getStore("borrador-wallet")!.merchant_address === WALLET);
  pendingOld = 0n;
  const t5 = tokenIn(await say(OWNER, "/wallet"));
  const draftChange = await sign(owner, t5);
  check("Borrador: el cambio se aplica al firmar, sin revisión y sin reparto si no hay pendiente", draftChange.status === 200 && store.getStore("borrador-wallet")!.merchant_address === owner.address && splits.length === 1 && !outbox(`wallet-review:${t5}`));
}

console.log("─── /ventas ───");
{
  const pepeId = pepeStore().id;
  const product = db.prepare("SELECT id, name FROM products WHERE store_id = ? AND active = 1 ORDER BY id LIMIT 1").get(pepeId) as { id: number; name: string };
  db.prepare("UPDATE products SET stock = 1000000 WHERE id = ?").run(product.id);
  store.upsertCustomer("5215550123", "Compradora");
  const before = store.salesSummary(pepeId); // la tienda ya trae una venta de las pruebas anteriores
  const pedidos = (n: number) => `${n} ${n === 1 ? "pedido" : "pedidos"}`;
  const sell = (paidDaysAgo: number) => {
    const o = store.createOrder(pepeId, "5215550123", [{ productId: product.id, quantity: 1 }]).order;
    store.markOrderPaid(o.id, `0xventa${o.id}`);
    db.prepare("UPDATE orders SET paid_at = datetime('now', ?) WHERE id = ?").run(`-${paidDaysAgo} days`, o.id);
    return o;
  };
  const today = sell(0);
  sell(3);
  sell(20);
  sell(60);
  const open = store.createOrder(pepeId, "5215550123", [{ productId: product.id, quantity: 1 }]).order;
  wl.setWalletChain({ pendingAtomic: async () => 1_230_000n, distribute: async () => "0x" });
  await say(PEPE, "/vender");
  const report = (await say(PEPE, "/ventas"))!;
  const [d1, d7, d30] = before.windows;
  const day = { n: d1.orders + 1, total: d1.totalAtomic + today.total_atomic };
  check(
    "/ventas: 24 h, 7 y 30 días con pedidos, total y ticket promedio",
    report.includes(`*Últimas 24 h:* ${pedidos(day.n)} · ${formatUsdc(day.total)} USDC · ticket promedio ${formatUsdc(Math.round(day.total / day.n))} USDC`) &&
      report.includes(`*Últimos 7 días:* ${pedidos(d7.orders + 2)}`) &&
      report.includes(`*Últimos 30 días:* ${pedidos(d30.orders + 3)}`)
  );
  check("…lo vendido desde que abrió y lo más vendido del mes", report.includes(`*Desde que abriste:* ${pedidos(before.allTime.orders + 4)}`) && report.includes(`• ${product.name}`));
  check("…pedidos esperando pago y lo pendiente del vault", /Pedidos esperando pago: 1/.test(report) && /Por repartir en tu vault:\* 1\.23 USDC/.test(report));
  wl.setWalletChain({ pendingAtomic: async () => { throw new Error("RPC caída"); }, distribute: async () => "0x" });
  check("Si el vault no se puede leer, /ventas responde igual y lo dice", /no pude leer tu vault/.test((await say(PEPE, "/ventas"))!));

  console.log("─── /baja de una tienda publicada ───");
  check("/tiendas lista las publicadas con su id", /Tiendas publicadas[\s\S]*carniceria-don-pepe/.test((await say(ADMIN, "/tiendas"))!));
  check("/baja sin motivo → lo pide", /Escribe el motivo: \/baja carniceria-don-pepe/.test((await say(ADMIN, "/baja carniceria-don-pepe"))!));
  check("Un cliente que escribe /baja no da de baja nada", (await say(CLIENTE, "/baja carniceria-don-pepe x")) === null && pepeStore().status === "published");
  tryStartSettlement(open.id);
  check("Con un cobro en curso → no se da de baja", /pago en curso/.test((await say(ADMIN, "/baja carniceria-don-pepe no surte"))!) && pepeStore().status === "published");
  endSettlement(open.id);
  const closed = (await say(ADMIN, "/baja carniceria-don-pepe no surte los pedidos"))!;
  check("/baja → vuelve a borrador y cancela sus pedidos sin pagar", /dada de baja[\s\S]*cancelados: 1/.test(closed) && pepeStore().status === "draft" && store.getOrder(open.id)?.order.cancel_reason === "store_closed");
  check("…ya no aparece para clientes ni agentes", !store.listPublishedStores().some((x) => x.id === pepeId));
  check("…el link del pedido cancelado ya no cobra", blockReason(open.id, open.pay_token!)?.status === 409);
  {
    const after = store.createOrder(pepeId, PEPE, [{ productId: store.listProducts(pepeId)[0].id, quantity: 0.5 }]).order;
    check("…y un pedido nuevo (/probar tras la baja) tampoco cobra", blockReason(after.id, after.pay_token!)?.error === UNPUBLISHED_MESSAGE);
  }
  check("…y el comerciante recibe el motivo y cómo volver", /no surte los pedidos[\s\S]*\/enviar/.test(outbox(`store-closed:${pepeId}`)?.body ?? ""));
  check("Un pago ya firmado que se liquida después se honra igual", store.markOrderPaid(open.id, "0xtarde").updated && store.getOrder(open.id)?.order.status === "paid");
  check("Las ventas anteriores se conservan (y el pago tardío cuenta)", salesSummaryFor(pepeId).allTime.orders === before.allTime.orders + 5);
  check("/baja de una tienda que no está publicada → aviso", /no está publicada/.test((await say(ADMIN, "/baja carniceria-don-pepe otra vez"))!));
  const bajaHint = (await say(ADMIN, "/baja"))!;
  check("/baja sin id sugiere tiendas publicadas, no las que están en revisión", /Falta el id[\s\S]*(Publicadas:|No hay tiendas publicadas)/.test(bajaHint) && !/revisión/.test(bajaHint));

  console.log("─── /reembolso ───");
  const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
  const now = () => Math.floor(Date.now() / 1000) + 5;
  const payer = privateKeyToAccount(generatePrivateKey()).address;
  const current = pepeStore().merchant_address as `0x${string}`;
  const previous = db.prepare("SELECT old_address AS a FROM wallet_history WHERE store_id = ? ORDER BY id LIMIT 1").get(pepeId) as { a: `0x${string}` };
  const total = today.total_atomic;
  const half = Math.floor(total / 2);
  db.prepare("INSERT INTO payments (tx, order_id, payer, amount_atomic, kind) VALUES (?, ?, ?, ?, 'order')").run(`0xpago${today.id}`, today.id, payer, total);
  const txs = new Map<string, import("../refunds.js").RefundTx | null>();
  const transfer = (from: `0x${string}`, to: `0x${string}`, value: number) => ({ from, to, value: BigInt(value) });
  txs.set(hash(1), null);
  txs.set(hash(2), { success: false, timestamp: now(), transfers: [transfer(current, payer, total)] });
  txs.set(hash(3), { success: true, timestamp: now(), transfers: [transfer(stranger.address, payer, total)] });
  txs.set(hash(4), { success: true, timestamp: now(), transfers: [transfer(current, stranger.address, total)] });
  txs.set(hash(5), { success: true, timestamp: now() - 86_400, transfers: [transfer(current, payer, total)] });
  txs.set(hash(6), { success: true, timestamp: now(), transfers: [transfer(current, payer, half)] });
  txs.set(hash(7), { success: true, timestamp: now(), transfers: [transfer(previous.a, payer, total - half)] });
  txs.set(hash(8), { success: true, timestamp: now(), transfers: [transfer(current, payer, 1)] });
  refunds.setRefundChain({ readTx: async (h) => txs.get(h) ?? null });
  const refund = async (args: string) => (await say(PEPE, `/reembolso ${args}`.trim()))!;

  check("/reembolso lista los pedidos pagados por reembolsar", new RegExp(`Reembolsos[\\s\\S]*${today.id} — ${formatUsdc(total)} USDC`).test(await refund("")));
  check("…está en el panel", /\/reembolso — devolverle su dinero/.test((await say(PEPE, "/vender"))!));
  const howTo = await refund(today.id.toLowerCase());
  check("/reembolso <pedido> dice cuánto, a qué wallet y desde cuál", howTo.includes(payer) && howTo.includes(`*${formatUsdc(total)} USDC*`) && howTo.includes(`/reembolso ${today.id} <hash>`));
  check("Un hash mal escrito → explica el formato", /debe empezar con 0x/.test(await refund(`${today.id} 0x123`)));
  check("Una transacción que aún no aparece → pide esperar", /Todavía no encuentro/.test(await refund(`${today.id} ${hash(1)}`)));
  check("Una transacción fallida → no cuenta", /falló en la red/.test(await refund(`${today.id} ${hash(2)}`)));
  check("Desde una wallet que no es de la tienda → no cuenta", /desde la wallet de tu tienda/.test(await refund(`${today.id} ${hash(3)}`)));
  check("Hacia una wallet que no pagó → no cuenta", /desde la wallet de tu tienda/.test(await refund(`${today.id} ${hash(4)}`)));
  check("Una transacción anterior al pago → no cuenta", /anterior al pago/.test(await refund(`${today.id} ${hash(5)}`)));
  txs.set(hash(11), { success: true, timestamp: now() - 30, transfers: [transfer(payer, stranger.address, total)] });
  check("El hash del propio pago → explica que no salió de la wallet de la tienda", /desde la wallet de tu tienda/.test(await refund(`${today.id} ${hash(11)}`)));
  check("Nada de lo rechazado quedó registrado", refunds.refundInfo(pepeId, today.id)!.refundedAtomic === 0);
  refunds.setRefundChain({ readTx: async () => { throw new Error("RPC caída"); } });
  check("Si la red no responde → lo dice y no registra", /no pude leer la red/.test(await refund(`${today.id} ${hash(6)}`)) && refunds.refundInfo(pepeId, today.id)!.refundedAtomic === 0);
  refunds.setRefundChain({ readTx: async (h) => txs.get(h) ?? null });

  const partial = await refund(`${today.id} ${hash(6)}`);
  check("Reembolso parcial desde la wallet actual → se registra", /Reembolso registrado/.test(partial) && /Ya le avisé/.test(partial) && refunds.refundInfo(pepeId, today.id)!.refundedAtomic === half);
  check("…y el cliente recibe el aviso con el comprobante", /Reembolso parcial[\s\S]*\/tx\/0x0+6/.test(outbox(`refund:${hash(6)}`)?.body ?? "") && outbox(`refund:${hash(6)}`)?.recipient === "5215550123");
  check("La misma transacción no se registra dos veces", /ya está registrada/.test(await refund(`${today.id} ${hash(6)}`)));
  check("El resto desde la wallet anterior de la tienda → completo", /por completo/.test(await refund(`${today.id} ${hash(7)}`)) && refunds.refundInfo(pepeId, today.id)!.remainingAtomic === 0);
  check("…aviso de reembolso completo", /↩️ \*Reembolso\* · pedido/.test(outbox(`refund:${hash(7)}`)?.body ?? ""));
  check("Un pedido ya reembolsado no acepta más", /reembolsado por completo/.test(await refund(`${today.id} ${hash(8)}`)));
  check("…y ya no aparece en la lista", !(await refund("")).includes(`${today.id} —`));
  check("/ventas muestra lo reembolsado", new RegExp(`Reembolsado: ${formatUsdc(total).replace(".", "\\.")} USDC en 30 días`).test((await say(PEPE, "/ventas"))!));
  check("Un pedido que no es de la tienda → no lo encuentra", /No encuentro ese pedido/.test(await refund(`NOEXISTE ${hash(9)}`)));
  check("Un cliente que escribe /reembolso no registra nada", (await say(CLIENTE, `/reembolso ${today.id} ${hash(8)}`)) === null);

  store.upsertCustomer("web-abc", "Web");
  const webOrder = store.createOrder(pepeId, "web-abc", [{ productId: product.id, quantity: 1 }]).order;
  store.markOrderPaid(webOrder.id, `0xweb${webOrder.id}`);
  db.prepare("INSERT INTO payments (tx, order_id, payer, amount_atomic, kind) VALUES (?, ?, ?, ?, 'order')").run(`0xpago${webOrder.id}`, webOrder.id, payer, webOrder.total_atomic);
  txs.set(hash(10), { success: true, timestamp: now(), transfers: [transfer(current, payer, webOrder.total_atomic)] });
  check("Cliente del canal web → se registra y dice que no hay chat para avisarle", /no tengo un chat para avisarle/.test(await refund(`${webOrder.id} ${hash(10)}`)) && !outbox(`refund:${hash(10)}`));
}

console.log("─── Borradores abandonados ───");
{
  const old = (id: string, owner: string, status: "draft" | "pending" = "draft") => {
    store.createStore({ id, name: `Tienda ${id}`, merchant: WALLET, status, owner });
    db.prepare("UPDATE stores SET created_at = datetime('now', '-20 days') WHERE id = ?").run(id);
  };
  old("vieja-sola", "tg-20");
  old("vieja-activa", "tg-21");
  db.prepare("INSERT INTO onboarding (owner, step, data) VALUES ('tg-21', 'catalog', '{}')").run(); // siguió editando hoy
  old("vieja-revision", "tg-22", "pending");
  store.createStore({ id: "nueva", name: "Tienda nueva", merchant: WALLET, status: "draft", owner: "tg-23" });
  db.prepare("UPDATE stores SET created_at = datetime('now', '-20 days') WHERE id = 'con-pago'").run();
  db.prepare("INSERT INTO onboarding (owner, step, data, updated_at) VALUES ('tg-24', 'hours', '{}', datetime('now', '-20 days'))").run();

  const removed = expireStaleDrafts(14);
  check("Un borrador sin movimiento en 14 días se borra", removed.includes("vieja-sola") && store.getStore("vieja-sola") === undefined);
  check("…y su dueño recibe el aviso", outbox("store-expired:vieja-sola")?.recipient === "tg-20" && /\/vender/.test(outbox("store-expired:vieja-sola")?.body ?? ""));
  check("Un borrador viejo cuyo dueño sigue editando se conserva", Boolean(store.getStore("vieja-activa")));
  check("Una tienda en revisión nunca se borra sola", Boolean(store.getStore("vieja-revision")));
  check("Un borrador reciente se conserva", Boolean(store.getStore("nueva")));
  check("Un borrador viejo con un pedido pagado se conserva", Boolean(store.getStore("con-pago")) && !removed.includes("con-pago"));
  check("Un alta a medias de hace 20 días se limpia", !db.prepare("SELECT 1 FROM onboarding WHERE owner = 'tg-24'").get());
  check("Correr la limpieza otra vez no borra nada más", expireStaleDrafts(14).length === 0);
}
process.env.ONBOARDING_MAX_DRAFTS = "0";
check("Con el tope de borradores lleno → no se aceptan altas nuevas", /no estamos recibiendo/.test((await say("tg-5", "/vender"))!));
process.env.MERCHANT_ONBOARDING = "off";
check("Con MERCHANT_ONBOARDING=off, /vender va al agente", (await say("tg-6", "/vender")) === null);

console.log("─── Negocio en línea con giro libre (paso 59) ───");
{
  const WEB = "tg-60";
  store.upsertCustomer(WEB, "Estudio Web");
  // Las pruebas anteriores apagan el alta y ponen el límite en 0: aquí se vuelve a abrir
  const prevMax = process.env.ONBOARDING_MAX_DRAFTS;
  process.env.MERCHANT_ONBOARDING = "on";
  delete process.env.ONBOARDING_MAX_DRAFTS;
  await say(WEB, "/vender");
  await say(WEB, "Estudio Web Richi");
  const typed = (await say(WEB, "Diseño web"))!;
  check("Giro escrito con sus palabras → lo confirma y pregunta la moneda", /Listo: \*Diseño web\*/.test(typed) && /En qué moneda/.test(typed));
  const fulfillAsk = (await say(WEB, "pesos mexicanos"))!;
  check("Moneda por nombre → pregunta la entrega con 5 opciones", /4\. En línea o digital/.test(fulfillAsk) && /5\. Lo acuerdas/.test(fulfillAsk));
  check("Entrega 6 → lo vuelve a pedir", /número del 1 al 5/.test((await say(WEB, "6"))!));
  check("En línea (4) → se salta la dirección y pide el horario", /horario/i.test((await say(WEB, "4"))!));
  check("…y pide el tiempo de entrega (no de preparación)", /En cuánto tiempo entregas/.test((await say(WEB, "saltar"))!));
  const walletAsk = (await say(WEB, "3 días"))!;
  await sign(privateKeyToAccount(generatePrivateKey()), tokenIn(walletAsk));
  check("Los ejemplos de productos son de servicios", /Página web básica, 4500/.test(outbox("wallet-ok:")?.body ?? ""));
  await say(WEB, "Landing page, 4500");
  await say(WEB, "sí");
  const web59 = store.getStoreByOwner(WEB)!;
  check("Perfil guardado: giro libre, en línea, sin dirección y 3 días",
    web59.profile.businessLabel === "Diseño web" && web59.profile.businessType === "otro" && web59.profile.fulfillment === "online" && web59.profile.address === "" && web59.profile.prepMinutes === 4320);
  const panel59 = (await say(WEB, "/vender"))!;
  check("El panel dice lo que leerá el cliente al pagar", /La tienda te contactará por este chat para entregarte tu pedido \(tiempo de entrega: unos 3 días\)/.test(panel59) && /\/perfil — cambiar giro, moneda, entrega/.test(panel59));
  await say(WEB, "/enviar acepto");
  const review = db.prepare("SELECT body FROM outbox WHERE recipient = ? AND body LIKE '%Tienda para revisar%' ORDER BY id DESC").get(ADMIN) as { body: string };
  check("La revisión del admin muestra el giro, la entrega en línea y 'sin local físico'", /Giro: Diseño web/.test(review.body) && /Entrega: en línea o digital/.test(review.body) && /Moneda: pesos mexicanos \(MXN\) · 1 USDC ≈ 18\.5 MXN/.test(review.body) && /sin local físico/.test(review.body));

  await say(WEB, "/vender");
  const perfilReply = (await say(WEB, "/perfil"))!;
  check("/perfil empieza por el giro y ofrece dejarlo igual", /igual\* para dejar «Diseño web»/.test(perfilReply));
  check("…luego la moneda, también con *igual*", /igual\* para dejar pesos mexicanos \(MXN\)/.test((await say(WEB, "igual"))!));
  check("*igual* en la moneda no avisa nada y pasa a la entrega", /Lo acuerdas/.test((await say(WEB, "igual"))!));
  await say(WEB, "5");
  await say(WEB, "saltar");
  check("Cambiar a 'a coordinar' guarda el perfil sin perder el giro", /Perfil actualizado/.test((await say(WEB, "1 semana"))!) &&
    store.getStore(web59.id)!.profile.fulfillment === "arrange" && store.getStore(web59.id)!.profile.businessLabel === "Diseño web" && store.getStore(web59.id)!.profile.prepMinutes === 10080);

  console.log("─── Mensajes entre la tienda y su cliente ───");
  const { enqueueOrderPaid } = await import("../notify.js");
  const relay = await import("../relay.js");
  const product59 = store.listProducts(web59.id)[0];
  const order59 = store.createOrder(web59.id, CLIENTE, [{ productId: product59.id, quantity: 1 }]).order;
  store.markOrderPaid(order59.id, `0xpaid59${order59.id}`);
  enqueueOrderPaid(order59.id);
  check("El aviso de pago a la tienda dice cómo escribirle al cliente para entregar", new RegExp(`Escríbele a tu cliente para entregarle:\\*\\n/mensaje ${order59.id}`).test(outbox(`order-paid:${order59.id}:merchant`)?.body ?? ""));
  check("El cliente lee que la tienda le escribirá y cómo responder", new RegExp(`acordar la entrega[\\s\\S]*/responder ${order59.id}`).test(outbox(`order-paid:${order59.id}:customer`)?.body ?? ""));
  const lastRelay = () => db.prepare("SELECT recipient, body FROM outbox WHERE dedupe_key LIKE 'relay:%' ORDER BY id DESC").get() as { recipient: string; body: string } | undefined;
  check("/mensaje sin texto → explica cómo", /Escríbelo así: \/mensaje <pedido>/.test(relay.storeMessage(WEB, `/mensaje ${order59.id}`)));
  check("La tienda le escribe a su cliente (el pedido en minúsculas también sirve)", /Le mandé tu mensaje/.test(relay.storeMessage(WEB, `/mensaje ${order59.id.toLowerCase()} Te comparto el link de tu página mañana`)) &&
    lastRelay()?.recipient === CLIENTE && /Estudio Web Richi\* sobre tu pedido[\s\S]*Te comparto el link[\s\S]*\/responder/.test(lastRelay()!.body));
  check("Alguien que no es de esa tienda no puede escribir", /No encuentro ese pedido en tus tiendas/.test(relay.storeMessage(PEPE, `/mensaje ${order59.id} hola`)));
  check("El cliente responde y le llega a la tienda", /Le mandé tu mensaje a \*Estudio Web Richi/.test(relay.customerReply(CLIENTE, `/responder ${order59.id} ¡Gracias!`)) &&
    lastRelay()?.recipient === WEB && /sobre el pedido[\s\S]*¡Gracias![\s\S]*\/mensaje/.test(lastRelay()!.body));
  check("Otro cliente no puede responder en un pedido ajeno", /No encuentro ese pedido entre los tuyos/.test(relay.customerReply("tg-61", `/responder ${order59.id} hola`)));
  check("Un mensaje demasiado largo → lo rechaza", /muy largo/.test(relay.storeMessage(WEB, `/mensaje ${order59.id} ${"x".repeat(1001)}`)));
  store.upsertCustomer("web-59", "Web");
  const unpaid59 = store.createOrder(web59.id, CLIENTE, [{ productId: product59.id, quantity: 1 }]).order;
  check("Un pedido sin pagar no abre mensajes (ni para la tienda ni para el cliente)",
    /todavía no está pagado/.test(relay.storeMessage(WEB, `/mensaje ${unpaid59.id} hola`)) && /todavía no está pagado/.test(relay.customerReply(CLIENTE, `/responder ${unpaid59.id} hola`)));
  const webOrder59 = store.createOrder(web59.id, "web-59", [{ productId: product59.id, quantity: 1 }]).order;
  store.markOrderPaid(webOrder59.id, `0xweb59${webOrder59.id}`);
  check("Cliente de la web: no hay chat para escribirle", /no tengo un chat/.test(relay.storeMessage(WEB, `/mensaje ${webOrder59.id} hola`)));
  for (let i = 0; i < relay.RELAY_PER_DAY; i++) db.prepare("INSERT INTO order_messages (order_id, sender) VALUES (?, 'store')").run(order59.id);
  check(`Más de ${relay.RELAY_PER_DAY} mensajes al día por pedido → pide esperar`, /Mañana puedes seguir/.test(relay.storeMessage(WEB, `/mensaje ${order59.id} otro`)));
  process.env.MERCHANT_ONBOARDING = "off";
  if (prevMax !== undefined) process.env.ONBOARDING_MAX_DRAFTS = prevMax;
}

console.log("─── Catálogo flexible (paso 60) ───");
{
  const { parseCatalogLines } = await import("../catalog-lines.js");
  const one = (text: string) => {
    const r = parseCatalogLines(text, 18.5);
    return r.ok ? r.items[0] : r.problems.join(" | ");
  };
  const hour = one("Asesoría, 600, horas | Videollamada de 60 min, con grabación");
  check("Unidad 'horas' + descripción con comas después de |", typeof hour === "object" && hour.unit === "pieza" && hour.unit_label === "hora" && hour.unlimited === true && hour.description === "Videollamada de 60 min, con grabación");
  const svc = one("Página web, 4500, servicio, sin límite");
  check("'sin límite' explícito", typeof svc === "object" && svc.unlimited === true && svc.stock === undefined);
  const box = one("Caja de regalo, 100, paquete");
  check("Un paquete es físico: sin existencias toma las de siempre (20)", typeof box === "object" && box.unit_label === "paquete" && !box.unlimited && box.stock === 20);
  const hours5 = one("Clase, 300, sesión, 5");
  check("Un servicio con existencias (cupo) usa ese número", typeof hours5 === "object" && hours5.unit_label === "sesión" && !hours5.unlimited && hours5.stock === 5);
  check("Existencias y 'sin límite' a la vez → error", /no las dos/.test(String(one("X, 10, sin límite, 5"))));
  check("Una unidad desconocida → dice cuáles valen", /servicio, hora, sesión/.test(String(one("Y, 10, docena"))));
  const kg = one("Arrachera, 380, kg, 10");
  check("Lo de siempre sigue igual (kg con existencias)", typeof kg === "object" && kg.unit === "kg" && kg.stock === 10000 && !kg.unit_label);

  const prevMax = process.env.ONBOARDING_MAX_DRAFTS;
  process.env.MERCHANT_ONBOARDING = "on";
  delete process.env.ONBOARDING_MAX_DRAFTS;
  process.env.MIN_ORDER_USDC = "0.5";
  const WEB = "tg-60";
  const shop = store.getStoreByOwner(WEB)!;
  if (shop.status !== "pending") { await say(WEB, "/vender"); await say(WEB, "/enviar acepto"); }
  await say(ADMIN, `/aprobar ${shop.id}`);
  check("(la tienda en línea queda publicada para probar)", store.getStore(shop.id)!.status === "published");
  const adminNotice = () => db.prepare("SELECT body FROM outbox WHERE recipient = ? AND dedupe_key LIKE 'catalog:%' ORDER BY id DESC").get(ADMIN) as { body: string } | undefined;
  const panel60 = (await say(WEB, "/vender"))!;
  check("El panel ofrece /agregar, /quitar y aclara que /productos reemplaza todo", /\/agregar — sumar productos/.test(panel60) && /\/quitar — quitar un producto/.test(panel60) && /\/productos — reemplazar tu catálogo completo/.test(panel60));
  const addPrompt = (await say(WEB, "/agregar"))!;
  check("/agregar explica que solo suma, las unidades, 'sin límite', la | y el mínimo", /que quieres sumar/.test(addPrompt) && /hora, sesión/.test(addPrompt) && /sin límite/.test(addPrompt) && /barra \|/.test(addPrompt) && /pedido mínimo es de \*0\.50 USDC/.test(addPrompt));
  const preview60 = (await say(WEB, "Asesoría, 600, hora | Videollamada de 60 min\nSticker, 5"))!;
  check("Vista previa: precio por hora, 'sin límite', descripción y que se suman", /Asesoría — 32\.43 USDC \/ hora .*· sin límite\n   Videollamada de 60 min/.test(preview60) && /Se suman a los que ya tienes/.test(preview60));
  check("…y avisa que el sticker cuesta menos que el pedido mínimo", /pedido mínimo es de 0\.50 USDC\. «Sticker» cuesta menos/.test(preview60));
  const saved60 = (await say(WEB, "sí"))!;
  const names = () => store.listProducts(shop.id).map((p) => p.name).sort();
  check("«sí» suma sin quitar lo que había", /2 nuevos y 0 actualizados\. Tus demás productos siguen igual/.test(saved60) && JSON.stringify(names()) === JSON.stringify(["Asesoría", "Landing page", "Sticker"]));
  const asesoria = store.listProducts(shop.id).find((p) => p.name === "Asesoría")!;
  check("Se guarda la unidad 'hora', sin límite y la descripción", asesoria.unit_label === "hora" && asesoria.unlimited === 1 && asesoria.description === "Videollamada de 60 min");
  check("Al admin le llega el aviso con lo nuevo (la tienda está publicada)", /Catálogo actualizado[\s\S]*Nuevos \(2\)[\s\S]*Asesoría — 32\.43 USDC \/ hora[\s\S]*\/baja/.test(adminNotice()?.body ?? ""));
  const { executeTool } = await import("../tools.js");
  const listed = JSON.parse(executeTool("catalog_list", {}, { storeId: shop.id, customerWaId: CLIENTE }).content) as Record<string, unknown>[];
  const a = listed.find((x) => x.name === "Asesoría")!;
  check("El agente ve la unidad 'hora', el precio por hora y 'sin límite'", a.unit_label === "hora" && a.price_per === "hora" && a.stock === "sin límite" && a.available === true);
  const big = store.createOrder(shop.id, CLIENTE, [{ productId: asesoria.id, quantity: 50 }]).order;
  check("Un servicio sin límite acepta cantidades grandes", big.total_atomic === asesoria.price_atomic * 50);

  check("/quitar solo lista los productos", /Tus productos:[\s\S]*Sticker/.test((await say(WEB, "/quitar"))!));
  check("/quitar con algo que no existe → lo dice", /No encuentro «Taza»/.test((await say(WEB, "/quitar Taza"))!));
  check("/quitar por el principio del nombre quita ese producto", /Quité «Sticker»/.test((await say(WEB, "/quitar stick"))!) && !names().includes("Sticker"));
  check("…y el admin recibe 'Quitados (1)'", /Quitados \(1\):\n• Sticker/.test(adminNotice()?.body ?? ""));

  const replacePrompt = (await say(WEB, "/productos"))!;
  check("/productos avisa que reemplaza todo y sugiere /agregar", /reemplaza todo tu catálogo/.test(replacePrompt) && /\/agregar/.test(replacePrompt));
  check("La vista previa repite que lo demás se quita", /lo que no esté en esta lista se quita/.test((await say(WEB, "Asesoría, 650, hora"))!));
  const replaced = (await say(WEB, "sí"))!;
  check("Reemplazar: 1 actualizado y 1 quitado", /0 nuevos, 1 actualizados, 1 quitados/.test(replaced) && JSON.stringify(names()) === JSON.stringify(["Asesoría"]));
  check("El admin ve el cambio de precio (antes → después) y lo quitado", /Precios \(1\):\n• Asesoría: 32\.43 → 35\.14 USDC[\s\S]*Quitados \(1\):\n• Landing page/.test(adminNotice()?.body ?? ""));
  check("No deja una tienda publicada sin productos con /quitar", /único producto/.test((await say(WEB, "/quitar Asesoría"))!) && names().length === 1);
  await say(WEB, "/salir");

  const blank = "tg-62";
  store.upsertCustomer(blank, "Sin giro");
  store.createStore({ id: "sin-giro", name: "Sin giro", merchant: WALLET, status: "draft", owner: blank });
  await say(blank, "/vender");
  check("/perfil en una tienda sin giro dice 'no tiene un giro definido' (no «negocio»)", /no tiene un giro definido/.test((await say(blank, "/perfil"))!));
  delete process.env.MIN_ORDER_USDC;
  process.env.MERCHANT_ONBOARDING = "off";
  if (prevMax !== undefined) process.env.ONBOARDING_MAX_DRAFTS = prevMax;
}

console.log("─── Moneda por tienda (paso 61) ───");
{
  const prevMax = process.env.ONBOARDING_MAX_DRAFTS;
  process.env.MERCHANT_ONBOARDING = "on";
  delete process.env.ONBOARDING_MAX_DRAFTS;
  process.env.FX_RATES = "COP:4000,ARS:1450";
  const CO = "tg-61";
  store.upsertCustomer(CO, "Tienda Bogotá");
  await say(CO, "/vender");
  await say(CO, "Café Bogotá");
  const ask = (await say(CO, "1"))!;
  check("Con FX_RATES, ofrece las monedas que tienen tipo de cambio (en orden)", /1\. pesos mexicanos \(MXN\)\n2\. pesos argentinos \(ARS\)\n3\. pesos colombianos \(COP\)\n4\. dólares \(USD\)/.test(ask) && !/BRL|VES|PEN/.test(ask));
  check("Una moneda sin tipo de cambio (BRL) no se puede elegir", /número del 1 al 4/.test((await say(CO, "BRL"))!));
  check("Por código (COP) → pasa a la entrega", /Pasan a recogerlo/.test((await say(CO, "cop"))!));
  await say(CO, "1");
  await say(CO, "Calle 10 # 5-20, Bogotá");
  await say(CO, "saltar");
  const walletAsk = (await say(CO, "15 min"))!;
  await sign(privateKeyToAccount(generatePrivateKey()), tokenIn(walletAsk));
  check("Pide los productos con el precio en pesos colombianos", /precio en pesos colombianos/.test(outbox("wallet-ok:")?.body ?? ""));
  const preview = (await say(CO, "Tinto, 6000\nBandeja, 32000, pieza, 5"))!;
  check("Vista previa: 6000 COP → 1.50 USDC, con el aproximado en COP de vuelta", /Tinto — 1\.50 USDC \(≈ 6,000 COP\)/.test(preview) && /Bandeja — 8(\.00)? USDC \(≈ 32,000 COP\)/.test(preview));
  await say(CO, "sí");
  const co = store.getStoreByOwner(CO)!;
  check("La tienda guarda COP y los precios en USDC", co.profile.currency === "COP" && store.listProducts(co.id).find((p) => p.name === "Tinto")?.price_atomic === 1_500_000);
  const panel = (await say(CO, "/vender"))!;
  check("El panel muestra la moneda y su tipo de cambio", /Moneda: pesos colombianos \(COP\) · 1 USDC ≈ 4,000 COP/.test(panel));
  const { executeTool } = await import("../tools.js");
  const listed = JSON.parse(executeTool("catalog_list", {}, { storeId: co.id, customerWaId: CLIENTE }).content) as Record<string, unknown>[];
  check("El agente ve el precio en USDC y el aproximado local", listed.some((x) => x.name === "Tinto" && x.price_usdc === "1.50" && x.price_local === "≈ 6,000 COP"));
  await say(CO, "/perfil");
  await say(CO, "igual");
  const changed = (await say(CO, "1"))!;
  check("Cambiar la moneda avisa que los precios guardados no cambian", /tus precios nuevos van en pesos mexicanos/.test(changed) && /no cambian de precio/.test(changed));
  await say(CO, "1");
  await say(CO, "Calle 10 # 5-20, Bogotá");
  await say(CO, "saltar");
  await say(CO, "15 min");
  check("…y se guarda MXN sin tocar los precios en USDC", store.getStore(co.id)!.profile.currency === "MXN" && store.listProducts(co.id).find((p) => p.name === "Tinto")?.price_atomic === 1_500_000);
  delete process.env.FX_RATES;
  await say(CO, "/salir");
  process.env.MERCHANT_ONBOARDING = "off";
  if (prevMax !== undefined) process.env.ONBOARDING_MAX_DRAFTS = prevMax;
}

console.log("─── /status para el monitor ───");
{
  const status = await import("../status.js");
  status.noteDistributorRun(new Date("2026-11-30T10:00:00Z"));
  status.noteDistributorError("0xabc: The request took too long.\nstack…", new Date("2026-11-30T10:05:00Z"));
  db.prepare("INSERT INTO outbox (dedupe_key, recipient, body, status) VALUES ('status:fail', 'tg-9', 'x', 'failed')").run();
  const s = status.kanjoStatus({ network: "avalanche", chainId: 43114, operator: "0x9953e42a0bB322756017EE66AdfefA7315Da9a4a" });
  const published = (db.prepare("SELECT COUNT(*) AS n FROM stores WHERE status = 'published'").get() as { n: number }).n;
  check("Lista solo las tiendas publicadas, con su wallet", s.stores.length === Number(published) && s.stores.every((t) => /^0x[0-9a-fA-F]{40}$/.test(t.merchant)));
  check("Red, chainId y operador", s.network === "avalanche" && s.chainId === 43114 && s.operator.startsWith("0x9953"));
  check("Cuenta avisos pendientes y fallidos del último día", s.outbox.failed24h >= 1 && typeof s.outbox.pending === "number");
  check("Salud del repartidor: última revisión y último error en una línea", s.distributor.lastRunAt === "2026-11-30T10:00:00.000Z" && s.distributor.lastError?.message === "0xabc: The request took too long.");
  const prevFx = { rates: process.env.FX_RATES, date: process.env.FX_RATES_DATE };
  process.env.FX_RATES = "MXN:19.67";
  process.env.FX_RATES_DATE = new Date().toISOString().slice(0, 10);
  const fresh = status.kanjoStatus({ network: "avalanche", chainId: 43114, operator: "0x9953e42a0bB322756017EE66AdfefA7315Da9a4a" }).fx;
  process.env.FX_RATES_DATE = new Date(Date.now() - 9 * 86_400_000).toISOString().slice(0, 10);
  const old = status.kanjoStatus({ network: "avalanche", chainId: 43114, operator: "0x9953e42a0bB322756017EE66AdfefA7315Da9a4a" }).fx;
  check("fx: con la tabla al día, nada viejo ni faltante (tiendas viejas cuentan como MXN)", fresh.inUse.includes("MXN") && fresh.stale.length === 0 && fresh.missing.length === 0);
  check("fx: con la tabla de hace 9 días, MXN sale como vieja", old.stale.includes("MXN"));
  process.env.FX_RATES = prevFx.rates ?? "";
  if (prevFx.date === undefined) delete process.env.FX_RATES_DATE; else process.env.FX_RATES_DATE = prevFx.date;
  if (prevFx.rates === undefined) delete process.env.FX_RATES;
  const json = JSON.stringify(s);
  check("No expone ids de Telegram, nombres ni textos de avisos", !/tg-\d|Persona|"body"/.test(json));
}

console.log("─── Ticket mínimo ───");
{
  const pid = (db.prepare("SELECT id FROM products WHERE store_id = 'cafe-kanjo' LIMIT 1").get() as { id: number } | undefined)?.id
    ?? Number(db.prepare("INSERT INTO products (store_id, name, description, price_atomic, stock) VALUES ('cafe-kanjo', 'Café', '', 20000, 100)").run().lastInsertRowid);
  db.prepare("UPDATE products SET price_atomic = 20000, stock = 100, unit = 'pieza' WHERE id = ?").run(pid);
  store.upsertCustomer("tg-70", "Cliente");
  const orderFor = (qty: number) => store.createOrder("cafe-kanjo", "tg-70", [{ productId: pid, quantity: qty }]);
  const tryOrder = (qty: number) => { try { return orderFor(qty).order; } catch (error) { return (error as Error).message; } };
  delete process.env.MIN_ORDER_USDC;
  process.env.NETWORK = "avalancheFuji";
  { const r = tryOrder(1); check("En Fuji no hay mínimo por defecto (la demo cobra centavos)", store.minOrderAtomic() === 0 && typeof r === "object"); }
  process.env.NETWORK = "avalanche";
  check("En mainnet el mínimo por defecto es 0.50 USDC", store.minOrderAtomic() === 500_000);
  const ordersBefore = (db.prepare("SELECT COUNT(*) AS n FROM orders").get() as { n: number }).n;
  const below = tryOrder(1);
  check("Un pedido de 0.02 USDC en mainnet → se rechaza y dice el mínimo", typeof below === "string" && /mínimo es de 0\.50 USDC y este suma 0\.02 USDC/.test(below));
  check("…y no crea el pedido", (db.prepare("SELECT COUNT(*) AS n FROM orders").get() as { n: number }).n === ordersBefore);
  check("Un pedido de 0.50 USDC exactos → pasa", typeof tryOrder(25) === "object");
  process.env.MIN_ORDER_USDC = "0";
  check("MIN_ORDER_USDC=0 lo apaga también en mainnet", store.minOrderAtomic() === 0 && typeof tryOrder(1) === "object");
  process.env.MIN_ORDER_USDC = "1.25";
  check("MIN_ORDER_USDC=1.25 → 1.25 USDC", store.minOrderAtomic() === 1_250_000);
  delete process.env.MIN_ORDER_USDC;
  process.env.NETWORK = "avalancheFuji";
}

console.log("─── /feedback ───");
{
  const { recordFeedback, FEEDBACK_PER_DAY } = await import("../feedback.js");
  check("/feedback sin texto → explica cómo mandarlo", /\/feedback lo que te gustó/.test(recordFeedback(CLIENTE, "  ")));
  check("Un comentario muy largo → pide acortarlo", /muy largo/.test(recordFeedback(CLIENTE, "x".repeat(1001))));
  const thanks = recordFeedback(CLIENTE, "Me gustó pagar desde el chat");
  const notice = db.prepare("SELECT recipient, body FROM outbox WHERE dedupe_key LIKE 'feedback:%' ORDER BY id DESC").get() as { recipient: string; body: string } | undefined;
  check("Un comentario → gracias y le llega al admin con quién lo mandó", /Gracias/.test(thanks) && notice?.recipient === ADMIN && /Comentario.*tg-3[\s\S]*Me gustó pagar desde el chat/.test(notice.body));
  const before = (db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE dedupe_key LIKE 'feedback:%'").get() as { n: number }).n;
  recordFeedback(ADMIN, "nota del admin");
  check("El admin puede dejar notas, pero no se avisa a sí mismo", (db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE dedupe_key LIKE 'feedback:%'").get() as { n: number }).n === before);
  for (let i = 1; i < FEEDBACK_PER_DAY; i++) recordFeedback(CLIENTE, `idea ${i}`);
  check(`Más de ${FEEDBACK_PER_DAY} al día → se agradece y se pide esperar`, /Mañana puedes mandar más/.test(recordFeedback(CLIENTE, "otra más")));
  const { forgetCustomer } = await import("../retention.js");
  forgetCustomer(CLIENTE);
  check("/olvidarme quita el id del cliente y conserva los comentarios", (db.prepare("SELECT COUNT(*) AS n FROM feedback WHERE customer_id = ?").get(CLIENTE) as { n: number }).n === 0 && (db.prepare("SELECT COUNT(*) AS n FROM feedback WHERE customer_id IS NULL").get() as { n: number }).n === FEEDBACK_PER_DAY);
}

db.close();
cleanup();
console.log(failures === 0 ? "\n✅ Todas las pruebas pasaron" : `\n❌ ${failures} prueba(s) fallaron`);
process.exit(failures === 0 ? 0 : 1);
