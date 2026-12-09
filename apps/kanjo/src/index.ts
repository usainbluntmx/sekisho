import "./env.js";
import { installLogRedaction } from "./log-redact.js";
installLogRedaction(); // al arrancar: la URL de la RPC propia lleva la llave del proveedor y nunca debe salir en los logs
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { isValidSignature, parseIncomingMessages, sendText, type IncomingMessage } from "./whatsapp.js";
import { handleMessage } from "./bot.js";
import { registerCheckout } from "./checkout.js";
import { registerWalletRoutes } from "./wallet-routes.js";
import { applyRetention } from "./retention.js";
import { oneLine } from "./errors.js";
import {
  enqueue,
  getInboxText,
  setInboxText,
  markDone,
  markFailed,
  markStarted,
  pruneInbox,
  recoverPendingMessages,
  saveIncoming,
} from "./inbox.js";
import { startDistributionScheduler } from "./distributor.js";
import { NETWORK, RPC_URL } from "./network.js";
import { facilitator, operator, sekisho } from "./payments/usdc-sekisho.js";
import { checkRpcChain, chainName } from "./rpc-guard.js";
import { kanjoStatus } from "./status.js";
import { startRpcHealthCheck } from "./rpc-health.js";
import { registerMcp, MCP_PATH } from "./mcp.js";
import { startOutboxWorker } from "./outbox.js";
import { expireStaleDrafts, notifyTermsUpdate, onboardingEnabled, skipsChatLimit } from "./onboarding.js";
import { expireOrders, listStores, orderTtlMinutes } from "./store.js";
import { isSettling, settlementsInFlight } from "./settlement-guard.js";
import { reconcileRecordedPayments } from "./order-payment.js";
import { startBackupScheduler } from "./backup.js";
import { db } from "./db.js";
import { devChatSender, recoverPaidNotifications } from "./notify.js";
import { canonicalPaths, limitBody, pageSecurityHeaders, rateLimit, safeEqual, SIGNING_PAGE_CSP, VOICE_PAGE_CSP } from "./security.js";
import { sendWhatsAppVoiceNote, downloadWhatsAppMedia, transcribeAudio, whatsappVoiceEnabled } from "./voice.js";
import { shouldReplyWithVoice, spokenText } from "./voice-text.js";
import { registerVoiceWeb, VOICE_API_PATH } from "./voice-web.js";
import {
  createChatLimiter,
  downloadTelegramFile,
  isTelegramCustomer,
  logShape,
  registerTelegramWebhook,
  sendTelegramText,
  setupTelegramCommands,
  TELEGRAM_PATH,
} from "./telegram.js";

const PORT = Number(process.env.PORT ?? 3000);
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN ?? "";
const DEV_CHAT_TOKEN = process.env.DEV_CHAT_TOKEN ?? "";

// Red de seguridad: una promesa rechazada sin manejar se registra en lugar de tumbar el proceso
process.on("unhandledRejection", (reason) => {
  console.error("[kanjo] Promesa rechazada sin manejar:", reason);
});

const app = new Hono();

// Apagado ordenado (paso 67): al recibir SIGTERM ya no se aceptan cobros nuevos
let shuttingDown = false;

// Durante el apagado: ningún cobro nuevo empieza (los que ya están en curso terminan)
app.use("*", async (c, next) => {
  if (shuttingDown && (c.req.path === "/api/pay" || c.req.path === MCP_PATH)) {
    c.header("retry-after", "10");
    return c.json({ error: "Kanjō se está reiniciando. Intenta de nuevo en unos segundos." }, 503);
  }
  await next();
});

// Antes que todo: rutas no canónicas → 404 (x402 normaliza la ruta de cobro y Hono no; ver security.ts)
app.use("*", canonicalPaths(["/api/pay", MCP_PATH, VOICE_API_PATH, TELEGRAM_PATH]));

// Ningún body por encima de 64 KB llega a parsearse (protege JSON.parse y validaciones con zod).
// La excepción es el audio del canal de voz web, que tiene su propio límite.
app.use("*", (c, next) => (c.req.path === VOICE_API_PATH ? next() : limitBody(c, next)));

app.get("/", (c) => c.json({ service: "Kanjō", status: "ok" }));

// Estado público para el monitor de ops (red, operador, tiendas publicadas, avisos y repartidor)
app.get("/status", (c) => {
  c.header("cache-control", "no-store");
  return c.json(kanjoStatus({ network: NETWORK, chainId: sekisho.config.chain.id, operator: operator.address }));
});

// Archivos estáticos (bundle del checkout)
app.use("/public/*", serveStatic({ root: "./" }));

// Cabeceras de seguridad en las páginas HTML (pago, firma de wallet y voz)
app.use("/pay/*", pageSecurityHeaders(SIGNING_PAGE_CSP));
app.use("/wallet/*", pageSecurityHeaders(SIGNING_PAGE_CSP));
app.use("/voice", pageSecurityHeaders(VOICE_PAGE_CSP));

// Límites por IP (se registran antes que las rutas que protegen)
app.use("/pay/*", rateLimit({ max: 60, windowMs: 60_000 }));
app.use("/api/pay", rateLimit({ max: 30, windowMs: 60_000 }));
app.use("/dev/chat", rateLimit({ max: 20, windowMs: 60_000 }));

// Checkout web + cobro x402
registerCheckout(app);

// Firma de la wallet del comerciante (alta y cambio de wallet): /wallet/<token>
registerWalletRoutes(app, rateLimit({ max: 30, windowMs: 60_000 }));

// Canal de voz web (VOICE_WEB=on)
registerVoiceWeb(app);

// Canal MCP para agentes de IA (MCP_CHANNEL=on): menú, pedido y pago x402
const MCP_ON = process.env.MCP_CHANNEL === "on";
if (MCP_ON) {
  await registerMcp(
    app,
    {
      facilitator,
      network: `eip155:${sekisho.config.chain.id}`,
      maxPendingOrders: Number(process.env.MCP_MAX_PENDING ?? 20),
      maxPendingPerClient: Number(process.env.MCP_MAX_PENDING_PER_CLIENT ?? 3),
    },
    rateLimit({ max: Number(process.env.MCP_PER_MINUTE ?? 60), windowMs: 60_000 })
  );
}

// Verificación del webhook (Meta envía un GET al guardar la URL)
app.get("/webhook", (c) => {
  const mode = c.req.query("hub.mode");
  const token = c.req.query("hub.verify_token");
  const challenge = c.req.query("hub.challenge");

  if (mode === "subscribe" && VERIFY_TOKEN && token && safeEqual(token, VERIFY_TOKEN) && challenge) {
    console.log("[webhook] Verificado por Meta");
    return c.text(challenge, 200);
  }
  return c.text("Forbidden", 403);
});

/** Texto del mensaje: el propio, o la transcripción del audio (guardada para no repetirla al reintentar). */
async function textFor(msg: IncomingMessage): Promise<string | undefined> {
  if (msg.text) return msg.text;
  if (!msg.audioId) return undefined;

  const cached = getInboxText(msg.id);
  if (cached) return cached;
  if (!process.env.ELEVENLABS_API_KEY) return undefined;

  try {
    const { bytes, mime } = isTelegramCustomer(msg.from)
      ? await downloadTelegramFile(msg.audioId)
      : await downloadWhatsAppMedia(msg.audioId);
    const transcript = await transcribeAudio(bytes, mime || msg.audioMime || "audio/ogg");
    if (transcript) setInboxText(msg.id, transcript);
    return transcript ?? undefined;
  } catch (error) {
    console.error(`[voice] No se pudo transcribir ${msg.id}:`, (error as Error).message);
    return undefined;
  }
}

/** Respuesta por WhatsApp: nota de voz si el cliente habló y no hay link; si falla, texto. En Telegram, texto. */
async function sendReply(to: string, text: string, opts?: { voice?: boolean }): Promise<void> {
  if (isTelegramCustomer(to)) return sendTelegramText(to, text);
  const maxChars = Number(process.env.VOICE_MAX_CHARS ?? 600);
  if (shouldReplyWithVoice({ enabled: whatsappVoiceEnabled(), inboundType: opts?.voice ? "audio" : "text", text, maxChars })) {
    try {
      await sendWhatsAppVoiceNote(to, spokenText(text, maxChars));
      return;
    } catch (error) {
      console.warn(`[voice] Falló la nota de voz, se manda texto: ${(error as Error).message}`);
    }
  }
  await sendText(to, text);
}

/** Procesa un mensaje del buzón en la cola de su cliente y registra el resultado. */
function processIncoming(msg: IncomingMessage): void {
  enqueue(msg.from, async () => {
    markStarted(msg.id);
    const text = await textFor(msg);
    await handleMessage({ ...msg, text }, sendReply);
  })
    .then(() => markDone(msg.id))
    .catch((error) => {
      console.error(`[webhook] Error procesando ${msg.id}:`, error);
      markFailed(msg.id, error);
    });
}

// Límite por persona en WhatsApp (paso 68), igual que en Telegram: cada mensaje puede llamar al agente
const whatsappLimiter = createChatLimiter({
  max: Number(process.env.WHATSAPP_MAX_MESSAGES ?? 20),
  windowMs: Number(process.env.WHATSAPP_WINDOW_MINUTES ?? 10) * 60_000,
});
const whatsappExemptLimiter = createChatLimiter({ max: 100, windowMs: 10 * 60_000 });

// Mensajes entrantes de WhatsApp: responder 200 de inmediato y procesar en segundo plano
app.post("/webhook", async (c) => {
  const rawBody = await c.req.text();

  if (!isValidSignature(rawBody, c.req.header("x-hub-signature-256"))) {
    console.warn("[webhook] Firma inválida, ignorado");
    return c.text("Invalid signature", 401);
  }

  let messages: ReturnType<typeof parseIncomingMessages>;
  try {
    messages = parseIncomingMessages(JSON.parse(rawBody));
  } catch {
    return c.text("Bad Request", 400);
  }

  for (const msg of messages) {
    // Se guarda en disco antes del 200: si el proceso muere, se recupera al arrancar.
    // Si guardar falla, el handler responde 500 y Meta reintenta.
    if (!saveIncoming(msg)) {
      console.log(`[webhook] Duplicado ignorado: ${msg.id}`);
      continue;
    }

    const limit = skipsChatLimit(msg.from, msg.text, msg.type) ? whatsappExemptLimiter.allow(msg.from) : whatsappLimiter.allow(msg.from);
    if (!limit.ok) {
      markDone(msg.id); // no se atiende, y no debe recuperarse al reiniciar
      if (limit.warn) sendText(msg.from, "Vas muy rápido 🙂 Espera unos minutos y me vuelves a escribir.").catch(() => {});
      continue;
    }
    // Sin nombre ni texto: los logs no tienen la retención de la base
    console.log(`[webhook] ${msg.from}: ${logShape(msg)}`);
    processIncoming(msg);
  }

  return c.text("OK", 200);
});

// Canal de Telegram (TELEGRAM_CHANNEL=on): un solo bot para todas las tiendas, link por tienda
const TELEGRAM_ON = process.env.TELEGRAM_CHANNEL === "on";
if (TELEGRAM_ON) {
  app.use(TELEGRAM_PATH, rateLimit({ max: 300, windowMs: 60_000 }));
  registerTelegramWebhook(app, {
    secret: process.env.TELEGRAM_WEBHOOK_SECRET ?? "",
    save: saveIncoming,
    process: processIncoming,
    discard: (msg) => markDone(msg.id),
    exempt: (msg) => skipsChatLimit(msg.from, msg.text, msg.type),
    notifyLimited: (to) => {
      sendTelegramText(to, "Vas muy rápido 🙂 Espera unos minutos y me vuelves a escribir.").catch(() => {});
    },
    perUser: {
      max: Number(process.env.TELEGRAM_MAX_MESSAGES ?? 20),
      windowMs: Number(process.env.TELEGRAM_WINDOW_MINUTES ?? 10) * 60_000,
    },
  });
}

// Chat de prueba por HTTP (solo si DEV_CHAT_TOKEN está definido)
if (DEV_CHAT_TOKEN) {
  app.post("/dev/chat", async (c) => {
    if (!safeEqual(c.req.header("x-dev-token") ?? "", DEV_CHAT_TOKEN)) return c.text("Forbidden", 403);

    const body = await c.req.json<{ from?: string; name?: string; text?: string }>();
    if (!body.text) return c.json({ error: "Falta el campo text" }, 400);

    // Siempre "dev-…": nunca se puede hacer pasar por el admin ni por un cliente real
    const from = devChatSender(body.from);
    const replies: string[] = [];

    // Misma cola por cliente que el webhook: mensajes en orden
    await enqueue(from, () =>
      handleMessage(
        { from, name: body.name ?? "Tester", type: "text", text: body.text },
        async (_to, reply) => {
          replies.push(reply);
        }
      )
    );
    return c.json({ replies });
  });
  console.log("[kanjo] /dev/chat habilitado");
}

// Limpieza diaria del buzón (mensajes ya resueltos)
pruneInbox();
setInterval(() => pruneInbox(), 24 * 60 * 60 * 1000).unref();

// Retención de datos: borra cada día lo que ya no sirve (conversaciones viejas, previews, pedidos cancelados…)
function sweepOldData(): void {
  try {
    const r = applyRetention();
    const total = Object.values(r).reduce((a, b) => a + b, 0);
    if (total) {
      console.log(
        `[retención] Borrados: ${r.conversations} mensajes de conversación, ${r.catalogPreviews} vistas previas, ` +
          `${r.cancelledOrders} pedidos cancelados, ${r.notices} avisos, ${r.walletLinks} links de wallet, ` +
          `${r.feedback} comentarios, ${r.oldOrders} pedidos de más de 5 años y ${r.inactiveCustomers} clientes inactivos`
      );
    }
  } catch (error) {
    console.error("[retención] No se pudo limpiar:", oneLine(error));
  }
}
sweepOldData();
setInterval(sweepOldData, 24 * 60 * 60 * 1000).unref();

// Limpieza diaria de borradores de tiendas abandonados (libera el cupo de altas)
function sweepStaleDrafts(): void {
  try {
    const removed = expireStaleDrafts();
    if (removed.length) console.log(`[alta] ${removed.length} borrador(es) sin actividad borrado(s): ${removed.join(", ")}`);
  } catch (error) {
    console.error("[alta] No se pudieron limpiar los borradores:", error);
  }
}
sweepStaleDrafts();

// Paso 70: los dueños con términos de una versión anterior reciben un aviso (una sola vez por versión)
if (onboardingEnabled()) {
  try {
    const sent = notifyTermsUpdate();
    if (sent) console.log(`[alta] Aviso de términos nuevos para ${sent} tienda(s)`);
  } catch (error) {
    console.error("[alta] No se pudo avisar de los términos nuevos:", error);
  }
}
setInterval(sweepStaleDrafts, 24 * 60 * 60 * 1000).unref();

// Buzón: reprocesar los mensajes que quedaron pendientes si el proceso se detuvo
const pendingMessages = recoverPendingMessages();
if (pendingMessages.length > 0) {
  console.log(`[webhook] ${pendingMessages.length} mensaje(s) pendiente(s) recuperado(s) del buzón`);
}
for (const msg of pendingMessages) processIncoming(msg);

// Avisos: recuperar los que no alcanzaron a encolarse y arrancar la bandeja de salida
const recovered = recoverPaidNotifications();
if (recovered > 0) console.log(`[outbox] ${recovered} aviso(s) recuperado(s) de pedidos pagados recientes`);
startOutboxWorker();

// Red y contratos con los que arranca (visible en los logs de Dokploy)
console.log(
  `[kanjo] Red: ${NETWORK} (eip155:${sekisho.config.chain.id}) · factory ${sekisho.config.factory} · operador ${operator.address}`
);
if (NETWORK === "avalanche") console.warn("[kanjo] MAINNET: los pagos usan USDC real.");

// Guarda de red: la RPC debe ser de la red de NETWORK, o los pagos se liquidarían en la red equivocada
const rpc = await checkRpcChain(() => sekisho.publicClient.getChainId(), sekisho.config.chain.id);
if (rpc.status === "mismatch") {
  console.error(
    `[kanjo] La RPC es de ${chainName(rpc.actual)}, pero NETWORK=${NETWORK} espera ${chainName(sekisho.config.chain.id)}. ` +
      (NETWORK === "avalanche" ? "Revisa AVALANCHE_RPC_URL." : "Revisa AVALANCHE_RPC_URL y AVALANCHE_FUJI_RPC_URL (en Fuji, AVALANCHE_RPC_URL debe ser de Fuji o ir vacía).") +
      " Kanjō no arranca."
  );
  process.exit(1);
}
if (rpc.status === "unreachable") console.warn(`[kanjo] No pude comprobar la red de la RPC (${rpc.error}); sigo y lo verá el monitor.`);
else console.log(`[kanjo] RPC verificada: ${chainName(rpc.actual)}`);

// Reparto por lotes de los vaults
startDistributionScheduler();

// Pedidos sin pagar: vencen a los ORDER_TTL_MINUTES (los que tienen un pago en curso se respetan)
function sweepExpiredOrders(): void {
  try {
    const expired = expireOrders(isSettling);
    if (expired.length) console.log(`[pedidos] ${expired.length} pedido(s) vencieron sin pagarse: ${expired.join(", ")}`);
  } catch (error) {
    console.error("[pedidos] No se pudieron vencer los pedidos:", error);
  }
}
sweepExpiredOrders();
setInterval(sweepExpiredOrders, 60_000).unref();

// Conciliación (paso 67): un cobro registrado cuyo pedido no quedó pagado se marca pagado y avisa
function reconcile(): void {
  try {
    const { fixed, pending } = reconcileRecordedPayments();
    if (fixed.length) console.log(`[pago] Conciliación: ${fixed.length} pedido(s) quedaron pagados: ${fixed.join(", ")}`);
    if (pending) console.warn(`[pago] Conciliación: ${pending} cobro(s) registrado(s) siguen sin aplicarse a su pedido`);
  } catch (error) {
    console.error("[pago] No se pudo correr la conciliación:", error);
  }
}
reconcile();
setInterval(reconcile, 5 * 60_000).unref();

// Respaldo diario de la base (BACKUP=off lo apaga)
startBackupScheduler();

// Salud de la RPC propia: si falla, se sigue con las públicas, pero /status y el monitor lo avisan
startRpcHealthCheck(RPC_URL);
console.log(`[pedidos] Los pedidos sin pagar vencen a los ${orderTtlMinutes()} min`);

const server = serve({ fetch: app.fetch, port: PORT });
console.log(`[kanjo] Servidor en http://localhost:${PORT}`);

/**
 * Apagado ordenado: Docker manda SIGTERM y, si el proceso no termina, SIGKILL a los 10 s. Node corre
 * como proceso 1 del contenedor, donde SIGTERM no hace nada sin un manejador: sin esto, un redeploy
 * mataba el proceso a medio cobro. Ahora deja de aceptar cobros, espera hasta 8 s a que terminen las
 * liquidaciones en curso (y su registro), cierra la base (el WAL queda escrito) y sale.
 */
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[kanjo] ${signal}: dejo de aceptar cobros y espero los que están en curso`);
  server.close();
  const deadline = Date.now() + 8_000;
  while (settlementsInFlight() > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  const left = settlementsInFlight();
  if (left > 0) console.warn(`[kanjo] Salgo con ${left} liquidación(es) sin terminar; si alcanzaron a registrarse, la conciliación los aplica al arrancar`);
  try {
    db.close();
  } catch (error) {
    console.error("[kanjo] No se pudo cerrar la base:", error);
  }
  console.log("[kanjo] Apagado");
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
if (TELEGRAM_ON) {
  console.log(`[kanjo] Canal Telegram: ${process.env.PUBLIC_BASE_URL ?? ""}${TELEGRAM_PATH} (configúralo con telegram:setup)`);
  // Menús de comandos al arrancar: el general, el del admin y el de cada dueño (sin tener que correr telegram:setup)
  const owners = listStores().flatMap((s) => (s.owner ? [s.owner] : []));
  setupTelegramCommands(process.env.KANJO_ADMIN_ID, owners)
    .then((r) => console.log(`[kanjo] Menús de Telegram: general${r.admin ? ", admin" : ""} y ${r.owners - r.failed} de ${r.owners} dueño(s)`))
    .catch((error) => console.warn(`[kanjo] No pude registrar los menús de Telegram: ${oneLine(error)}`));
}
if (MCP_ON) console.log(`[kanjo] Canal MCP: ${process.env.PUBLIC_BASE_URL ?? ""}${MCP_PATH} (stores, menu, place_order, order_status, pay_order)`);