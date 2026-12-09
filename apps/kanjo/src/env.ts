/**
 * Validación de variables de entorno. Se importa primero en index.ts:
 * si algo falta, el proceso se detiene con la lista completa de problemas.
 */
import { fxDate, parseFxRates, rateFor } from "./currency.js";

const env = process.env;
const problems: string[] = [];

function required(name: string, valid?: (value: string) => boolean, hint?: string): void {
  const value = env[name];
  if (!value) {
    problems.push(`${name}: falta`);
  } else if (valid && !valid(value)) {
    problems.push(`${name}: formato inválido${hint ? ` (${hint})` : ""}`);
  }
}

function positiveNumber(name: string): void {
  const value = env[name];
  if (value !== undefined && value !== "" && !(Number(value) > 0)) {
    problems.push(`${name}: debe ser un número mayor a 0`);
  }
}

required("OPERATOR_PRIVATE_KEY", (v) => /^0x[0-9a-fA-F]{64}$/.test(v), "0x + 64 caracteres hexadecimales");
required("ANTHROPIC_API_KEY");
required("PUBLIC_BASE_URL", (v) => /^https?:\/\/\S+$/.test(v), "URL que empiece con http:// o https://");
const network = env.NETWORK || "avalancheFuji";
// La wallet de la tienda demo (Café Kanjō) solo hace falta en Fuji: en mainnet la demo no se crea
if (network !== "avalanche") required("MERCHANT_ADDRESS", (v) => /^0x[0-9a-fA-F]{40}$/.test(v), "dirección 0x de 40 caracteres hexadecimales");
else if (env.MERCHANT_ADDRESS && !/^0x[0-9a-fA-F]{40}$/.test(env.MERCHANT_ADDRESS)) problems.push("MERCHANT_ADDRESS: formato inválido (dirección 0x de 40 caracteres hexadecimales)");
if (!["avalancheFuji", "avalanche"].includes(network)) {
  problems.push(`NETWORK: debe ser "avalancheFuji" o "avalanche" (es "${network}")`);
}
for (const name of ["AVALANCHE_RPC_URL", "AVALANCHE_FUJI_RPC_URL"]) {
  const value = env[name];
  if (value && !/^https?:\/\/\S+$/.test(value)) {
    problems.push(`${name}: formato inválido (URL que empiece con http:// o https://)`);
  }
}
if (network === "avalanche" && env.AVALANCHE_FUJI_RPC_URL && !env.AVALANCHE_RPC_URL) {
  console.warn("[kanjo] AVALANCHE_FUJI_RPC_URL se ignora en mainnet; usa AVALANCHE_RPC_URL para una RPC propia.");
}

const channel = env.NOTIFY_CHANNEL ?? "console";
if (!["console", "whatsapp"].includes(channel)) {
  problems.push(`NOTIFY_CHANNEL: debe ser "console" o "whatsapp" (es "${channel}")`);
}
if (channel === "whatsapp") {
  required("WHATSAPP_TOKEN");
  required("WHATSAPP_PHONE_NUMBER_ID");
}
if (env.WHATSAPP_TOKEN && !env.WHATSAPP_APP_SECRET) {
  problems.push("WHATSAPP_APP_SECRET: falta (sin ella el webhook rechaza todos los mensajes)");
}

// Catálogo desde URL (Firecrawl) y voz (ElevenLabs): apagadas no cambian nada
if (env.MCP_CHANNEL && !["on", "off"].includes(env.MCP_CHANNEL)) problems.push('MCP_CHANNEL: debe ser "on" u "off"');
positiveNumber("MCP_MAX_PENDING");
positiveNumber("MCP_MAX_PENDING_PER_CLIENT");
positiveNumber("MCP_PER_MINUTE");

// Telegram: con el canal encendido hacen falta el token del bot (BotFather) y el secreto del webhook
if (env.TELEGRAM_CHANNEL && !["on", "off"].includes(env.TELEGRAM_CHANNEL)) problems.push('TELEGRAM_CHANNEL: debe ser "on" u "off"');
if (env.TELEGRAM_CHANNEL === "on") {
  required("TELEGRAM_BOT_TOKEN", (v) => /^\d+:[\w-]{30,}$/.test(v), "el que da BotFather: número:clave");
  required("TELEGRAM_WEBHOOK_SECRET", (v) => /^[A-Za-z0-9_-]{32,256}$/.test(v), "32 a 256 letras, números, _ o -; genera uno con: openssl rand -hex 32");
}
positiveNumber("TELEGRAM_MAX_MESSAGES");
positiveNumber("TELEGRAM_WINDOW_MINUTES");

// Alta de comerciantes por chat: quien aprueba tiendas (tg-… o número de WhatsApp)
if (env.MERCHANT_ONBOARDING && !["on", "off"].includes(env.MERCHANT_ONBOARDING)) problems.push('MERCHANT_ONBOARDING: debe ser "on" u "off"');
if (env.MERCHANT_ONBOARDING === "on") {
  required("KANJO_ADMIN_ID", (v) => /^(tg-\d+|\d{10,15})$/.test(v), "tu id de Telegram (tg-…) o tu número de WhatsApp");
  // MXN es la moneda por defecto de las tiendas: su tipo de cambio no puede faltar
  if (rateFor("MXN", env) === undefined) problems.push("FX_RATES: falta MXN (por ejemplo MXN:19.67), o define FX_MXN_PER_USDC");
}
// Tipos de cambio por moneda (unidades por 1 USDC) y la fecha en que los revisaste
if (env.FX_RATES) {
  const { problems: bad } = parseFxRates(env.FX_RATES);
  if (bad.length) problems.push(`FX_RATES: no entendí ${bad.join("; ")}`);
}
if (env.FX_RATES_DATE && !fxDate(env)) problems.push("FX_RATES_DATE: debe ser una fecha AAAA-MM-DD (por ejemplo 2026-12-02)");
positiveNumber("ONBOARDING_MAX_DRAFTS");
positiveNumber("ONBOARDING_DRAFT_DAYS");

// Ticket mínimo por pedido, en USDC (0 = sin mínimo). Por defecto: 0.50 en mainnet, sin mínimo en Fuji
if (env.MIN_ORDER_USDC !== undefined && env.MIN_ORDER_USDC !== "" && !(Number(env.MIN_ORDER_USDC) >= 0)) {
  problems.push("MIN_ORDER_USDC: debe ser un número mayor o igual a 0 (en USDC, por ejemplo 0.50)");
}

// Caducidad de pedidos sin pagar: minutos enteros entre 5 y 10080 (7 días)
if (env.ORDER_TTL_MINUTES) {
  const ttl = Number(env.ORDER_TTL_MINUTES);
  if (!Number.isInteger(ttl) || ttl < 5 || ttl > 10_080) {
    problems.push("ORDER_TTL_MINUTES: debe ser un número entero de minutos entre 5 y 10080");
  }
}

for (const name of ["VOICE_REPLIES", "VOICE_WEB"]) {
  if (env[name] && !["on", "off"].includes(env[name]!)) problems.push(`${name}: debe ser "on" u "off"`);
}
if (env.VOICE_REPLIES === "on" || env.VOICE_WEB === "on") {
  required("ELEVENLABS_API_KEY");
  required("ELEVENLABS_VOICE_ID");
}
if (env.FX_MXN_PER_USDC && !(Number(env.FX_MXN_PER_USDC) > 0)) {
  problems.push("FX_MXN_PER_USDC: debe ser un número mayor a 0");
}
positiveNumber("CATALOG_DEFAULT_STOCK");
positiveNumber("CATALOG_MAX_ITEMS");
positiveNumber("VOICE_MAX_CHARS");
positiveNumber("VOICE_WEB_PER_MINUTE");

const mode = env.DISTRIBUTE_MODE ?? "batch";
if (!["batch", "each"].includes(mode)) {
  problems.push(`DISTRIBUTE_MODE: debe ser "batch" o "each" (es "${mode}")`);
}
positiveNumber("DISTRIBUTE_MIN_USDC");
positiveNumber("DISTRIBUTE_MAX_HOURS");
positiveNumber("DISTRIBUTE_AGE_MIN_USDC");
positiveNumber("DISTRIBUTE_FEE_CHANGE_HOURS");
positiveNumber("DISTRIBUTE_CHECK_MINUTES");
positiveNumber("HISTORY_HOURS");
positiveNumber("CONVERSATION_RETENTION_DAYS");
positiveNumber("ORDER_RETENTION_DAYS");
// Respaldo diario de la base (paso 67)
if (env.BACKUP && !["on", "off"].includes(env.BACKUP)) problems.push('BACKUP: debe ser "on" u "off"');
positiveNumber("BACKUP_KEEP");
positiveNumber("BACKUP_HOURS");
// Límites (paso 68): mensajes por persona en WhatsApp y tope diario de respuestas del agente (0 = sin tope)
if (env.TRUST_PROXY && !["cloudflare", "forwarded", "none"].includes(env.TRUST_PROXY)) {
  problems.push('TRUST_PROXY: debe ser "cloudflare", "forwarded" o "none"');
}
if (env.PRIVACY_URL?.trim() && !/^https:\/\/[^\s]+$/.test(env.PRIVACY_URL.trim())) {
  problems.push("PRIVACY_URL: debe ser una URL https (el enlace al aviso de privacidad)");
}
positiveNumber("WHATSAPP_MAX_MESSAGES");
positiveNumber("WHATSAPP_WINDOW_MINUTES");
if (env.AGENT_DAILY_MAX !== undefined && env.AGENT_DAILY_MAX !== "" && !/^\d+$/.test(env.AGENT_DAILY_MAX.trim())) {
  problems.push("AGENT_DAILY_MAX: debe ser un número entero (0 = sin tope)");
}

if (problems.length > 0) {
  console.error(
    "[kanjo] Configuración inválida:\n" +
      problems.map((p) => `  • ${p}`).join("\n") +
      "\nRevisa apps/kanjo/.env.example"
  );
  process.exit(1);
}