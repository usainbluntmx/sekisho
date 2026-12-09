/**
 * Alta de comerciantes por chat (Telegram o WhatsApp), paso a paso y sin IA:
 *   /vender → nombre → giro → entrega → dirección/zona → horario → tiempo → wallet (y confirmación) → productos
 *   → borrador → /probar → /enviar → revisión → /aprobar (administrador) → publicada.
 * Cada respuesta se valida con las mismas reglas que las herramientas de consola, así que nada inválido se guarda.
 * Un borrador no lo ven los clientes ni los agentes de IA; solo su dueño, para probarlo.
 */
import { db } from "./db.js";
import { clearHistory } from "./memory.js";
import { enqueueNotification } from "./outbox.js";
import {
  closeStoreOrders,
  createStore,
  deleteUnpublishedStore,
  getStore,
  getStoreByOwner,
  listProducts,
  listStoresByStatus,
  minOrderAtomic,
  setCustomerStore,
  setStoreProfile,
  setStoreStatus,
  RESERVED_IDS,
  salesSummary,
  STORE_ID_RE,
  walletProblem,
  type Product,
  type Store,
} from "./store.js";
import { randomBytes } from "node:crypto";
import {
  BUSINESS_TYPES,
  FULFILLMENT,
  businessName,
  formatLeadTime,
  fulfillmentLine,
  needsAddress,
  needsDeliveryArea,
  parseLeadTime,
  validateProfile,
  type BusinessType,
  type StoreProfile,
} from "./store-profile.js";
import { TEMPLATES } from "./templates.js";
import { linesFromTemplate, parseCatalogLines } from "./catalog-lines.js";
import { applyCatalog, savePreview } from "./catalog-import.js";
import { normalizeName, type CatalogItem } from "./catalog-normalize.js";
import { formatQuantity, priceLabel } from "./units.js";
import { approxLocal, availableCurrencies, CURRENCIES, isCurrency, rateFor, type Currency } from "./currency.js";
import { formatUsdc } from "./money.js";
import { refreshOwnerMenu, storeLink, telegramUsername } from "./telegram.js";
import { recordRefund, refundableOrders, refundInfo } from "./refunds.js";
import { NETWORK_CONFIG } from "./network.js";
import { PRIVACY_URL } from "./privacy.js";
import {
  applyWalletChange,
  createWalletLink,
  markWalletLink,
  pendingWalletChange,
  setWalletVerified,
  settlingFor,
  vaultPendingAtomic,
  walletLinkUrl,
  walletVerifiedAt,
  WALLET_LINK_MINUTES,
  type WalletLink,
} from "./wallet-link.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS onboarding (
    owner      TEXT PRIMARY KEY,
    step       TEXT NOT NULL,
    data       TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

type Step =
  | "name"
  | "type"
  | "currency"
  | "fulfillment"
  | "address"
  | "deliveryArea"
  | "hours"
  | "prep"
  | "wallet"
  | "walletConfirm"
  | "catalog"
  | "catalogConfirm"
  | "panel";

interface Draft {
  name?: string;
  businessType?: BusinessType;
  /** El giro con sus palabras, si no eligió uno de la lista. */
  businessLabel?: string;
  /** Moneda en la que pone sus precios (se cobra en USDC). */
  currency?: Currency;
  fulfillment?: StoreProfile["fulfillment"];
  address?: string;
  deliveryArea?: string;
  hours?: string;
  prepMinutes?: number;
  wallet?: string;
  /** La wallet se confirmó con una firma (no copiando la dirección). */
  walletVerified?: boolean;
  /** Productos ya validados, esperando el "sí". */
  catalog?: CatalogItem[];
  /** /productos reemplaza el catálogo; /agregar solo suma (o actualiza los que ya existen). */
  catalogMode?: "replace" | "merge";
}

/** Sugerencias de giro (el comercio también puede escribir el suyo). */
const TYPE_ORDER: BusinessType[] = ["cafeteria", "abarrotes", "tlapaleria", "carniceria", "servicios"];
const FULFILLMENT_ORDER: StoreProfile["fulfillment"][] = ["pickup", "delivery", "both", "online", "arrange"];
const SKIP = /^(saltar|omitir|no|-)$/i;
const YES = /^(s[ií]|si|ok|listo|va|dale|confirmo|correcto)\.?$/i;

export function onboardingEnabled(): boolean {
  return process.env.MERCHANT_ONBOARDING === "on";
}

/** Administrador que aprueba tiendas (tg-… o número de WhatsApp). */
export function adminId(): string {
  return process.env.KANJO_ADMIN_ID?.trim() ?? "";
}

/** El canal web y los agentes de IA no dan de alta tiendas: no hay a quién avisarle después. */
export function canOnboard(customerId: string): boolean {
  return !customerId.startsWith("web-") && !customerId.startsWith("mcp-");
}

function maxDrafts(): number {
  return Number(process.env.ONBOARDING_MAX_DRAFTS ?? 50);
}

function draftDays(): number {
  return Number(process.env.ONBOARDING_DRAFT_DAYS ?? 14);
}

/**
 * Libera el cupo de altas (ONBOARDING_MAX_DRAFTS): borra los borradores sin actividad en
 * ONBOARDING_DRAFT_DAYS días y las altas a medias igual de viejas. Nunca toca tiendas en
 * revisión o publicadas, ni un borrador con algún pedido pagado. Avisa al dueño.
 */
export function expireStaleDrafts(days = draftDays()): string[] {
  const age = `-${Math.max(1, Math.floor(days))} days`;
  const stale = db
    .prepare(
      `SELECT s.id, s.name, s.owner FROM stores s
       LEFT JOIN onboarding o ON o.owner = s.owner
       WHERE s.status = 'draft' AND s.created_at < datetime('now', ?)
         AND (o.updated_at IS NULL OR o.updated_at < datetime('now', ?))`
    )
    .all(age, age) as { id: string; name: string; owner: string | null }[];

  const removed: string[] = [];
  for (const s of stale) {
    if (!deleteUnpublishedStore(s.id)) continue;
    removed.push(s.id);
    if (s.owner) {
      end(s.owner);
      void refreshOwnerMenu(s.owner, false);
      enqueueNotification(
        `store-expired:${s.id}`,
        s.owner,
        `Borré el borrador de *${s.name}* porque no tuvo movimiento en ${Math.floor(days)} días. Cuando quieras, empieza de nuevo con /vender 🙂`
      );
    }
  }
  // Altas que nunca llegaron a crear la tienda (sin aviso: no hay nada que perder)
  db.prepare(
    "DELETE FROM onboarding WHERE updated_at < datetime('now', ?) AND owner NOT IN (SELECT owner FROM stores WHERE owner IS NOT NULL)"
  ).run(age);
  return removed;
}

// ─────────────── Sesión ───────────────

function load(owner: string): { step: Step; draft: Draft } | undefined {
  const row = db.prepare("SELECT step, data FROM onboarding WHERE owner = ?").get(owner) as { step: Step; data: string } | undefined;
  if (!row) return undefined;
  try {
    return { step: row.step, draft: JSON.parse(row.data) as Draft };
  } catch {
    return { step: row.step, draft: {} };
  }
}

function save(owner: string, step: Step, draft: Draft): void {
  db.prepare(
    `INSERT INTO onboarding (owner, step, data, updated_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(owner) DO UPDATE SET step = excluded.step, data = excluded.data, updated_at = excluded.updated_at`
  ).run(owner, step, JSON.stringify(draft));
}

function end(owner: string): void {
  db.prepare("DELETE FROM onboarding WHERE owner = ?").run(owner);
}

/**
 * Mensajes que no gastan llamadas al agente y no deben contar para el límite por persona:
 * el administrador, quien está en medio del alta, y /vender. Las notas de voz nunca: cada una se
 * transcribe (ElevenLabs cobra), así que solo el admin queda fuera del límite con audio.
 */
export function skipsChatLimit(from: string, text?: string, type?: string): boolean {
  if (!onboardingEnabled()) return false;
  if (from === adminId()) return true;
  if (type === "audio") return false;
  if (text?.trim().toLowerCase() === "/vender" || text?.trim().toLowerCase() === "/start vender") return true;
  return load(from) !== undefined;
}

// ─────────────── Textos ───────────────

/** Lo que el comerciante acepta antes de mandar su tienda a revisión (cambia la versión si cambia el texto). */
export const TERMS_VERSION = "2026-12";
/** Las viñetas de los términos (las mismas al enviar a revisión y al aceptar una versión nueva con /terminos). */
const TERMS_POINTS = [
  "• Tus clientes te pagan en *USDC en Avalanche*, directo a un contrato (vault) a tu nombre. Kanjō nunca guarda tu dinero.",
  "• De cada venta, el contrato te reparte el *98.5 %* a tu wallet y el *1.5 %* es la comisión de Sekisho. Los repartos se hacen por lotes.",
  "• Convertir tu USDC a pesos (o a tu moneda) y tus impuestos *te corresponden a ti*, con el exchange o servicio que prefieras.",
  "• Tú atiendes a tus clientes: entregas, cambios y reembolsos (un reembolso lo mandas tú desde tu wallet).",
  "• Cuida el acceso a tu wallet y a esta cuenta de chat: con ellos se administra tu tienda.",
  `• Aceptas el aviso de privacidad (${PRIVACY_URL}), incluido el tratamiento de tu wallet, tus ventas y tus repartos.`,
  "• Los datos de tus clientes que recibas por Kanjō los usarás solo para atender sus pedidos. Si los guardas o usas fuera de Kanjō, cumplirás por tu cuenta la ley de protección de datos, incluido tener tu propio aviso de privacidad.",
];
export const TERMS_TEXT = ["Antes de mandarla a revisión, confirma que estás de acuerdo:", "", ...TERMS_POINTS, "", "Si estás de acuerdo, escribe: */enviar acepto*"].join("\n");
/** Para tiendas que aceptaron una versión anterior (paso 70). */
export const TERMS_UPDATE_TEXT = [
  `Actualizamos los términos de Kanjō (versión ${TERMS_VERSION}) para incluir el aviso de privacidad. Esto es lo que aceptas:`,
  "",
  ...TERMS_POINTS,
  "",
  "Si estás de acuerdo, escribe: */terminos acepto*",
].join("\n");

const STATUS_LABEL: Record<Store["status"], string> = {
  draft: "📝 Borrador (solo tú la ves)",
  pending: "⏳ En revisión",
  published: "✅ Publicada",
};

async function linkFor(store: Store): Promise<string> {
  try {
    return storeLink(await telegramUsername(), store.id);
  } catch {
    return `escribe /tienda ${store.id} en el chat`;
  }
}

/** Link para firmar con la wallet (se crea uno nuevo cada vez: el anterior deja de servir). */
function walletPrompt(owner: string, draft: Draft): string {
  const link = createWalletLink(owner, draft.name ?? "tu tienda");
  return (
    "Ahora tu wallet en Avalanche: ahí te llegan tus ventas en USDC.\n\n" +
    "Para comprobar que es tuya, abre este link *desde el navegador de tu wallet* (MetaMask, Core…) y firma el mensaje. " +
    "Firmar no es una transacción: no mueve fondos ni cuesta gas.\n\n" +
    `${walletLinkUrl(link)}\n\n` +
    `El link dura ${WALLET_LINK_MINUTES} min. Si vence, escribe /wallet y te mando otro.\n` +
    "⚠️ Usa una wallet que controles tú, no la dirección de depósito de un exchange (no puede firmar)."
  );
}

function prompt(step: Step, draft: Draft, owner?: string): string {
  switch (step) {
    case "name":
      return "¿Cómo se llama tu negocio? (así lo verán tus clientes)";
    case "type":
      return (
        `¿A qué se dedica tu negocio? Elige un número o escríbelo con tus palabras (por ejemplo: diseño web, papelería, clases de inglés):\n` +
        TYPE_ORDER.map((t, i) => `${i + 1}. ${BUSINESS_TYPES[t]}`).join("\n") +
        (draft.businessType
          ? draft.businessType === "otro" && !draft.businessLabel
            ? "\n\nHoy tu tienda no tiene un giro definido: elige uno o escríbelo."
            : `\n\nO escribe *igual* para dejar «${businessName({ businessType: draft.businessType, businessLabel: draft.businessLabel ?? "" })}».`
          : "")
      );
    case "currency": {
      const options = currencyOptions();
      return (
        "¿En qué moneda pones tus precios? Tus clientes pagan en USDC; tú escribes tus precios en tu moneda y yo los convierto.\n" +
        options.map((c, i) => `${i + 1}. ${CURRENCIES[c].name} (${c})`).join("\n") +
        (draft.currency ? `\n\nO escribe *igual* para dejar ${CURRENCIES[draft.currency].name} (${draft.currency}).` : "")
      );
    }
    case "fulfillment":
      return (
        "¿Cómo reciben tus clientes lo que compran?\n" +
        "1. Pasan a recogerlo a tu local\n" +
        "2. Se los llevas a domicilio\n" +
        "3. Las dos\n" +
        "4. En línea o digital (servicios, archivos, cursos: se entrega por chat, correo o link)\n" +
        "5. Lo acuerdas con cada cliente después del pago"
      );
    case "address":
      return "¿Cuál es la dirección donde recogen? (calle, número y colonia)";
    case "deliveryArea":
      return "¿En qué zona entregas a domicilio? (colonias, y si hay pedido mínimo dilo aquí)";
    case "hours":
      return 'Tu horario, como se lo dirías a un cliente (por ejemplo "Lunes a sábado, 9:00 a 19:00"). Si no quieres ponerlo, escribe *saltar*.';
    case "prep":
      return needsAddress(draft.fulfillment ?? "pickup") || draft.fulfillment === "delivery"
        ? "¿En cuánto tiempo queda listo un pedido normalmente? Por ejemplo *20 min*, *2 horas* o *3 días* (o *saltar*)."
        : "¿En cuánto tiempo entregas normalmente? Por ejemplo *2 horas*, *3 días* o *1 semana* (o *saltar*).";
    case "wallet":
    case "walletConfirm": // sesiones de antes de la firma: se les manda el link
      return owner ? walletPrompt(owner, draft) : "Escribe /wallet para recibir el link y firmar con tu wallet.";
    case "catalog": {
      const template = draft.businessType ? TEMPLATES[draft.businessType] : undefined;
      const services = draft.businessType === "servicios" || draft.fulfillment === "online" || draft.fulfillment === "arrange";
      const example = template
        ? linesFromTemplate(template.catalog.items.slice(0, 4))
        : services
          ? "Página web básica, 4500, servicio | Sitio de una página con dominio\nAsesoría, 600, hora\nLogotipo, 1500, servicio"
          : "Producto de ejemplo, 50\nOtro producto, 120, kg, 5";
      const intro =
        draft.catalogMode === "merge"
          ? "Mándame los productos *que quieres sumar*, uno por renglón. Los que ya tienes se quedan; si repites uno, se actualiza.\n\n"
          : draft.catalogMode === "replace"
            ? "⚠️ Esto *reemplaza todo tu catálogo*: lo que no vuelvas a mandar se quita. Para solo sumar productos, escribe /salir y luego /agregar.\n\nMándame tu catálogo completo, uno por renglón:\n\n"
            : "Ahora tus productos. Mándamelos en un solo mensaje, *uno por renglón*:\n\n";
      return (
        intro +
        `Nombre, precio en ${CURRENCIES[draft.currency ?? "MXN"].name}, unidad, existencias | descripción\n\n` +
        `Por ejemplo:\n${example}\n\n` +
        "• *Unidad* (opcional): kg (por kilo), pieza, servicio, hora, sesión, paquete, día, mes o persona. Sin unidad, va por pieza.\n" +
        "• *Existencias* (opcional): un número, o *sin límite*. Los servicios (hora, sesión…) no se agotan.\n" +
        "• *Descripción* (opcional): después de una barra |.\n" +
        "No uses comas en los precios (1200, no 1,200)." +
        minOrderNote()
      );
    }
    default:
      return "";
  }
}

/** Cerca del tope de Telegram (4096): una lista más larga llega partida en dos mensajes. */
const NEAR_TELEGRAM_LIMIT = 3800;
const SPLIT_HINT =
  "⚠️ Tu mensaje llegó casi al límite de Telegram (4096 caracteres). Si tu lista era más larga, Telegram la partió en otro mensaje y aquí falta el resto: revisa que estén todos tus productos, o mándame una lista más corta (nombres breves).";

/** El pedido mínimo, para que el comercio no ponga precios que nadie podría comprar solos. */
function minOrderNote(): string {
  const min = minOrderAtomic();
  return min > 0 ? `\n\nℹ️ El pedido mínimo es de *${formatUsdc(min)} USDC*: lo que cueste menos, tu cliente lo tendrá que juntar con algo más.` : "";
}

/** Las monedas que se pueden elegir hoy (con tipo de cambio), en el orden de la lista. */
function currencyOptions(): Currency[] {
  return availableCurrencies();
}

function catalogPreview(items: CatalogItem[], message = "", mode?: Draft["catalogMode"], currency: Currency = "MXN"): string {
  // El precio en su moneda de vuelta (≈) para que se note si algo se leyó mal, por ejemplo "1,200" como 1 peso
  const mxn = (atomic: number) => {
    const local = approxLocal(atomic, currency);
    return local ? ` (${local})` : "";
  };
  const min = minOrderAtomic();
  const below = items.filter((i) => min > 0 && i.price_atomic < min);
  const lines = items.map((i) => {
    const stock = i.unlimited ? " · sin límite" : i.stock !== undefined ? ` · hay ${formatQuantity(i.stock, i.unit)}` : "";
    const about = i.description ? `\n   ${i.description.length > 80 ? `${i.description.slice(0, 77)}…` : i.description}` : "";
    return `• ${i.name} — ${priceLabel(i.price_atomic, i.unit, i.unit_label ?? "")}${mxn(i.price_atomic)}${stock}${about}`;
  });
  const minWarning = below.length
    ? `\n\n⚠️ El pedido mínimo es de ${formatUsdc(min)} USDC. ${below.length === 1 ? `«${below[0].name}» cuesta menos` : `${below.length} productos cuestan menos`}: tu cliente tendrá que llevar más de uno o juntarlo con algo más. Si prefieres, súbele el precio.`
    : "";
  const effect = mode === "replace" ? "\n\n⚠️ Al guardar, lo que no esté en esta lista se quita de tu tienda." : mode === "merge" ? "\n\nSe suman a los que ya tienes." : "";
  const hint = message.length >= NEAR_TELEGRAM_LIMIT ? `\n\n${SPLIT_HINT}` : "";
  return `${items.length} ${items.length === 1 ? "producto" : "productos"} (precios convertidos a USDC):\n${lines.join("\n")}${minWarning}${effect}${hint}\n\n¿Así está bien? Responde *sí* para guardarlos, o mándame la lista corregida.`;
}

/**
 * Aviso al admin cuando una tienda publicada cambia su catálogo: lo nuevo, los precios que cambian
 * y lo que se quita. Los cambios salen al momento; el admin revisa después (y tiene /baja).
 */
function notifyCatalogChange(store: Store, before: Product[], after: { added: string[]; priced: string[]; removed: string[] }): void {
  if (store.status !== "published" || !adminId() || store.owner === adminId()) return;
  const { added, priced, removed } = after;
  if (!added.length && !priced.length && !removed.length) return;
  const list = (title: string, items: string[]) => (items.length ? [`${title} (${items.length}):`, ...items.slice(0, 15).map((x) => `• ${x}`), items.length > 15 ? `… y ${items.length - 15} más` : ""] : []);
  const body = [
    `📦 *Catálogo actualizado* · ${store.name} (${store.id})`,
    `Tenía ${before.length} producto(s).`,
    ...list("Nuevos", added),
    ...list("Precios", priced),
    ...list("Quitados", removed),
    "",
    `Si algo no cuadra: /baja ${store.id} <motivo>`,
  ]
    .filter((l) => l !== "")
    .join("\n");
  enqueueNotification(`catalog:${store.id}:${Date.now()}:${randomBytes(3).toString("hex")}`, adminId(), body);
}

/** Qué cambia al guardar `items` sobre el catálogo actual. */
function catalogChanges(before: Product[], items: CatalogItem[], mode: "replace" | "merge") {
  const byName = new Map(before.map((p) => [normalizeName(p.name), p]));
  const incoming = new Set(items.map((i) => normalizeName(i.name)));
  const added: string[] = [];
  const priced: string[] = [];
  for (const i of items) {
    const old = byName.get(normalizeName(i.name));
    if (!old) added.push(`${i.name} — ${priceLabel(i.price_atomic, i.unit, i.unit_label ?? "")}`);
    else if (old.price_atomic !== i.price_atomic) priced.push(`${i.name}: ${formatUsdc(old.price_atomic)} → ${formatUsdc(i.price_atomic)} USDC`);
  }
  const removed = mode === "replace" ? before.filter((p) => !incoming.has(normalizeName(p.name))).map((p) => p.name) : [];
  return { added, priced, removed };
}

/** "Moneda: pesos colombianos (COP) · 1 USDC ≈ 4,100 COP". */
function currencyLine(code: Currency): string {
  if (code === "USD") return "Moneda: dólares (USD) · 1 USDC = 1 USD";
  const rate = rateFor(code);
  return `Moneda: ${CURRENCIES[code].name} (${code}) · ${rate ? `1 USDC ≈ ${rate.toLocaleString("en-US")} ${code}` : "⚠️ sin tipo de cambio"}`;
}

async function panel(store: Store): Promise<string> {
  const products = listProducts(store.id).length;
  const lines = [
    `🏪 *${store.name}* (${store.id})`,
    `Estado: ${STATUS_LABEL[store.status]}`,
    `Productos: ${products}`,
    currencyLine(store.profile.currency),
    `Wallet: ${shortAddress(store.merchant_address)} ${walletVerifiedAt(store.id) ? "✅ firmada" : "⚠️ sin firmar (fírmala con /wallet)"}`,
    `Al pagar, tu cliente lee: "${fulfillmentLine(store.profile)}"`,
  ];
  if (store.status === "published") lines.push(`\nTu link para compartir:\n${await linkFor(store)}`);
  if (store.status !== "draft" && termsAccepted(store.id) !== TERMS_VERSION) {
    lines.push("\n⚠️ Actualizamos los términos y el aviso de privacidad: revísalos y acéptalos con /terminos");
  }
  lines.push(
    "",
    "/probar — habla con tu tienda como cliente",
    "/agregar — sumar productos sin tocar los demás",
    "/quitar — quitar un producto",
    "/productos — reemplazar tu catálogo completo",
    "/perfil — cambiar giro, moneda, entrega, dirección y horario",
    "/wallet — firmar tu wallet o cambiarla por otra",
    "/ventas — lo que llevas vendido",
    "/reembolso — devolverle su dinero a un cliente"
  );
  if (store.status === "draft") lines.push("/enviar — mandarla a revisión para publicarla");
  if (store.status !== "published") lines.push("/cancelar — borrar el borrador");
  lines.push("/salir — volver al chat normal");
  return lines.join("\n");
}

function summaryForAdmin(store: Store): string {
  const products = listProducts(store.id);
  const p = store.profile;
  return [
    `🆕 *Tienda para revisar:* ${store.name} (${store.id})`,
    `Giro: ${businessName(p)}`,
    `Entrega: ${FULFILLMENT[p.fulfillment]}`,
    currencyLine(p.currency),
    `Dueño: ${store.owner}`,
    `Wallet: ${store.merchant_address} ${walletVerifiedAt(store.id) ? "(✅ firmada)" : "(⚠️ sin firma)"}`,
    `Términos: ${termsAccepted(store.id) ? `✅ aceptados (${termsAccepted(store.id)})` : "⚠️ sin aceptar"}`,
    needsAddress(p.fulfillment) || needsDeliveryArea(p.fulfillment)
      ? `Dirección: ${p.address || "—"} · Zona: ${p.deliveryArea || "—"}`
      : "Dirección: sin local físico",
    `Horario: ${p.hours || "—"} · Tiempo: ${p.prepMinutes ? formatLeadTime(p.prepMinutes) : "—"}`,
    `Productos (${products.length}):`,
    ...products.slice(0, 30).map((x) => {
      const local = approxLocal(x.price_atomic, p.currency);
      return `• ${x.name} — ${priceLabel(x.price_atomic, x.unit, x.unit_label)}${local ? ` (${local})` : ""}${x.unlimited ? " · sin límite" : ""}`;
    }),
    products.length > 30 ? `… y ${products.length - 30} más` : "",
    "",
    `/aprobar ${store.id}`,
    `/rechazar ${store.id} <motivo>`,
  ]
    .filter((l) => l !== "")
    .join("\n");
}

/** Id para el link: "Carnicería Don Pepe" → "carniceria-don-pepe" (con -2, -3… si ya existe). */
export function slugFor(name: string): string {
  const base =
    normalizeName(name)
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 34)
      .replace(/-+$/g, "") || "tienda";
  const padded = base.length < 3 ? `tienda-${base}` : base;
  for (let n = 1; n < 1000; n++) {
    const id = n === 1 ? padded : `${padded}-${n}`;
    if (STORE_ID_RE.test(id) && !getStore(id) && !RESERVED_IDS.has(id)) return id;
  }
  return `${padded}-${Date.now().toString(36)}`;
}

function profileFrom(draft: Draft): unknown {
  return {
    businessType: draft.businessType ?? "otro",
    businessLabel: draft.businessLabel ?? "",
    currency: draft.currency ?? "MXN",
    address: draft.address ?? "",
    hours: draft.hours ?? "",
    fulfillment: draft.fulfillment ?? "pickup",
    deliveryArea: draft.deliveryArea ?? "",
    ...(draft.prepMinutes ? { prepMinutes: draft.prepMinutes } : {}),
    ...(draft.businessType && TEMPLATES[draft.businessType]
      ? {
          description: String(TEMPLATES[draft.businessType]!.profile.description ?? ""),
          tone: String(TEMPLATES[draft.businessType]!.profile.tone ?? ""),
        }
      : {}),
  };
}

/** Siguiente paso del perfil según la forma de entrega. */
function afterFulfillment(draft: Draft): Step {
  const f = draft.fulfillment ?? "pickup";
  if (needsAddress(f)) return "address";
  if (needsDeliveryArea(f)) return "deliveryArea";
  return "hours"; // en línea o a coordinar: sin dirección ni zona
}

/** Al editar algo de una tienda en revisión, vuelve a borrador (lo revisado ya no es lo que hay). */
function backToDraftIfPending(store: Store): string {
  if (store.status !== "pending") return "";
  setStoreStatus(store.id, "draft");
  return "\n\nComo cambiaste algo, tu tienda volvió a borrador: mándala otra vez con /enviar.";
}

// ─────────────── Administrador ───────────────

async function handleAdmin(text: string): Promise<string[] | null> {
  const [command, id, ...rest] = text.trim().split(/\s+/);
  const needsId = ["/ver", "/aprobar", "/rechazar", "/aprobarwallet", "/rechazarwallet", "/baja"].includes(command.toLowerCase());
  if (needsId && !id) {
    const isBaja = command.toLowerCase() === "/baja";
    const candidates = listStoresByStatus(isBaja ? "published" : "pending");
    const hint = candidates.length
      ? `\n${isBaja ? "Publicadas" : "En revisión"}: ${candidates.map((s) => s.id).join(", ")}`
      : isBaja ? "\nNo hay tiendas publicadas." : "\nNo hay tiendas en revisión.";
    return [`Falta el id de la tienda: ${command.toLowerCase()} <id>${["/rechazar", "/rechazarwallet", "/baja"].includes(command.toLowerCase()) ? " <motivo>" : ""}${hint}`];
  }
  switch (command.toLowerCase()) {
    case "/tiendas": {
      const published = listStoresByStatus("published");
      return [published.length ? `Tiendas publicadas (${published.length}):\n${published.map((s) => `• ${s.name} — ${s.id}`).join("\n")}` : "No hay tiendas publicadas."];
    }
    case "/baja": {
      const store = id ? getStore(id) : undefined;
      if (!store || store.status !== "published") return ["Esa tienda no está publicada. Usa /tiendas para ver los ids."];
      const reason = rest.join(" ").trim();
      if (!reason) return [`Escribe el motivo: /baja ${store.id} <motivo>`];
      if (settlingFor(store.id)) return ["Hay un pago en curso en esa tienda. Intenta de nuevo en un minuto."];
      setStoreStatus(store.id, "draft");
      const cancelled = closeStoreOrders(store.id);
      if (store.owner) {
        enqueueNotification(
          `store-closed:${store.id}:${Date.now()}`,
          store.owner,
          `⏸️ Dimos de baja *${store.name}*: ${reason}\n\nTus clientes ya no la ven y sus pedidos sin pagar se cancelaron. Tus ventas no se pierden: lo pendiente de tu vault se te sigue repartiendo.\n\nCuando lo corrijas, escribe /vender y mándala otra vez a revisión con /enviar.`
        );
      }
      return [`⏸️ ${store.name} dada de baja (vuelve a borrador). Pedidos sin pagar cancelados: ${cancelled}.${store.owner ? " Se le avisó al comerciante." : ""}`];
    }
    case "/pendientes": {
      const pending = listStoresByStatus("pending");
      const wallets = listStoresByStatus("published").filter((s) => pendingWalletChange(s.id));
      return [
        (pending.length ? `Tiendas en revisión:\n${pending.map((s) => `• ${s.name} — /ver ${s.id}`).join("\n")}` : "No hay tiendas en revisión.") +
          (wallets.length ? `\n\nCambios de wallet por aprobar:\n${wallets.map((s) => `• ${s.name} — /aprobarwallet ${s.id}`).join("\n")}` : ""),
      ];
    }
    case "/aprobarwallet": {
      const store = id ? getStore(id) : undefined;
      const change = store ? pendingWalletChange(store.id) : undefined;
      if (!store || !change) return ["Esa tienda no tiene un cambio de wallet por aprobar. Usa /pendientes."];
      const result = await applyWalletChange(change.token);
      if (!result.ok) return [`No se aplicó: ${result.error}`];
      notifyWalletChanged(result.store, result.oldAddress, result.splitTx);
      return [`✅ Wallet de ${store.name} cambiada: ${result.oldAddress} → ${result.store.merchant_address}${result.splitTx ? `\nReparto previo del vault anterior: ${result.splitTx}` : ""}`];
    }
    case "/rechazarwallet": {
      const store = id ? getStore(id) : undefined;
      const change = store ? pendingWalletChange(store.id) : undefined;
      if (!store || !change) return ["Esa tienda no tiene un cambio de wallet por aprobar. Usa /pendientes."];
      const reason = rest.join(" ").trim();
      if (!reason) return [`Escribe el motivo: /rechazarwallet ${store.id} <motivo>`];
      markWalletLink(change.token, "rejected");
      if (store.owner) {
        enqueueNotification(`wallet-rejected:${change.token}`, store.owner, `No cambiamos la wallet de *${store.name}*: ${reason}\n\nTus cobros siguen llegando a ${shortAddress(store.merchant_address)}.`);
      }
      return [`↩️ Cambio de wallet de ${store.name} rechazado. Se le avisó al comerciante.`];
    }
    case "/ver": {
      const store = id ? getStore(id) : undefined;
      return [store ? `${summaryForAdmin(store)}\nEstado: ${STATUS_LABEL[store.status]}` : "No encontré esa tienda. Usa /pendientes."];
    }
    case "/aprobar": {
      const store = id ? getStore(id) : undefined;
      if (!store || store.status !== "pending") return ["Solo se aprueban tiendas en revisión. Usa /pendientes."];
      setStoreStatus(store.id, "published");
      const link = await linkFor(store);
      if (store.owner) {
        enqueueNotification(
          `store-approved:${store.id}:${Date.now()}`,
          store.owner,
          `🎉 ¡Tu tienda *${store.name}* ya está publicada!\n\nComparte este link con tus clientes:\n${link}\n\nTe aviso aquí cada vez que alguien pague un pedido. Para administrarla: /vender`
        );
      }
      return [`✅ ${store.name} publicada. Link: ${link}`];
    }
    case "/rechazar": {
      const store = id ? getStore(id) : undefined;
      if (!store || store.status !== "pending") return ["Solo se rechazan tiendas en revisión. Usa /pendientes."];
      const reason = rest.join(" ").trim();
      if (!reason) return [`Escribe el motivo para que el comerciante sepa qué corregir: /rechazar ${store.id} <motivo>`];
      setStoreStatus(store.id, "draft");
      if (store.owner) {
        enqueueNotification(
          `store-rejected:${store.id}:${Date.now()}`,
          store.owner,
          `Revisamos tu tienda *${store.name}* y falta algo antes de publicarla:\n\n${reason}\n\nCorrígelo con /vender y mándala otra vez con /enviar.`
        );
      }
      return [`↩️ ${store.name} regresó a borrador. Se le avisó al comerciante.`];
    }
    default:
      return null;
  }
}

// ─────────────── Comerciante ───────────────

/**
 * Atiende el mensaje si es del alta de comerciantes (o del administrador). Devuelve las respuestas,
 * o null si el mensaje es de un cliente normal y debe ir al agente.
 */
/**
 * Comandos del panel que también valen desde el modo cliente (por ejemplo tras /probar): el menú «/»
 * del dueño siempre los muestra, así que tocarlos abre el panel en lugar de llegarle al agente.
 */
const PANEL_COMMANDS = new Set(["/probar", "/agregar", "/quitar", "/productos", "/perfil", "/ventas", "/wallet", "/reembolso", "/enviar", "/terminos"]);

export async function handleMerchant(from: string, text: string): Promise<string[] | null> {
  if (!onboardingEnabled()) return null;
  const message = text.trim();
  const lower = message.toLowerCase();

  if (from === adminId()) {
    const admin = await handleAdmin(message);
    if (admin) return admin;
  }

  let session = load(from);
  const isStart = lower === "/vender" || lower === "/start vender";
  const panelCommand = PANEL_COMMANDS.has(lower.split(/\s+/)[0]);
  if (!session && !isStart && !panelCommand && lower !== "/salir") return null;
  if (!canOnboard(from)) return null;

  const store = getStoreByOwner(from);

  // Fuera del panel (modo cliente): un comando de su tienda lo regresa al panel; /salir explica dónde está
  if (!session && !isStart) {
    if (!store) return null;
    if (lower === "/salir") return [`Ya estás en el chat normal, viendo *${store.name}* como cliente. Para volver a tu panel: /vender`];
    save(from, "panel", {});
    session = load(from);
  }

  // ── Comandos que valen en cualquier paso
  if (isStart) {
    if (store) {
      save(from, "panel", {});
      return [await panel(store)];
    }
    if (session) return ["Seguimos donde te quedaste 🙂", prompt(session.step, session.draft, from)];
    if (listStoresByStatus("draft").length + listStoresByStatus("pending").length >= maxDrafts()) {
      return ["Por ahora no estamos recibiendo tiendas nuevas. Inténtalo más tarde 🙏"];
    }
    save(from, "name", {});
    return [
      "¡Vamos a crear tu tienda! 🏪 Son unas preguntas rápidas; nada se publica hasta que lo revisemos juntos.\nEn cualquier momento: /salir para pausar, /cancelar para borrar.",
      prompt("name", {}),
    ];
  }
  if (lower === "/salir") {
    if (store) end(from);
    else if (session) save(from, session.step, session.draft); // se conserva para retomarla con /vender
    return ["Listo, volviste al chat normal. Para seguir con tu tienda escribe /vender."];
  }
  if (lower === "/cancelar") {
    if (store?.status === "published") return ["Tu tienda ya está publicada; no se puede borrar desde el chat. Escríbenos si necesitas darla de baja."];
    if (store && !deleteUnpublishedStore(store.id)) return ["No pude borrarla porque ya tiene pedidos pagados. Escríbenos para ayudarte."];
    end(from);
    if (store) void refreshOwnerMenu(from, false);
    return ["Borré tu borrador. Si quieres empezar de nuevo, escribe /vender."];
  }

  const { step, draft } = session!;

  // ── Comandos del panel (tienda ya creada)
  if (store && message.startsWith("/")) {
    if (lower === "/reembolso" || lower.startsWith("/reembolso ")) return [await refundCommand(store, message)];
    if (lower === "/quitar" || lower.startsWith("/quitar ")) return [removeProduct(store, message.slice("/quitar".length).trim())];
    if (lower === "/terminos") {
      return [termsAccepted(store.id) === TERMS_VERSION ? `Ya aceptaste los términos vigentes (versión ${TERMS_VERSION}) 🙂 Aviso de privacidad: ${PRIVACY_URL}` : TERMS_UPDATE_TEXT];
    }
    if (lower === "/terminos acepto") {
      acceptTerms(store.id);
      return [`✅ Listo: aceptaste los términos (versión ${TERMS_VERSION}). Gracias 🙂`, await panel(getStore(store.id)!)];
    }
    const accepted = lower === "/enviar acepto";
    switch (accepted ? "/enviar" : lower) {
      case "/probar":
        setCustomerStore(from, store.id);
        clearHistory(from);
        end(from);
        return [
          `Ahora estás hablando con *${store.name}* como si fueras un cliente 🛒 Pide algo para probar.\n\n` +
            "Mientras pruebas, cada respuesta trae un recordatorio. Para volver a tu panel: /vender (o cualquier comando de tu menú «/»).",
        ];
      case "/productos":
      case "/agregar": {
        const mode = lower === "/agregar" ? "merge" : "replace";
        const next: Draft = { businessType: store.profile.businessType, fulfillment: store.profile.fulfillment, currency: store.profile.currency, catalogMode: mode };
        save(from, "catalog", next);
        return [prompt("catalog", next)];
      }
      case "/perfil": {
        const current = { businessType: store.profile.businessType, businessLabel: store.profile.businessLabel, currency: store.profile.currency };
        save(from, "type", current);
        return [prompt("type", current)];
      }
      case "/ventas":
        return [await salesReport(store)];
      case "/wallet": {
        const link = createWalletLink(from, store.name, store.id);
        return [
          "Abre este link *desde el navegador de la wallet* que quieres usar y firma el mensaje (no cuesta gas):\n\n" +
            `${walletLinkUrl(link)}\n\n` +
            "• Si firmas con la misma wallet que ya tienes, solo queda marcada como firmada.\n" +
            "• Si firmas con otra, primero reparto lo pendiente a tu wallet actual y luego tus cobros van a la nueva." +
            (store.status === "published" ? " Como tu tienda está publicada, el cambio lo revisamos antes de aplicarlo." : "") +
            `\n\nEl link dura ${WALLET_LINK_MINUTES} min.`,
        ];
      }
      case "/enviar": {
        if (store.status !== "draft") return [`Tu tienda está ${STATUS_LABEL[store.status].toLowerCase()}.`];
        if (listProducts(store.id).length === 0) return ["Tu tienda no tiene productos. Agrégalos con /productos."];
        if (!accepted) return [TERMS_TEXT];
        const admin = adminId();
        if (!admin) return ["Ahora mismo no hay quién revise tiendas. Inténtalo más tarde 🙏"];
        acceptTerms(store.id);
        setStoreStatus(store.id, "pending");
        enqueueNotification(`store-review:${store.id}:${Date.now()}`, admin, summaryForAdmin(getStore(store.id)!));
        end(from);
        return ["📨 ¡Enviada! La revisamos y te aviso por aquí en cuanto esté publicada. Mientras, puedes probarla con /vender → /probar."];
      }
      default:
        return [await panel(store)];
    }
  }

  // /wallet en el paso de la wallet: link nuevo (el anterior venció o se perdió)
  if (lower === "/wallet" && (step === "wallet" || step === "walletConfirm")) return [prompt("wallet", draft, from)];

  // Un comando a mitad del alta no se toma como respuesta (por ejemplo "/probar" como horario)
  if (message.startsWith("/") && step !== "panel") {
    return ["Ese comando no aplica en este paso. Termina de responder, o usa /salir para pausar o /cancelar para borrar.", prompt(step, draft, from)];
  }

  // ── Respuestas a cada paso
  switch (step) {
    case "panel":
      return store ? [await panel(store)] : (end(from), ["Escribe /vender para crear tu tienda."]);

    case "name": {
      if (message.length < 2 || message.length > 80 || message.startsWith("/")) return ["El nombre va de 2 a 80 caracteres. ¿Cómo se llama tu negocio?"];
      save(from, "type", { ...draft, name: message });
      return [prompt("type", draft)];
    }

    case "type": {
      if (draft.businessType && /^igual\.?$/i.test(message)) {
        save(from, "currency", draft);
        return [prompt("currency", draft)];
      }
      const index = /^\d+$/.test(message) ? Number(message) - 1 : -1;
      const listed = TYPE_ORDER[index] ?? TYPE_ORDER.find((t) => normalizeName(BUSINESS_TYPES[t]) === normalizeName(message));
      if (listed) {
        save(from, "currency", { ...draft, businessType: listed, businessLabel: "" });
        return [prompt("currency", draft)];
      }
      if (/^\d+$/.test(message)) return [`Elige un número del 1 al ${TYPE_ORDER.length} o escribe tu giro con tus palabras.`, prompt("type", draft)];
      const label = message.replace(/\s+/g, " ").trim();
      if (label.length < 3 || label.length > 60 || label.startsWith("/")) return ["Tu giro va de 3 a 60 caracteres (por ejemplo: diseño web).", prompt("type", draft)];
      save(from, "currency", { ...draft, businessType: "otro", businessLabel: label });
      return [`Listo: *${label}*.`, prompt("currency", draft)];
    }

    case "currency": {
      const options = currencyOptions();
      let currency: Currency | undefined;
      if (draft.currency && /^igual\.?$/i.test(message)) currency = draft.currency;
      else if (/^\d+$/.test(message)) currency = options[Number(message) - 1];
      else {
        const code = message.trim().toUpperCase();
        currency = isCurrency(code) && options.includes(code) ? code : options.find((c) => normalizeName(CURRENCIES[c].name) === normalizeName(message));
      }
      if (!currency) return [`Elige un número del 1 al ${options.length}.`, prompt("currency", draft)];
      const next = { ...draft, currency };
      save(from, "fulfillment", next);
      // Cambiar la moneda no toca los precios guardados: se cobran en USDC y se quedan igual
      const changed = store && store.profile.currency !== currency
        ? `Listo: tus precios nuevos van en ${CURRENCIES[currency].name}. Los productos que ya tienes no cambian de precio (están guardados en USDC).`
        : "";
      return changed ? [changed, prompt("fulfillment", next)] : [prompt("fulfillment", next)];
    }

    case "fulfillment": {
      const fulfillment = /^[1-5]$/.test(message) ? FULFILLMENT_ORDER[Number(message) - 1] : undefined;
      if (!fulfillment) return ["Responde con un número del 1 al 5.", prompt("fulfillment", draft)];
      const next = { ...draft, fulfillment, address: undefined, deliveryArea: undefined };
      save(from, afterFulfillment(next), next);
      return [prompt(afterFulfillment(next), next)];
    }

    case "address": {
      if (message.length < 5 || message.length > 200) return ["La dirección va de 5 a 200 caracteres.", prompt("address", draft)];
      const next = { ...draft, address: message };
      const after: Step = draft.fulfillment === "both" ? "deliveryArea" : "hours";
      save(from, after, next);
      return [prompt(after, next)];
    }

    case "deliveryArea": {
      if (message.length < 3 || message.length > 200) return ["La zona va de 3 a 200 caracteres.", prompt("deliveryArea", draft)];
      save(from, "hours", { ...draft, deliveryArea: message });
      return [prompt("hours", draft)];
    }

    case "hours": {
      if (!SKIP.test(message) && message.length > 120) return ["El horario va en máximo 120 caracteres.", prompt("hours", draft)];
      save(from, "prep", { ...draft, hours: SKIP.test(message) ? "" : message });
      return [prompt("prep", draft)];
    }

    case "prep": {
      let prepMinutes: number | undefined;
      if (!SKIP.test(message)) {
        prepMinutes = parseLeadTime(message);
        if (prepMinutes === undefined) return ["No entendí el tiempo. Escríbelo así: *20 min*, *2 horas* o *3 días* (hasta 60 días), o *saltar*."];
      }
      const next = { ...draft, prepMinutes };
      const check = validateProfile(profileFrom(next));
      if (!check.ok) return [`Algo no cuadra: ${check.problems.join("; ")}`, prompt("fulfillment", next)];

      // Editando el perfil de una tienda que ya existe: se guarda y vuelve al panel
      if (store) {
        const saved = setStoreProfile(store.id, { ...store.profile, ...(profileFrom(next) as object), description: store.profile.description, tone: store.profile.tone });
        if (!saved.ok) return [`No se guardó: ${saved.problems.join("; ")}`];
        const note = backToDraftIfPending(store);
        save(from, "panel", {});
        return [`✅ Perfil actualizado.${note}`, await panel(getStore(store.id)!)];
      }
      save(from, "wallet", next);
      return [prompt("wallet", next, from)];
    }

    case "wallet":
    case "walletConfirm": {
      // La wallet ya no se pega: se confirma firmando desde el link (así se prueba que es suya)
      const pasted = !walletProblem(message);
      return [
        (pasted ? "Ya no hace falta pegar la dirección: " : "") +
          "para seguir, abre el link que te mandé desde el navegador de tu wallet y firma. ¿Venció o lo perdiste? Escribe /wallet y te mando otro.",
      ];
    }

    case "catalog": {
      const parsed = parseCatalogLines(message, undefined, draft.currency ?? "MXN");
      if (!parsed.ok) {
        const hint = message.length >= NEAR_TELEGRAM_LIMIT ? `\n\n${SPLIT_HINT}` : "";
        return [`Hay algo que corregir (no guardé nada):\n• ${parsed.problems.join("\n• ")}${hint}\n\nMándame la lista otra vez.`];
      }
      save(from, "catalogConfirm", { ...draft, catalog: parsed.items });
      return [catalogPreview(parsed.items, message, draft.catalogMode, draft.currency)];
    }

    case "catalogConfirm": {
      if (!YES.test(message)) {
        // Lo que no sea un "sí" se toma como la lista corregida
        const parsed = parseCatalogLines(message, undefined, draft.currency ?? "MXN");
        if (!parsed.ok) return [`Hay algo que corregir (no guardé nada):\n• ${parsed.problems.join("\n• ")}\n\nO responde *sí* para guardar la lista anterior.`];
        save(from, "catalogConfirm", { ...draft, catalog: parsed.items });
        return [catalogPreview(parsed.items, message, draft.catalogMode, draft.currency)];
      }
      const items = draft.catalog ?? [];

      // Tienda existente: reemplaza su catálogo (lo que no venga se desactiva)
      if (store) {
        const mode = draft.catalogMode ?? "replace";
        const before = listProducts(store.id);
        const changes = catalogChanges(before, items, mode);
        const preview = savePreview({ storeId: store.id, source: "chat", currency: draft.currency ?? store.profile.currency, items });
        const result = applyCatalog(preview.id, mode);
        notifyCatalogChange(store, before, changes);
        const note = backToDraftIfPending(store);
        save(from, "panel", {});
        const summary =
          mode === "merge"
            ? `✅ Listo: ${result.added} nuevos y ${result.updated} actualizados. Tus demás productos siguen igual.`
            : `✅ Productos guardados: ${result.added} nuevos, ${result.updated} actualizados, ${result.deactivated} quitados.`;
        return [`${summary}${note}`, await panel(getStore(store.id)!)];
      }

      // Tienda nueva: se crea como borrador con su perfil y productos
      const created = createStore({
        id: slugFor(draft.name ?? ""),
        name: draft.name ?? "",
        merchant: draft.wallet ?? "",
        profile: profileFrom(draft),
        status: "draft",
        owner: from,
      });
      if (!created.ok) {
        save(from, "name", {});
        return [`No pude crear la tienda: ${created.problems.join("; ")}. Empecemos de nuevo.`, prompt("name", {})];
      }
      if (draft.walletVerified) setWalletVerified(created.store.id);
      void refreshOwnerMenu(from, true); // su menú «/» pasa a mostrar los comandos de la tienda
      applyCatalog(savePreview({ storeId: created.store.id, source: "chat", currency: draft.currency ?? "MXN", items }).id, "merge");
      save(from, "panel", {});
      return [
        `🎉 ¡Tu tienda quedó como borrador! Solo tú la ves por ahora.\n\nPruébala con /probar (pide algo como si fueras cliente) y cuando te guste, mándala a revisión con /enviar.`,
        await panel(getStore(created.store.id)!),
      ];
    }
  }
  return null;
}

// ─────────────── Wallet firmada (llega desde la página /wallet/<token>) ───────────────

function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function notifyWalletChanged(store: Store, oldAddress: string, splitTx?: string): void {
  if (!store.owner) return;
  enqueueNotification(
    `wallet-changed:${store.id}:${Date.now()}`,
    store.owner,
    `✅ Listo: los cobros de *${store.name}* ahora llegan a ${shortAddress(store.merchant_address)}.` +
      (splitTx ? `\n\nAntes repartí lo pendiente a tu wallet anterior (${shortAddress(oldAddress)}).` : "")
  );
}

/**
 * Sigue el flujo después de una firma válida y devuelve lo que la página le muestra al comerciante.
 * Alta: guarda la wallet y pasa a los productos. Cambio: lo aplica (o lo manda a revisión si la
 * tienda está publicada). Misma wallet: solo la marca como firmada.
 */
export async function onWalletVerified(link: WalletLink): Promise<{ ok: boolean; message: string }> {
  const address = link.address!;

  // Alta de una tienda nueva
  if (!link.store_id) {
    const session = load(link.owner);
    if (!session || (session.step !== "wallet" && session.step !== "walletConfirm") || getStoreByOwner(link.owner)) {
      markWalletLink(link.token, "rejected");
      return { ok: false, message: "Tu alta ya no está esperando la wallet. Escribe /vender en el chat para ver dónde vas." };
    }
    const next: Draft = { ...session.draft, wallet: address, walletVerified: true };
    save(link.owner, "catalog", next);
    markWalletLink(link.token, "applied");
    enqueueNotification(`wallet-ok:${link.token}`, link.owner, `✅ Wallet verificada: ${shortAddress(address)}\n\n${prompt("catalog", next)}`);
    return { ok: true, message: "✅ Wallet verificada. Regresa al chat para seguir con tus productos." };
  }

  const store = getStore(link.store_id);
  if (!store || store.owner !== link.owner) {
    markWalletLink(link.token, "rejected");
    return { ok: false, message: "Esta tienda ya no está a tu nombre." };
  }

  // Misma wallet: solo queda firmada
  if (store.merchant_address.toLowerCase() === address.toLowerCase()) {
    setWalletVerified(store.id);
    markWalletLink(link.token, "applied");
    enqueueNotification(`wallet-ok:${link.token}`, link.owner, `✅ Tu wallet ${shortAddress(address)} quedó firmada.`);
    return { ok: true, message: "✅ Tu wallet quedó firmada. Puedes regresar al chat." };
  }

  // Tienda publicada: el cambio lo revisa el administrador antes de aplicarlo
  if (store.status === "published") {
    const admin = adminId();
    if (!admin) {
      markWalletLink(link.token, "rejected");
      return { ok: false, message: "Ahora mismo no hay quién revise el cambio. Intenta más tarde." };
    }
    enqueueNotification(
      `wallet-review:${link.token}`,
      admin,
      [
        `🔑 *Cambio de wallet por revisar:* ${store.name} (${store.id})`,
        `Dueño: ${store.owner}`,
        `Actual: ${store.merchant_address}`,
        `Nueva (firmada): ${address}`,
        "",
        `/aprobarwallet ${store.id}`,
        `/rechazarwallet ${store.id} <motivo>`,
      ].join("\n")
    );
    enqueueNotification(`wallet-sent:${link.token}`, link.owner, `📨 Recibí la firma de ${shortAddress(address)}. Como tu tienda está publicada, revisamos el cambio y te aviso por aquí.`);
    return { ok: true, message: "📨 Firma recibida. Revisamos el cambio y te avisamos en el chat." };
  }

  // Borrador o en revisión: se aplica ya
  const result = await applyWalletChange(link.token);
  if (!result.ok) {
    markWalletLink(link.token, "rejected");
    return { ok: false, message: `${result.error} Pide otro link con /wallet.` };
  }
  const note = backToDraftIfPending(store);
  notifyWalletChanged(result.store, result.oldAddress, result.splitTx);
  if (note) enqueueNotification(`wallet-draft:${link.token}`, link.owner, note.trim());
  return { ok: true, message: "✅ Wallet cambiada. Regresa al chat." };
}

// ─────────────── Términos aceptados ───────────────

{
  const cols = db.prepare("PRAGMA table_info(stores)").all() as unknown as { name: string }[];
  if (!cols.some((c) => c.name === "terms_version")) db.exec("ALTER TABLE stores ADD COLUMN terms_version TEXT");
  if (!cols.some((c) => c.name === "terms_accepted_at")) db.exec("ALTER TABLE stores ADD COLUMN terms_accepted_at TEXT");
}

function acceptTerms(storeId: string): void {
  db.prepare("UPDATE stores SET terms_version = ?, terms_accepted_at = datetime('now') WHERE id = ?").run(TERMS_VERSION, storeId);
}

/**
 * Avisa una sola vez a los dueños de tiendas en revisión o publicadas que aceptaron una versión anterior
 * de los términos (la clave del aviso lleva la versión). Sus tiendas siguen vendiendo mientras tanto.
 */
export function notifyTermsUpdate(): number {
  const stale = db
    .prepare("SELECT id, name, owner FROM stores WHERE status != 'draft' AND owner IS NOT NULL AND (terms_version IS NULL OR terms_version != ?)")
    .all(TERMS_VERSION) as { id: string; name: string; owner: string }[];
  let sent = 0;
  for (const s of stale) {
    const body = `📄 Actualizamos los términos de Kanjō y publicamos el aviso de privacidad (${PRIVACY_URL}). Tu tienda *${s.name}* sigue vendiendo como siempre; revísalos y acéptalos desde tu panel con /terminos.`;
    if (enqueueNotification(`terms:${TERMS_VERSION}:${s.id}`, s.owner, body)) sent++;
  }
  return sent;
}

/** Versión aceptada, o null si nunca los aceptó. */
export function termsAccepted(storeId: string): string | null {
  const row = db.prepare("SELECT terms_version AS v FROM stores WHERE id = ?").get(storeId) as { v: string | null } | undefined;
  return row?.v ?? null;
}

// ─────────────── /ventas ───────────────

/** Resumen de ventas para el comerciante: ventanas móviles, más vendidos y lo que falta repartir del vault. */
async function salesReport(store: Store): Promise<string> {
  const sales = salesSummary(store.id);
  const lines = [`📊 *Ventas de ${store.name}*`, ""];
  for (const w of sales.windows) {
    const avg = w.orders ? ` · ticket promedio ${formatUsdc(Math.round(w.totalAtomic / w.orders))} USDC` : "";
    lines.push(`*${w.label}:* ${w.orders} ${w.orders === 1 ? "pedido" : "pedidos"} · ${formatUsdc(w.totalAtomic)} USDC${avg}`);
  }
  lines.push(`*Desde que abriste:* ${sales.allTime.orders} ${sales.allTime.orders === 1 ? "pedido" : "pedidos"} · ${formatUsdc(sales.allTime.totalAtomic)} USDC`);
  if (sales.top.length) {
    lines.push("", "*Lo más vendido (30 días):*");
    for (const t of sales.top) lines.push(`• ${t.name} — ${formatQuantity(t.quantity, t.unit)} · ${formatUsdc(t.totalAtomic)} USDC`);
  }
  if (sales.refundsAllTime.count) {
    lines.push(
      "",
      `↩️ Reembolsado: ${formatUsdc(sales.refunds30d.totalAtomic)} USDC en 30 días · ${formatUsdc(sales.refundsAllTime.totalAtomic)} USDC desde que abriste`
    );
  }
  if (sales.unpaidOpen) lines.push("", `⏳ Pedidos esperando pago: ${sales.unpaidOpen}`);
  if (sales.stockIssues30d) lines.push(`⚠️ Pedidos pagados con faltante de stock (30 días): ${sales.stockIssues30d}. Resuélvelos con tu cliente.`);
  try {
    const pending = await vaultPendingAtomic(store.merchant_address);
    lines.push(
      "",
      pending > 0n
        ? `💰 *Por repartir en tu vault:* ${formatUsdc(Number(pending))} USDC (el 98.5 % es tuyo; se reparte por lotes)`
        : "💰 Tu vault no tiene nada pendiente: todo lo cobrado ya se repartió."
    );
  } catch {
    lines.push("", "💰 Ahora no pude leer tu vault; inténtalo en un rato.");
  }
  return lines.join("\n");
}

// ─────────────── /reembolso ───────────────

const EXPLORER = NETWORK_CONFIG.explorer;

/**
 * Reembolsos sin custodia: el comercio envía USDC desde su wallet a la que pagó y Kanjō lo verifica.
 *   /reembolso                  → pedidos a los que les falta por reembolsar
 *   /reembolso <pedido>         → cuánto, a qué wallet y cómo
 *   /reembolso <pedido> <tx>    → verifica la transacción, la registra y avisa al cliente
 */
async function refundCommand(store: Store, message: string): Promise<string> {
  const [, orderId, tx] = message.trim().split(/\s+/);
  if (!orderId) {
    const open = refundableOrders(store.id);
    const list = open.length
      ? `Pedidos pagados (30 días):\n${open.map((r) => `• ${r.orderId} — ${formatUsdc(r.remainingAtomic)} USDC${r.refundedAtomic ? " por reembolsar" : ""}`).join("\n")}`
      : "No tienes pedidos pagados en los últimos 30 días por reembolsar.";
    return `↩️ *Reembolsos*\n\nEl dinero lo devuelves tú desde tu wallet; yo lo verifico en la red y le aviso a tu cliente.\n\n${list}\n\nEscribe /reembolso <pedido> para ver a qué wallet enviarlo.`;
  }
  if (!tx) {
    const info = refundInfo(store.id, orderId);
    if (!info) return "No encuentro ese pedido pagado en tu tienda. Usa /reembolso para ver tus pedidos.";
    if (info.remainingAtomic === 0) return `El pedido ${info.orderId} ya está reembolsado por completo.`;
    if (info.payers.length === 0) return `No tengo la wallet que pagó el pedido ${info.orderId}, así que no puedo verificar un reembolso. Escríbenos.`;
    return [
      `↩️ *Reembolso del pedido ${info.orderId}*`,
      "",
      `Cobrado: ${formatUsdc(info.paidAtomic)} USDC${info.refundedAtomic ? ` · ya reembolsado: ${formatUsdc(info.refundedAtomic)} USDC` : ""}`,
      `Puedes devolver hasta: *${formatUsdc(info.remainingAtomic)} USDC* (todo o una parte)`,
      "",
      `1. Desde tu wallet *${shortAddress(store.merchant_address)}*, envía USDC en Avalanche a la wallet con la que pagó tu cliente:`,
      info.payers.join("\n"),
      "2. Copia el hash de la transacción (empieza con 0x).",
      `3. Escribe: /reembolso ${info.orderId} <hash>`,
      "",
      "Verifico la transacción en la red y le aviso a tu cliente. No sirve enviarlo desde un exchange: debe salir de la wallet de tu tienda.",
    ].join("\n");
  }
  const result = await recordRefund(store.id, orderId, tx);
  if (!result.ok) return result.error;
  return (
    `✅ Reembolso registrado: ${formatUsdc(result.amountAtomic)} USDC del pedido ${result.orderId}` +
    (result.complete ? " (reembolsado por completo)." : `. Llevas ${formatUsdc(result.refundedAtomic)} USDC reembolsados.`) +
    (result.excessAtomic > 0
      ? `\nLa transacción mandó ${formatUsdc(result.excessAtomic)} USDC más de lo que faltaba por devolver: eso no cuenta como reembolso de este pedido.`
      : "") +
    (result.customerNotified ? "\nYa le avisé a tu cliente." : "\nTu cliente compró por la web o con un agente de IA, así que no tengo un chat para avisarle.") +
    `\n\nComprobante: ${EXPLORER}/tx/${tx.toLowerCase()}`
  );
}

// ─────────────── /quitar ───────────────

/** Quita un producto por su nombre (o el principio de su nombre, si solo hay uno así). Sin borrar ventas. */
function removeProduct(store: Store, name: string): string {
  const products = listProducts(store.id);
  if (!name) {
    if (!products.length) return "Tu tienda no tiene productos todavía. Súmalos con /agregar.";
    return `¿Cuál quito? Escríbelo así: /quitar <nombre>\n\nTus productos:\n${products.slice(0, 40).map((p) => `• ${p.name}`).join("\n")}`;
  }
  const key = normalizeName(name);
  const exact = products.filter((p) => normalizeName(p.name) === key);
  const partial = exact.length ? exact : products.filter((p) => normalizeName(p.name).startsWith(key));
  if (partial.length === 0) return `No encuentro «${name}» en tus productos. Escribe /quitar para ver la lista.`;
  if (partial.length > 1) return `Hay varios que empiezan así:\n${partial.slice(0, 10).map((p) => `• ${p.name}`).join("\n")}\n\nEscribe el nombre completo.`;
  const product = partial[0];
  if (products.length === 1 && store.status === "published") return "Es tu único producto: tu tienda quedaría vacía. Suma otro con /agregar antes de quitar este.";
  db.prepare("UPDATE products SET active = 0 WHERE id = ? AND store_id = ?").run(product.id, store.id);
  notifyCatalogChange(store, products, { added: [], priced: [], removed: [product.name] });
  const note = backToDraftIfPending(store);
  return `✅ Quité «${product.name}». Las ventas que ya tenía se conservan.${note}`;
}
