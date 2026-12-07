import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { x402Client } from "@x402/core/client";
import { wrapMCPClientWithPayment } from "@x402/mcp";
import { parseUnits } from "viem";

/**
 * Una entrada de apps/web/public/services.json.
 * - "http" y "mcp": precio fijo por llamada, a un solo vault (priceUsdc, payTo, seller).
 * - "mcp-store": una tienda MCP (Kanjō) donde se paga el total de cada pedido al vault de cada
 *   tienda, así que no hay precio ni payTo fijos: pricing "per-order" y las tools de la tienda.
 */
export interface Service {
  id: string;
  name: string;
  description: string;
  kind: "http" | "mcp" | "mcp-store";
  method?: string;
  url: string;
  tool?: string;
  tools?: string[];
  network: string;
  asset: string;
  priceUsdc?: string;
  payTo?: string;
  seller?: string;
  pricing?: "per-call" | "per-order";
  minOrderUsdc?: string;
  provider: { name: string; url: string };
  docs: string;
  tags: string[];
}

/** Lo mínimo que una tienda MCP debe ofrecer para que un agente pueda comprar. */
export const STORE_TOOLS = ["stores", "menu", "place_order", "pay_order"];

export interface Directory {
  version: number;
  updated: string;
  services: Service[];
}

interface Accept {
  scheme?: string;
  network?: string;
  asset?: string;
  amount?: string;
  payTo?: string;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Valida la forma del directorio. Devuelve la lista de problemas (vacía si está bien). */
export function validateDirectory(dir: Directory): string[] {
  const problems: string[] = [];
  if (dir.version !== 1) problems.push("version debe ser 1");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dir.updated ?? "")) problems.push("updated debe ser YYYY-MM-DD");
  const ids = new Set<string>();
  for (const s of dir.services ?? []) {
    const p = (m: string) => problems.push(`${s.id ?? "(sin id)"}: ${m}`);
    if (!/^[a-z0-9-]+$/.test(s.id ?? "")) p("id debe ser minúsculas, números y guiones");
    if (ids.has(s.id)) p("id repetido");
    ids.add(s.id);
    if (!s.name || !s.description) p("faltan name o description");
    if (s.kind !== "http" && s.kind !== "mcp" && s.kind !== "mcp-store") p('kind debe ser "http", "mcp" o "mcp-store"');
    if (s.kind === "mcp" && !s.tool) p("un servicio MCP necesita tool");
    // Toda URL que se publica en el sitio o que sondea el monitor: https (un "javascript:" en docs sería un
    // link ejecutable en sekisho.zerotwolabs.xyz/services/)
    for (const [field, value] of [["url", s.url], ["provider.url", s.provider?.url], ["docs", s.docs]] as const) {
      try {
        if (new URL(value ?? "").protocol !== "https:") p(`${field} debe ser https`);
      } catch {
        p(`${field} inválida`);
      }
    }
    if (!s.provider?.name) p("falta provider.name");
    if (!/^eip155:(43114|43113)$/.test(s.network ?? "")) p("network debe ser eip155:43114 o eip155:43113");
    if (!ADDRESS.test(s.asset ?? "")) p("asset no es una dirección");
    if (s.kind === "mcp-store") {
      // Cada pedido se paga a su tienda: precio y vault no son fijos
      if (s.pricing !== "per-order") p('una tienda MCP necesita pricing "per-order"');
      const missing = STORE_TOOLS.filter((t) => !s.tools?.includes(t));
      if (missing.length) p(`a la tienda MCP le faltan tools: ${missing.join(", ")}`);
      if (s.minOrderUsdc !== undefined && !/^\d+(\.\d{1,6})?$/.test(s.minOrderUsdc)) p("minOrderUsdc inválido");
      if (s.priceUsdc || s.payTo) p("una tienda MCP no lleva priceUsdc ni payTo (cada pedido va al vault de su tienda)");
    } else {
      for (const field of ["payTo", "seller"] as const) if (!ADDRESS.test(s[field] ?? "")) p(`${field} no es una dirección`);
      if (!/^\d+(\.\d{1,6})?$/.test(s.priceUsdc ?? "") || Number(s.priceUsdc) <= 0) p("priceUsdc inválido");
    }
  }
  return problems;
}

/** Compara lo que pide el servidor (402) con lo que promete el directorio. */
export function checkAccepts(service: Service, accepts: Accept[] | undefined): string[] {
  if (!accepts?.length) return ["el servidor no pidió pago (sin accepts)"];
  const inNetwork = accepts.filter((a) => a.network === service.network);
  if (!inNetwork.length) return [`el servidor no acepta pago en ${service.network}`];
  // La opción que firmaría un cliente: exact con el activo del directorio (no la primera de la red)
  const match = inNetwork.find((a) => a.scheme === "exact" && a.asset?.toLowerCase() === service.asset.toLowerCase()) ?? inNetwork[0];
  const problems: string[] = [];
  if (match.scheme !== "exact") problems.push(`scheme ${match.scheme}, se esperaba exact`);
  if (match.asset?.toLowerCase() !== service.asset.toLowerCase()) problems.push(`asset ${match.asset} ≠ ${service.asset}`);
  if (match.payTo?.toLowerCase() !== service.payTo?.toLowerCase()) problems.push(`payTo ${match.payTo} ≠ ${service.payTo}`);
  const expected = parseUnits(service.priceUsdc ?? "0", 6).toString();
  if (match.amount !== expected) problems.push(`precio ${match.amount} atómico ≠ ${expected} (${service.priceUsdc} USDC)`);
  return problems;
}

/** Pide el servicio SIN pagar y revisa el 402. Nunca firma nada. */
export async function probeService(service: Service): Promise<string[]> {
  if (service.kind === "http") {
    const res = await fetch(service.url, {
      method: service.method ?? "GET",
      headers: { "user-agent": "sekisho-ops" },
      // Sin seguir redirecciones: una URL del directorio no puede mandar al monitor a otro lado
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status !== 402) return [`HTTP ${res.status}, se esperaba 402`];
    const header = res.headers.get("payment-required");
    if (!header) return ["402 sin header PAYMENT-REQUIRED"];
    const required = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { x402Version?: number; accepts?: Accept[] };
    const problems = required.x402Version === 2 ? [] : [`x402Version ${required.x402Version}, se esperaba 2`];
    return [...problems, ...checkAccepts(service, required.accepts)];
  }

  if (service.kind === "mcp-store") return probeStore(service);

  // MCP: la tool debe existir y responder "pago requerido" con lo prometido.
  // Un x402Client sin esquemas no puede firmar: imposible pagar por accidente.
  const client = wrapMCPClientWithPayment(new Client({ name: "sekisho-ops", version: "1" }), new x402Client(), { autoPayment: false });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(service.url)));
    const { tools } = await client.listTools();
    if (!tools.some((t) => t.name === service.tool)) return [`la tool ${service.tool} no existe en ${service.url}`];
    const required = await client.getToolPaymentRequirements(service.tool!, {});
    if (!required) return [`la tool ${service.tool} respondió sin cobrar`];
    return checkAccepts(service, required.accepts as Accept[]);
  } finally {
    await client.close().catch(() => {});
  }
}

/** Texto JSON de la respuesta de una tool MCP. */
function toolJson(result: unknown): any {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  const raw = content.map((c) => c.text ?? "").join("");
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * Tienda MCP: sin crear pedidos ni pagar, revisa que tenga las tools para comprar, que liste al
 * menos una tienda y que el menú de la primera traiga productos con precio en USDC.
 */
export async function probeStore(service: Service): Promise<string[]> {
  const client = new Client({ name: "sekisho-ops", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(service.url)));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    const missing = STORE_TOOLS.filter((t) => !names.includes(t));
    if (missing.length) return [`faltan las tools ${missing.join(", ")} en ${service.url}`];

    const stores = toolJson(await client.callTool({ name: "stores", arguments: {} }))?.stores;
    if (!Array.isArray(stores)) return ["la tool stores no devolvió una lista"];
    if (stores.length === 0) return ["no hay tiendas publicadas: un agente no encontraría nada que comprar"];

    const menu = toolJson(await client.callTool({ name: "menu", arguments: { store_id: stores[0].id } }));
    if (menu?.currency !== "USDC") return [`el menú de ${stores[0].id} no está en USDC`];
    if (!Array.isArray(menu.products) || menu.products.length === 0) return [`la tienda ${stores[0].id} no tiene productos`];
    if (!menu.products.every((p: { price_usdc?: unknown }) => typeof p.price_usdc === "string" && /^\d+(\.\d{1,6})?$/.test(p.price_usdc))) {
      return [`el menú de ${stores[0].id} trae precios inválidos`];
    }
    return [];
  } finally {
    await client.close().catch(() => {});
  }
}
