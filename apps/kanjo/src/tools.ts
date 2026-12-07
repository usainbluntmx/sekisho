import type Anthropic from "@anthropic-ai/sdk";
import { createOrder, getOrder, getStore, isExpired, lineTotal, listProducts, orderTtlMinutes, type Order, type OrderItem } from "./store.js";
import { formatUsdc } from "./money.js";
import { approxLocal } from "./currency.js";
import { formatQuantity, fromBase } from "./units.js";
import { merchantText } from "./untrusted.js";

/** Líneas por pedido, igual que en MCP (place_order). */
export const MAX_ORDER_LINES = 30;

/** Línea de pedido para el agente: cantidad como la dice el cliente, unidad e importe. */
function lineForAgent(l: OrderItem) {
  return {
    name: merchantText(l.name, 120) ?? "",
    quantity: fromBase(l.quantity, l.unit),
    unit: l.unit,
    ...(l.unit === "kg" ? { weight: formatQuantity(l.quantity, l.unit) } : {}),
    unit_price_usdc: formatUsdc(l.unit_price_atomic),
    line_total_usdc: formatUsdc(lineTotal(l)),
  };
}

/** Estado para el agente: "expired" en vez de "cancelled" cuando venció sin pagarse. */
function statusForAgent(order: Order): string {
  return isExpired(order) ? "expired" : order.status;
}

// Sin barra final: con ella el link sería //pay/…, una ruta no canónica que responde 404
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");

export interface ToolContext {
  storeId: string;
  customerWaId: string;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
}

/** Link de pago con su token secreto. */
export function paymentUrl(order: Order): string | undefined {
  if (!order.pay_token) return undefined;
  return `${PUBLIC_BASE_URL}/pay/${order.id}?t=${order.pay_token}`;
}

export const TOOLS: Anthropic.Tool[] = [
  {
    name: "catalog_list",
    description:
      "Devuelve el catálogo actual de la tienda: id de producto, nombre, descripción, unidad (pieza o kg), precio en USDC y disponibilidad. " +
      "Si unit es \"kg\", el precio es por kilo y stock está en kg. Si viene unit_label (hora, servicio, sesión…), el precio es por esa unidad. stock \"sin límite\" = no se agota. " +
      "Úsala siempre antes de mencionar productos o precios, y cuando el cliente pregunte qué hay, cuánto cuesta algo o si hay existencias. " +
      "Nunca inventes productos ni precios: usa únicamente lo que devuelve esta herramienta.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "order_create",
    description:
      "Crea un pedido pendiente de pago para el cliente actual y devuelve el id del pedido, el detalle, el total en USDC y el link de pago. " +
      "Úsala solo cuando el cliente ya confirmó explícitamente los productos y cantidades (por ejemplo, 'sí', 'confirmo', 'así está bien'). " +
      "El link de pago vence (expires_in_minutes); si vence, se arma un pedido nuevo. " +
      "Los product_id deben venir de catalog_list. Si devuelve un error (por ejemplo, falta de stock), explícaselo al cliente y propón una alternativa.",
    input_schema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "Productos del pedido.",
          minItems: 1,
          maxItems: MAX_ORDER_LINES,
          items: {
            type: "object",
            properties: {
              product_id: { type: "integer", description: "Id del producto según catalog_list." },
              quantity: {
                type: "number",
                exclusiveMinimum: 0,
                description:
                  "Productos por pieza: número entero de piezas. Productos por kg: kilos con hasta 3 decimales (medio kilo = 0.5, 250 gramos = 0.25, kilo y medio = 1.5; mínimo 0.05).",
              },
            },
            required: ["product_id", "quantity"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "order_status",
    description:
      "Consulta el estado de un pedido del cliente actual por su id (por ejemplo, '09D37429'). " +
      "Devuelve el estado (pending_payment, paid, expired o cancelled), el detalle y el total. expired = venció sin pagarse. " +
      "Úsala cuando el cliente pregunte por su pedido o su pago. Solo funciona con pedidos de este mismo cliente.",
    input_schema: {
      type: "object",
      properties: {
        order_id: { type: "string", description: "Id del pedido, 8 o 12 caracteres hexadecimales." },
      },
      required: ["order_id"],
    },
  },
];

export function executeTool(name: string, input: unknown, ctx: ToolContext): ToolResult {
  try {
    switch (name) {
      case "catalog_list": {
        const currency = getStore(ctx.storeId)?.profile.currency ?? "MXN";
        const products = listProducts(ctx.storeId).map((p) => ({
          product_id: p.id,
          // Textos del comerciante: una línea y con tope (son datos, no instrucciones)
          name: merchantText(p.name, 120) ?? "",
          description: merchantText(p.description, 300),
          ...(p.category ? { category: merchantText(p.category, 60) } : {}),
          unit: p.unit,
          price_usdc: formatUsdc(p.price_atomic),
          ...(approxLocal(p.price_atomic, currency) ? { price_local: approxLocal(p.price_atomic, currency) } : {}),
          ...(p.unit === "kg" ? { price_per: "kg" } : p.unit_label ? { unit_label: p.unit_label, price_per: p.unit_label } : {}),
          available: Boolean(p.unlimited) || p.stock > 0,
          stock: p.unlimited ? "sin límite" : fromBase(p.stock, p.unit),
        }));
        return { content: JSON.stringify(products) };
      }

      case "order_create": {
        const { items } = input as { items: { product_id: number; quantity: number }[] };
        if (!Array.isArray(items) || items.length === 0) return { content: "El pedido no trae productos.", isError: true };
        if (items.length > MAX_ORDER_LINES) {
          return { content: `Un pedido puede tener hasta ${MAX_ORDER_LINES} productos distintos.`, isError: true };
        }
        const { order, items: lines } = createOrder(
          ctx.storeId,
          ctx.customerWaId,
          items.map((i) => ({ productId: i.product_id, quantity: i.quantity }))
        );
        return {
          content: JSON.stringify({
            order_id: order.id,
            status: order.status,
            items: lines.map(lineForAgent),
            total_usdc: formatUsdc(order.total_atomic),
            payment_url: paymentUrl(order),
            expires_in_minutes: orderTtlMinutes(),
          }),
        };
      }

      case "order_status": {
        const { order_id } = input as { order_id: string };
        const found = getOrder(order_id.trim().toUpperCase());
        // Solo pedidos de este cliente en esta tienda
        if (!found || found.order.customer_wa_id !== ctx.customerWaId || found.order.store_id !== ctx.storeId) {
          return { content: "No encontré un pedido con ese id para este cliente.", isError: true };
        }
        return {
          content: JSON.stringify({
            order_id: found.order.id,
            status: statusForAgent(found.order),
            total_usdc: formatUsdc(found.order.total_atomic),
            items: found.items.map(lineForAgent),
            paid_at: found.order.paid_at,
            payment_url: statusForAgent(found.order) === "pending_payment" ? paymentUrl(found.order) : undefined,
          }),
        };
      }

      default:
        return { content: `Herramienta desconocida: ${name}`, isError: true };
    }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true };
  }
}