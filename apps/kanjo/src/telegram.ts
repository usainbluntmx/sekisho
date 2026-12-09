/**
 * Canal de Telegram: un solo bot para todas las tiendas.
 * Cada tienda comparte su link t.me/<bot>?start=<tienda>; al abrirlo, Telegram manda "/start <tienda>"
 * y el cliente queda con esa tienda (mismo mecanismo que /tienda en WhatsApp).
 *
 * Los clientes de Telegram se guardan como "tg-<chat_id>": así el buzón, la memoria,
 * los pedidos y la bandeja de avisos funcionan igual que con WhatsApp.
 */
import type { Hono } from "hono";
import type { IncomingMessage } from "./whatsapp.js";
import { safeEqual } from "./security.js";

const API = "https://api.telegram.org";
const token = () => process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "";

export const TELEGRAM_PATH = "/telegram/webhook";
export const TELEGRAM_PREFIX = "tg-";
/**
 * Tope de un mensaje entrante: el mismo que Telegram (4096). No se corta antes porque el alta
 * de comerciantes recibe catálogos de hasta 100 renglones; el tope de lo que llega al agente
 * vive en bot.ts (AGENT_MAX_TEXT).
 */
export const MAX_TEXT = 4096;

export function isTelegramCustomer(id: string): boolean {
  return id.startsWith(TELEGRAM_PREFIX);
}

export function telegramConfigured(): boolean {
  return /^\d+:[\w-]{30,}$/.test(token());
}

/** chat_id de Telegram a partir del id de cliente ("tg-123" → "123"). */
function chatIdOf(customerId: string): string {
  return customerId.slice(TELEGRAM_PREFIX.length);
}

/**
 * Convierte un update de Telegram en un mensaje del buzón, o null si no se atiende:
 * solo chats privados, de personas (no bots), con texto o nota de voz. Las ediciones se ignoran.
 */
export function parseTelegramUpdate(update: any): IncomingMessage | null {
  const m = update?.message;
  if (!m || typeof update.update_id !== "number") return null;
  if (m.chat?.type !== "private" || m.from?.is_bot) return null;

  const base = {
    from: `${TELEGRAM_PREFIX}${m.chat.id}`,
    name: [m.from?.first_name, m.from?.last_name].filter(Boolean).join(" ").slice(0, 80),
    id: `${TELEGRAM_PREFIX}u${update.update_id}`,
  };
  if (typeof m.text === "string") return { ...base, type: "text", text: m.text.slice(0, MAX_TEXT) };
  const audio = m.voice ?? m.audio;
  if (audio?.file_id) return { ...base, type: "audio", audioId: String(audio.file_id), audioMime: audio.mime_type ?? "audio/ogg" };
  return { ...base, type: m.photo ? "image" : "other" };
}

/**
 * El formato del agente es el de WhatsApp (*negritas*). Telegram con HTML es lo más seguro:
 * se escapa todo y solo se convierten las negritas. Un link con "_" o "*" nunca rompe el mensaje.
 */
export function toTelegramHtml(text: string): string {
  const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return escaped.replace(/(^|[\s(¡¿])\*([^*\n]+)\*(?=$|[\s.,;:!?)])/g, "$1<b>$2</b>");
}

async function call(method: string, body: unknown): Promise<any> {
  const res = await fetch(`${API}/bot${token()}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => null)) as { ok?: boolean; result?: unknown; description?: string } | null;
  if (!res.ok || !json?.ok) {
    // Nunca se incluye el token en el error (la URL lo lleva)
    throw new Error(`Telegram ${method} ${res.status}: ${json?.description ?? "sin detalle"}`);
  }
  return json.result;
}

/** Envía un texto al cliente. Si el HTML no pasa, reintenta como texto plano. Lanza si falla (para reintentar). */
export async function sendTelegramText(customerId: string, text: string): Promise<void> {
  if (!telegramConfigured()) {
    console.log(`\n[telegram:dry-run → ${customerId}]\n${text}\n`);
    return;
  }
  const chat_id = chatIdOf(customerId);
  for (const part of splitForTelegram(text)) {
    try {
      await call("sendMessage", { chat_id, text: toTelegramHtml(part), parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    } catch (error) {
      if (!/can't parse entities/i.test((error as Error).message)) throw error;
      await call("sendMessage", { chat_id, text: part, link_preview_options: { is_disabled: true } });
    }
  }
}

/**
 * Telegram rechaza mensajes de más de 4096 caracteres. Se parten por renglones con margen
 * (el HTML escapado crece: "&" → "&amp;"); un renglón larguísimo se corta a la fuerza.
 */
export function splitForTelegram(text: string, max = 3500): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    for (let piece = line; ; ) {
      const head = piece.slice(0, max);
      const candidate = current ? `${current}\n${head}` : head;
      if (candidate.length <= max) current = candidate;
      else {
        parts.push(current);
        current = head;
      }
      piece = piece.slice(max);
      if (!piece) break;
    }
  }
  if (current) parts.push(current);
  return parts;
}

/** Descarga una nota de voz (2 pasos: getFile → archivo). */
export async function downloadTelegramFile(fileId: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; mime: string }> {
  const file = (await call("getFile", { file_id: fileId })) as { file_path?: string; file_size?: number };
  if (!file.file_path) throw new Error("Telegram no devolvió el archivo");
  if ((file.file_size ?? 0) > 10 * 1024 * 1024) throw new Error("Audio demasiado grande");
  const res = await fetch(`${API}/file/bot${token()}/${file.file_path}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Telegram descarga ${res.status}`);
  return { bytes: new Uint8Array<ArrayBuffer>(await res.arrayBuffer()), mime: "audio/ogg" };
}

/** Configura el webhook y devuelve el usuario del bot (para armar los links por tienda). */
export async function setupTelegramWebhook(publicBaseUrl: string, secret: string): Promise<{ username: string; url: string }> {
  const url = `${publicBaseUrl.replace(/\/$/, "")}${TELEGRAM_PATH}`;
  await call("setWebhook", { url, secret_token: secret, allowed_updates: ["message"], drop_pending_updates: true, max_connections: 10 });
  const me = (await call("getMe", {})) as { username: string };
  return { username: me.username, url };
}

/** Menú de comandos que muestra Telegram (botón «/» y menú). Clientes y comerciantes ven el general; el admin, además los suyos. */
export const CUSTOMER_COMMANDS = [
  { command: "start", description: "Empezar o volver al inicio" },
  { command: "vender", description: "Abrir tu tienda o entrar a su panel" },
  { command: "reiniciar", description: "Borrar la conversación y empezar de nuevo" },
  { command: "olvidarme", description: "Borrar tu conversación y tu nombre" },
  { command: "privacidad", description: "Ver el aviso de privacidad" },
  { command: "feedback", description: "Mandarnos un comentario o una idea" },
  { command: "responder", description: "Responderle a una tienda: /responder <pedido> <texto>" },
];
export const ADMIN_COMMANDS = [
  ...CUSTOMER_COMMANDS,
  { command: "pendientes", description: "Tiendas y cambios de wallet por revisar" },
  { command: "tiendas", description: "Tiendas publicadas" },
  { command: "ver", description: "Ver una tienda: /ver <id>" },
  { command: "aprobar", description: "Publicar una tienda: /aprobar <id>" },
  { command: "rechazar", description: "Regresar a borrador: /rechazar <id> <motivo>" },
  { command: "aprobarwallet", description: "Aplicar un cambio de wallet: /aprobarwallet <id>" },
  { command: "rechazarwallet", description: "Rechazar un cambio de wallet: /rechazarwallet <id> <motivo>" },
  { command: "baja", description: "Dar de baja una tienda publicada: /baja <id> <motivo>" },
];

/** Los comandos de su tienda, primero; luego los generales (sin repetir /vender). Telegram los muestra en este orden. */
export const OWNER_COMMANDS = [
  { command: "vender", description: "Tu panel de tienda" },
  { command: "probar", description: "Hablar con tu tienda como si fueras cliente" },
  { command: "agregar", description: "Sumar productos sin tocar los demás" },
  { command: "quitar", description: "Quitar un producto: /quitar <nombre>" },
  { command: "productos", description: "Reemplazar tu catálogo completo" },
  { command: "perfil", description: "Cambiar giro, moneda, entrega, dirección y horario" },
  { command: "ventas", description: "Lo que llevas vendido" },
  { command: "mensaje", description: "Escribirle a un cliente: /mensaje <pedido> <texto>" },
  { command: "reembolso", description: "Devolverle su dinero a un cliente" },
  { command: "wallet", description: "Firmar tu wallet o cambiarla por otra" },
  { command: "enviar", description: "Mandar tu borrador a revisión" },
  { command: "terminos", description: "Leer y aceptar los términos vigentes" },
  { command: "salir", description: "Salir del panel al chat normal" },
  ...CUSTOMER_COMMANDS.filter((c) => c.command !== "vender"),
];

/** El menú que le toca a un chat: admin y dueño a la vez ven los dos (Telegram usa un solo menú por chat). */
export function commandsFor(role: { admin: boolean; owner: boolean }): { command: string; description: string }[] {
  if (!role.owner) return role.admin ? ADMIN_COMMANDS : CUSTOMER_COMMANDS;
  if (!role.admin) return OWNER_COMMANDS;
  return [...OWNER_COMMANDS, ...ADMIN_COMMANDS.filter((a) => !OWNER_COMMANDS.some((o) => o.command === a.command))];
}

function chatNumber(id: string | undefined): number {
  return id?.startsWith(TELEGRAM_PREFIX) ? Number(id.slice(TELEGRAM_PREFIX.length)) : NaN;
}

/** Pone (o quita) el menú propio de un chat. Sin menú propio, Telegram le muestra el general. */
async function setChatMenu(chatId: number, role: { admin: boolean; owner: boolean }): Promise<void> {
  const scope = { type: "chat", chat_id: chatId };
  if (!role.admin && !role.owner) await call("deleteMyCommands", { scope });
  else await call("setMyCommands", { commands: commandsFor(role), scope });
}

/**
 * Registra los menús: el general para todos, el del admin en su chat y el de cada dueño de tienda
 * de Telegram en el suyo. Un dueño que falla no detiene a los demás.
 */
export async function setupTelegramCommands(adminId?: string, ownerIds: string[] = []): Promise<{ admin: boolean; owners: number; failed: number }> {
  await call("setMyCommands", { commands: CUSTOMER_COMMANDS, scope: { type: "default" } });
  const adminChat = chatNumber(adminId);
  const admin = Number.isSafeInteger(adminChat);
  const owners = new Set(ownerIds.map(chatNumber).filter(Number.isSafeInteger));
  if (admin) await setChatMenu(adminChat, { admin: true, owner: owners.has(adminChat) });
  let failed = 0;
  for (const chat of owners) {
    if (chat === adminChat) continue;
    await setChatMenu(chat, { admin: false, owner: true }).catch(() => failed++);
  }
  return { admin, owners: owners.size, failed };
}

/**
 * Al crear o borrar una tienda: el menú del dueño cambia al momento. Solo chats de Telegram y solo
 * si el bot está configurado; nunca lanza (el menú es comodidad, no debe tumbar el alta).
 */
export async function refreshOwnerMenu(ownerId: string, hasStore: boolean, adminId = process.env.KANJO_ADMIN_ID): Promise<boolean> {
  const chat = chatNumber(ownerId);
  if (!telegramConfigured() || !Number.isSafeInteger(chat)) return false;
  try {
    await setChatMenu(chat, { admin: ownerId === adminId, owner: hasStore });
    return true;
  } catch (error) {
    console.warn(`[telegram] No pude actualizar el menú de ${ownerId}: ${(error as Error).message}`);
    return false;
  }
}

export async function telegramWebhookInfo(): Promise<{ url: string; pending_update_count: number; last_error_message?: string }> {
  return call("getWebhookInfo", {});
}

/**
 * Usuario del bot, en caché 1 h (SEKISHO-PERF-004): antes se pedía a Telegram en cada panel.
 * Sin Telegram configurado no llama a nada y lanza (quien lo usa muestra otra indicación).
 */
let usernameCache: { value: string; at: number } | null = null;
const USERNAME_TTL_MS = 60 * 60_000;
export async function telegramUsername(): Promise<string> {
  if (!telegramConfigured()) throw new Error("Telegram no está configurado");
  if (usernameCache && Date.now() - usernameCache.at < USERNAME_TTL_MS) return usernameCache.value;
  const value = ((await call("getMe", {})) as { username: string }).username;
  usernameCache = { value, at: Date.now() };
  return value;
}

/** Para pruebas: olvida el usuario guardado. */
export function resetTelegramUsernameCache(): void {
  usernameCache = null;
}

/** Link para compartir de una tienda. */
export function storeLink(username: string, storeId: string): string {
  return `https://t.me/${username}?start=${storeId}`;
}

/**
 * Límite por persona: Telegram es abierto y gratis, así que sin esto alguien podría gastar
 * la cuenta del agente mandando mensajes sin parar. Ventana deslizante en memoria (una réplica).
 */
export function createChatLimiter({ max, windowMs }: { max: number; windowMs: number }) {
  const hits = new Map<string, number[]>();
  return {
    /** true si el mensaje pasa; false si ya superó el límite (solo el primero excedido se avisa). */
    allow(id: string, now = Date.now()): { ok: boolean; warn: boolean } {
      const recent = (hits.get(id) ?? []).filter((t) => now - t < windowMs);
      recent.push(now);
      hits.set(id, recent);
      if (hits.size > 10_000) for (const key of [...hits.keys()].slice(0, 5_000)) hits.delete(key);
      return { ok: recent.length <= max, warn: recent.length === max + 1 };
    },
  };
}

export interface TelegramWebhookOptions {
  secret: string;
  /** Guarda el mensaje en el buzón; false si es duplicado. */
  save: (msg: IncomingMessage) => boolean;
  /** Procesa un mensaje ya guardado (en segundo plano). */
  process: (msg: IncomingMessage) => void;
  /** Un mensaje guardado que no se atiende por el límite: se cierra en el buzón para que no se recupere al reiniciar. */
  discard?: (msg: IncomingMessage) => void;
  /** Aviso a quien excedió el límite. */
  notifyLimited?: (customerId: string) => void;
  /** Mensajes que no cuentan para el límite (no llaman al agente): administrador, alta de comerciantes. */
  exempt?: (msg: IncomingMessage) => boolean;
  perUser?: { max: number; windowMs: number };
  /** Tope para lo exento (por defecto 100 por 10 min). */
  exemptPerUser?: { max: number; windowMs: number };
}

/** Cómo se registra un mensaje en los logs: tipo y largo, nunca el contenido. */
export function logShape(msg: { type: string; text?: string }): string {
  return msg.text !== undefined ? `[${msg.type}, ${msg.text.length} caracteres]` : `[${msg.type}]`;
}

/**
 * Webhook de Telegram. Responde 200 rápido (Telegram reintenta si tarda o falla) y procesa en segundo plano.
 * Sin el header secreto correcto, 401: solo Telegram conoce el secreto que se le dio en setWebhook.
 */
export function registerTelegramWebhook(app: Hono, options: TelegramWebhookOptions): void {
  const limiter = createChatLimiter(options.perUser ?? { max: 20, windowMs: 10 * 60_000 });
  // Lo exento (admin, alta de comerciantes) tiene su propio tope, generoso pero no infinito
  const exemptLimiter = createChatLimiter(options.exemptPerUser ?? { max: 100, windowMs: 10 * 60_000 });
  app.post(TELEGRAM_PATH, async (c) => {
    const header = c.req.header("x-telegram-bot-api-secret-token") ?? "";
    if (!options.secret || !safeEqual(header, options.secret)) return c.text("Forbidden", 401);

    const update = await c.req.json().catch(() => null);
    const msg = parseTelegramUpdate(update);
    if (!msg) return c.text("OK", 200); // grupos, bots, ediciones, stickers…: se ignoran sin reintentos

    // Primero el duplicado (Telegram reintenta si tardamos): un reintento no cuenta para el límite
    if (!options.save(msg)) return c.text("OK", 200);
    const limit = options.exempt?.(msg) ? exemptLimiter.allow(msg.from) : limiter.allow(msg.from);
    if (!limit.ok) {
      options.discard?.(msg);
      if (limit.warn) options.notifyLimited?.(msg.from);
      return c.text("OK", 200);
    }
    // Sin nombre ni texto: los logs no tienen la retención de la base (paso 68)
    console.log(`[telegram] ${msg.from}: ${logShape(msg)}`);
    options.process(msg);
    return c.text("OK", 200);
  });
}
