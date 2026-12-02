import { NETWORK_CONFIG } from "./network.js";
import { fulfillmentLine } from "./store-profile.js";
import { db } from "./db.js";
import { getOrder, getStore, type StockShortage } from "./store.js";
import { formatUsdc } from "./money.js";
import { formatQuantity, itemLabel } from "./units.js";
import { enqueueNotification } from "./outbox.js";
import { isTelegramCustomer } from "./telegram.js";

const MERCHANT_WA_ID = process.env.MERCHANT_WA_ID ?? "";

/** A quién avisar de los pedidos de una tienda: su contacto (dueño del alta por chat) o MERCHANT_WA_ID. */
export function merchantContact(store: { contact: string | null } | undefined): string {
  return store?.contact || MERCHANT_WA_ID;
}
const EXPLORER = NETWORK_CONFIG.explorer;

function parseShortages(raw: string | null): StockShortage[] {
  if (!raw) return [];
  try {
    return JSON.parse(raw) as StockShortage[];
  } catch {
    return [];
  }
}

/** Clientes del canal web (`web-…`): no tienen WhatsApp; ven la confirmación en la página de pago. */
export function isWebCustomer(waId: string): boolean {
  return waId.startsWith("web-");
}

/** Clientes que compran a través de un agente de IA por MCP. Tampoco tienen WhatsApp. */
export function isAgentCustomer(waId: string): boolean {
  return waId.startsWith("mcp-");
}

/** Clientes del chat de prueba por HTTP (`dev-…`, solo con DEV_CHAT_TOKEN). */
export function isDevCustomer(waId: string): boolean {
  return waId.startsWith("dev-");
}

/** Remitente de /dev/chat: siempre con prefijo "dev-" y solo letras, números y guiones. */
export function devChatSender(requested: string | undefined): string {
  const clean = (requested ?? "").replace(/[^a-z0-9-]/gi, "").slice(0, 40);
  return `dev-${clean || "tester"}`;
}

/** Clientes sin un canal directo de mensajes: a ellos no se les envían avisos. */
export { customerName };
export function hasNoDirectChannel(waId: string): boolean {
  return isWebCustomer(waId) || isAgentCustomer(waId) || isDevCustomer(waId);
}

/** Cómo se muestra el cliente en los avisos a la tienda. */
function customerLabel(waId: string): string {
  if (isWebCustomer(waId)) return `${customerName(waId)} (canal web)`;
  if (isAgentCustomer(waId)) return `${customerName(waId)} (agente de IA por MCP)`;
  if (isTelegramCustomer(waId)) return `${customerName(waId)} (Telegram)`;
  return `${customerName(waId)} (+${waId})`;
}

function customerName(waId: string): string {
  const row = db.prepare("SELECT name FROM customers WHERE wa_id = ?").get(waId) as
    | { name: string }
    | undefined;
  return row?.name || "Sin nombre";
}

/** Encola los avisos de pedido pagado (cliente y tienda). Devuelve cuántos son nuevos. */
export function enqueueOrderPaid(orderId: string): number {
  const found = getOrder(orderId);
  if (!found || found.order.status !== "paid") return 0;

  const { order, items } = found;
  const store = getStore(order.store_id);
  const shortages = parseShortages(order.stock_issue);
  const lines = items.map((i) => `• ${itemLabel(i.name, i.quantity, i.unit)}`).join("\n");
  const total = formatUsdc(order.total_atomic);
  let queued = 0;

  // 1) Cliente
  const customerWarning =
    shortages.length > 0
      ? "\n\n⚠️ Algunos productos se agotaron justo antes de tu pago. La tienda te contactará para ofrecerte un cambio o un reembolso."
      : "";

  if (
    !hasNoDirectChannel(order.customer_wa_id) &&
    enqueueNotification(
      `order-paid:${order.id}:customer`,
      order.customer_wa_id,
      `✅ *¡Pago recibido!*\n\nPedido *${order.id}*\n${lines}\n*Total:* ${total} USDC\n\n${store ? `${fulfillmentLine(store.profile)}\n\n` : ""}${customerRelayHint(order.id, store?.profile.fulfillment)}Gracias por tu compra en ${store?.name ?? "la tienda"} 🙌${customerWarning}`
    )
  ) {
    queued++;
  }

  // 2) Tienda
  const merchant = merchantContact(store);
  if (merchant) {
    const merchantWarning =
      shortages.length > 0
        ? `\n\n⚠️ *Atención: pagado sin stock suficiente*\n${shortages
            .map((s) => `• ${s.name}: pidió ${formatQuantity(s.requested, s.unit ?? "pieza")}, quedaban ${formatQuantity(s.available, s.unit ?? "pieza")}`)
            .join("\n")}\nContacta al cliente para un cambio o reembolso.`
        : "";

    if (
      enqueueNotification(
        `order-paid:${order.id}:merchant`,
        merchant,
        `🛒 *Nuevo pedido pagado* · ${order.id}${store ? ` · ${store.name}` : ""}\n\n${lines}\n*Total:* ${total} USDC\n*Cliente:* ${customerLabel(order.customer_wa_id)}\n\nComprobante: ${EXPLORER}/tx/${order.payment_tx}${merchantWarning}${relayHint(order.id, order.customer_wa_id, store?.profile.fulfillment)}`
      )
    ) {
      queued++;
    }
  }

  return queued;
}

/** Encola los avisos de un pago adicional sobre un pedido ya pagado. */
export function enqueueDuplicatePayment(orderId: string, paymentTx: string, amountAtomic: number): void {
  const found = getOrder(orderId);
  if (!found) return;

  const { order } = found;
  const amount = formatUsdc(amountAtomic);
  const store = getStore(order.store_id);

  if (!hasNoDirectChannel(order.customer_wa_id)) {
    enqueueNotification(
      `duplicate:${paymentTx}:customer`,
      order.customer_wa_id,
      `⚠️ Recibimos un pago adicional de ${amount} USDC para tu pedido *${order.id}*, que ya estaba pagado. La tienda te lo reembolsará.`
    );
  }

  if (merchantContact(store)) {
    enqueueNotification(
      `duplicate:${paymentTx}:merchant`,
      merchantContact(store),
      `⚠️ *Pago duplicado* · ${order.id}${store ? ` · ${store.name}` : ""}\n\nSe recibió otro pago de ${amount} USDC para un pedido ya pagado.\n*Cliente:* ${customerLabel(order.customer_wa_id)}\nReembolsa al cliente.\n\nComprobante: ${EXPLORER}/tx/${paymentTx}`
    );
  }
}

/**
 * Al arrancar: encola los avisos de pedidos pagados recientemente que no alcanzaron
 * a encolarse (por ejemplo, si el servidor se reinició justo después del pago).
 */
export function recoverPaidNotifications(hours = 24): number {
  const rows = db
    .prepare("SELECT id FROM orders WHERE status = 'paid' AND paid_at >= datetime('now', ?)")
    .all(`-${hours} hours`) as unknown as { id: string }[];

  let recovered = 0;
  for (const row of rows) recovered += enqueueOrderPaid(row.id);
  return recovered;
}
/** Avisa al cliente de un reembolso verificado. Devuelve false si el cliente no tiene un chat donde avisarle. */
export function enqueueRefund(orderId: string, tx: string, amountAtomic: number, complete: boolean): boolean {
  const found = getOrder(orderId);
  if (!found || hasNoDirectChannel(found.order.customer_wa_id)) return false;
  const store = getStore(found.order.store_id);
  enqueueNotification(
    `refund:${tx}:customer`,
    found.order.customer_wa_id,
    `↩️ *${complete ? "Reembolso" : "Reembolso parcial"}* · pedido *${orderId}*\n\n${store?.name ?? "La tienda"} te devolvió ${formatUsdc(amountAtomic)} USDC a la wallet con la que pagaste.\n\nComprobante: ${EXPLORER}/tx/${tx}`
  );
  return true;
}

/** Cómo escribirle al cliente desde el aviso de pedido pagado (más directo si hay que coordinar la entrega). */
function relayHint(orderId: string, customerId: string, fulfillment: string | undefined): string {
  if (hasNoDirectChannel(customerId)) return "";
  const coordinate = fulfillment === "online" || fulfillment === "arrange";
  return coordinate
    ? `\n\n👉 *Escríbele a tu cliente para entregarle:*\n/mensaje ${orderId} tu mensaje`
    : `\n\nPara escribirle a tu cliente: /mensaje ${orderId} tu mensaje`;
}

/** En entregas en línea o a coordinar, el cliente sabe cómo escribirle a la tienda. */
function customerRelayHint(orderId: string, fulfillment: string | undefined): string {
  return fulfillment === "online" || fulfillment === "arrange" ? `Para escribirle a la tienda: /responder ${orderId} tu mensaje\n\n` : "";
}
