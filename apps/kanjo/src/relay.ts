/**
 * Mensajes entre la tienda y su cliente sobre un pedido, a través del bot.
 *
 *   La tienda:   /mensaje <pedido> <texto>    → le llega al cliente
 *   El cliente:  /responder <pedido> <texto>  → le llega a la tienda
 *
 * Así una tienda en línea o "a coordinar" puede entregar sin que nadie comparta su teléfono ni su
 * usuario. Solo el dueño (o el contacto) de la tienda del pedido y el cliente que lo hizo pueden
 * escribir, solo sobre pedidos pagados (lo demás lo resuelve el agente), con un tope diario por pedido.
 */
import { db } from "./db.js";
import { enqueueNotification } from "./outbox.js";
import { getOrder, getStore } from "./store.js";
import { customerName, hasNoDirectChannel, merchantContact } from "./notify.js";

export const RELAY_MAX_CHARS = 1000;
export const RELAY_PER_DAY = 30;

db.exec(`
  CREATE TABLE IF NOT EXISTS order_messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id   TEXT NOT NULL REFERENCES orders(id),
    sender     TEXT NOT NULL CHECK (sender IN ('store', 'customer')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_order_messages ON order_messages (order_id, sender, created_at);
`);

/** "/mensaje 802c7725 hola" → { orderId: "802C7725", text: "hola" }. */
export function parseRelay(text: string, command: "mensaje" | "responder"): { orderId?: string; text: string } | null {
  const m = text.trim().match(new RegExp(`^\\/${command}(?:@\\w+)?(?:\\s+(\\S+))?(?:\\s+([\\s\\S]*))?$`, "i"));
  if (!m) return null;
  return { orderId: m[1]?.toUpperCase(), text: (m[2] ?? "").trim() };
}

function check(orderId: string, sender: "store" | "customer", text: string): string | null {
  if (!text) return null;
  if (text.length > RELAY_MAX_CHARS) return `El mensaje es muy largo (${text.length} caracteres). Mándalo en ${RELAY_MAX_CHARS} o menos.`;
  const today = db
    .prepare("SELECT COUNT(*) AS n FROM order_messages WHERE order_id = ? AND sender = ? AND created_at > datetime('now', '-1 day')")
    .get(orderId, sender) as { n: number };
  if (Number(today.n) >= RELAY_PER_DAY) return `Ya se mandaron ${RELAY_PER_DAY} mensajes de este pedido hoy. Mañana puedes seguir.`;
  return null;
}

function record(orderId: string, sender: "store" | "customer"): number {
  return Number(db.prepare("INSERT INTO order_messages (order_id, sender) VALUES (?, ?)").run(orderId, sender).lastInsertRowid);
}

/** La tienda le escribe a su cliente. `from` = quien manda el comando. */
export function storeMessage(from: string, raw: string): string {
  const parsed = parseRelay(raw, "mensaje");
  if (!parsed) return "";
  if (!parsed.orderId || !parsed.text) return "Escríbelo así: /mensaje <pedido> tu mensaje\nEl número de pedido viene en el aviso de pedido pagado.";
  const found = getOrder(parsed.orderId);
  const store = found ? getStore(found.order.store_id) : undefined;
  if (!found || !store || (store.owner !== from && store.contact !== from)) return "No encuentro ese pedido en tus tiendas.";
  if (found.order.status !== "paid") return `El pedido ${found.order.id} todavía no está pagado. Los mensajes son para entregar pedidos pagados.`;
  if (hasNoDirectChannel(found.order.customer_wa_id)) return "Ese cliente compró por la web o con un agente de IA: no tengo un chat para escribirle.";
  const problem = check(found.order.id, "store", parsed.text);
  if (problem) return problem;
  const id = record(found.order.id, "store");
  enqueueNotification(
    `relay:${id}`,
    found.order.customer_wa_id,
    `💬 *${store.name}* sobre tu pedido *${found.order.id}*:\n\n${parsed.text}\n\nPara responder: /responder ${found.order.id} tu mensaje`
  );
  return `✅ Le mandé tu mensaje a ${customerName(found.order.customer_wa_id)} (pedido ${found.order.id}).`;
}

/** El cliente le responde a la tienda. */
export function customerReply(from: string, raw: string): string {
  const parsed = parseRelay(raw, "responder");
  if (!parsed) return "";
  if (!parsed.orderId || !parsed.text) return "Escríbelo así: /responder <pedido> tu mensaje\nEl número de pedido viene en tu confirmación de pago.";
  const found = getOrder(parsed.orderId);
  if (!found || found.order.customer_wa_id !== from) return "No encuentro ese pedido entre los tuyos.";
  if (found.order.status !== "paid") return `El pedido ${found.order.id} todavía no está pagado. Si tienes dudas antes de pagar, escríbelas aquí y te ayudo.`;
  const store = getStore(found.order.store_id);
  const contact = merchantContact(store);
  if (!store || !contact) return "No pude localizar a la tienda de ese pedido. Inténtalo más tarde.";
  const problem = check(found.order.id, "customer", parsed.text);
  if (problem) return problem;
  const id = record(found.order.id, "customer");
  enqueueNotification(
    `relay:${id}`,
    contact,
    `💬 *${customerName(from)}* sobre el pedido *${found.order.id}* (${store.name}):\n\n${parsed.text}\n\nPara contestar: /mensaje ${found.order.id} tu mensaje`
  );
  return `✅ Le mandé tu mensaje a *${store.name}*.`;
}
