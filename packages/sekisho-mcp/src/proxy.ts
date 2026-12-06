import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { wrapMCPClientWithPayment } from "@x402/mcp";
import { NETWORKS, createSekishoPaymentClient, type SekishoNetwork } from "@zero-two-labs/sekisho";
import { randomUUID } from "node:crypto";
import { formatUnits, getAddress, type LocalAccount } from "viem";
import type { SpendLedger } from "./ledger.js";

export const VERSION: string = (createRequire(import.meta.url)("../package.json") as { version: string }).version;
export const WALLET_TOOL = "sekisho_wallet";

export interface ProxyOptions {
  url: URL;
  account: LocalAccount;
  network: SekishoNetwork;
  maxPerCall: bigint;
  maxPerDay: bigint;
  ledger: SpendLedger;
  log?: (message: string) => void;
  /** Para pruebas: transporte hacia el MCP remoto. */
  remoteTransport?: Transport;
}

const usdc = (atomic: bigint) => formatUnits(atomic, 6);

/** Monto atómico de un requisito x402: entero positivo en texto, o null si no lo es (negativo, decimal, vacío…). */
function positiveAmount(value: unknown): bigint | null {
  return typeof value === "string" && /^[0-9]+$/.test(value) && BigInt(value) > 0n ? BigInt(value) : null;
}

interface PaymentOption {
  scheme?: string;
  network?: string;
  asset?: string;
  amount?: string;
}

/**
 * Servidor MCP local que reexpone las tools de un MCP remoto y paga las de pago con x402.
 * Topes: por llamada (lo aplica también el cliente x402) y por 24 h (registro en disco).
 */
export async function createProxy(options: ProxyOptions) {
  const log = options.log ?? ((m: string) => process.stderr.write(`${m}\n`)); // stdout es del protocolo MCP
  const caip2 = `eip155:${NETWORKS[options.network].chain.id}`;
  const { account, ledger, maxPerCall, maxPerDay } = options;

  // Motivo del último rechazo, para devolverle al agente un error claro
  let denial: string | undefined;
  let currentTool = "";
  // Precio aprendido de cada tool (del primer 402). Se muestra en su descripción para que el agente lo sepa
  const prices = new Map<string, bigint>();
  let pricesChanged = false;

  const USDC = getAddress(NETWORKS[options.network].usdc);
  // Lo único que el cliente x402 firma: esquema exact, esta red y el USDC oficial (con un monto válido)
  const isUsdc = (a: PaymentOption) =>
    a.scheme === "exact" && a.network === caip2 && typeof a.asset === "string" && /^0x[0-9a-fA-F]{40}$/.test(a.asset) && getAddress(a.asset) === USDC;

  const payment = createSekishoPaymentClient({ account, network: options.network, maxPerPayment: usdc(maxPerCall) });

  // El tope de 24 h se reserva con el requisito que el cliente x402 YA eligió para firmar, no con la
  // primera opción del 402: un servidor puede ofrecer primero otro token por un monto mínimo y que se
  // firme el USDC por el monto real. Revisar y registrar es un solo paso con candado (otro proxy con la
  // misma wallet no se cuela entre los dos).
  const reservations = new WeakMap<object, string>();
  let currentReservation: string | undefined;
  payment.onBeforePaymentCreation(async ({ selectedRequirements }) => {
    const amount = positiveAmount(selectedRequirements.amount);
    if (!isUsdc(selectedRequirements) || amount === null) {
      denial = `La tool "${currentTool}" pidió un pago que no es USDC en ${caip2} con un monto válido. No se pagó.`;
      return { abort: true as const, reason: denial };
    }
    if (amount > maxPerCall) {
      denial = `La tool "${currentTool}" cuesta ${usdc(amount)} USDC, más que tu tope por llamada (${usdc(maxPerCall)}). No se pagó.`;
      return { abort: true as const, reason: denial };
    }
    const id = randomUUID();
    let reservation;
    try {
      reservation = ledger.reserve({ id, at: new Date().toISOString(), network: caip2, amount: amount.toString(), tool: currentTool }, maxPerDay);
    } catch (error) {
      denial = (error as Error).message;
      return { abort: true as const, reason: denial };
    }
    if (!reservation.ok) {
      denial = `Tope de 24 h alcanzado: llevas ${usdc(reservation.spent)} de ${usdc(maxPerDay)} USDC; esta llamada cuesta ${usdc(amount)}. No se pagó.`;
      return { abort: true as const, reason: denial };
    }
    reservations.set(selectedRequirements, id);
    currentReservation = id;
    log(`[sekisho-mcp] Pagando ${usdc(amount)} USDC por "${currentTool}" (24 h: ${usdc(reservation.spent + amount)} de ${usdc(maxPerDay)})`);
  });
  // La firma no llegó a crearse: no hubo autorización, así que la reserva se devuelve
  payment.onPaymentCreationFailure(async ({ selectedRequirements }) => {
    const id = reservations.get(selectedRequirements);
    if (!id) return;
    reservations.delete(selectedRequirements);
    if (currentReservation === id) currentReservation = undefined;
    try {
      ledger.release(id);
    } catch (error) {
      log(`[sekisho-mcp] No se pudo devolver la reserva ${id}: ${(error as Error).message}`);
    }
  });

  const remote = wrapMCPClientWithPayment(new Client({ name: "sekisho-mcp", version: VERSION }), payment, {
    autoPayment: true,
    // Aquí solo se aprende el precio (para la descripción) y se rechaza lo que de seguro no se pagará;
    // el tope de 24 h se cobra en onBeforePaymentCreation, con lo que de verdad se firma
    onPaymentRequested: ({ toolName, paymentRequired }) => {
      const option = (paymentRequired.accepts as PaymentOption[]).find(isUsdc);
      const amount = option ? positiveAmount(option.amount) : null;
      if (!option || amount === null) {
        denial = `La tool "${toolName}" no acepta pago en USDC en ${caip2} (${options.network}).`;
        return false;
      }
      if (prices.get(toolName) !== amount) {
        prices.set(toolName, amount);
        pricesChanged = true;
      }
      if (amount > maxPerCall) {
        denial = `La tool "${toolName}" cuesta ${usdc(amount)} USDC, más que tu tope por llamada (${usdc(maxPerCall)}). No se pagó.`;
        return false;
      }
      return true;
    },
  });

  await remote.connect(options.remoteTransport ?? new StreamableHTTPClientTransport(options.url));

  const walletTool: Tool = {
    name: WALLET_TOOL,
    description:
      "Free. Shows the Sekisho payer wallet used to pay x402 tools: address, network, per-call and 24 h caps, and how much was spent in the last 24 h.",
    inputSchema: { type: "object", properties: {} },
  };

  const server = new Server({ name: "sekisho-mcp", version: VERSION }, { capabilities: { tools: { listChanged: true } } });

  const priceNote = (name: string) => {
    const price = prices.get(name);
    if (price === undefined) return `[Sekisho: if this tool is paid, it is charged automatically from the user's wallet, up to ${usdc(maxPerCall)} USDC per call]`;
    return price > maxPerCall
      ? `[Sekisho: costs ${usdc(price)} USDC per call, above the user's cap of ${usdc(maxPerCall)}: calls will be refused]`
      : `[Sekisho: costs ${usdc(price)} USDC per call, paid automatically from the user's wallet]`;
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const { tools } = await remote.listTools();
    return {
      tools: [
        ...tools
          .filter((t) => t.name !== WALLET_TOOL)
          .map((t) => ({ ...t, description: `${t.description ?? ""} ${priceNote(t.name)}`.trim() })),
        walletTool,
      ],
    };
  });

  // Las llamadas se atienden de una en una: el tope diario se revisa y registra sin carreras
  let queue: Promise<unknown> = Promise.resolve();
  server.setRequestHandler(CallToolRequestSchema, (request) => {
    const run = async () => {
      const { name, arguments: args = {} } = request.params;
      if (name === WALLET_TOOL) {
        const spent = ledger.spentLast24h(caip2);
        const text = [
          `Payer: ${account.address}`,
          `Network: ${options.network} (${caip2})`,
          `Per-call cap: ${usdc(maxPerCall)} USDC`,
          `24 h cap: ${usdc(maxPerDay)} USDC · spent: ${usdc(spent)} · left: ${usdc(maxPerDay > spent ? maxPerDay - spent : 0n)}`,
          `Remote MCP: ${options.url.href}`,
        ].join("\n");
        return { content: [{ type: "text" as const, text }] };
      }

      denial = undefined;
      currentTool = name;
      currentReservation = undefined;
      try {
        const result = await remote.callTool(name, args as Record<string, unknown>);
        const content = [...result.content] as { type: string; text?: string }[];
        if (result.paymentMade) {
          const tx = result.paymentResponse?.transaction;
          // El hash va a la reserva de ESTA llamada (por id), no a la última de esa tool
          if (tx && currentReservation) ledger.attachTxTo(currentReservation, tx);
          content.push({ type: "text", text: `[sekisho] Paid with x402 on ${options.network}${tx ? ` · tx ${tx}` : ""}` });
        }
        return { content, isError: result.isError };
      } catch (error) {
        const text = denial ?? `Sekisho: no se pudo completar la llamada: ${(error as Error).message}`;
        log(`[sekisho-mcp] ${text}`);
        return { content: [{ type: "text" as const, text }], isError: true };
      }
    };
    const withNotify = async () => {
      const result = await run();
      if (pricesChanged) {
        pricesChanged = false;
        await server.sendToolListChanged().catch(() => {}); // el cliente vuelve a pedir la lista con el precio
      }
      return result;
    };
    const next = queue.then(withNotify, withNotify);
    queue = next.catch(() => {});
    return next as Promise<any>;
  });

  return {
    server,
    remote,
    async close() {
      await server.close().catch(() => {});
      await remote.close().catch(() => {});
    },
  };
}
