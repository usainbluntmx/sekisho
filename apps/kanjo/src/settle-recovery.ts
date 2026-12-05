/**
 * Rescate de liquidaciones "fallidas" que sí ocurrieron en la cadena.
 *
 * Caso real: la RPC propia recibe la transacción de cobro pero no contesta a tiempo; el respaldo
 * del SDK la reenvía a una RPC pública, que responde "already known" o "nonce too low", y el
 * facilitator lo reporta como error. El USDC del cliente sí se movió, pero el pedido seguiría sin
 * pagar. Cada cobro x402 usa una autorización EIP-3009 (from + nonce) que USDC marca como usada al
 * ejecutarse: si después de un error esa autorización ya está usada, el cobro ocurrió, y su
 * transacción es la que emitió el evento AuthorizationUsed.
 */
import { parseAbi, parseAbiItem, type Address, type Hash, type Hex, type PublicClient } from "viem";

export interface AuthorizationReader {
  /** ¿USDC ya ejecutó esta autorización? */
  isUsed(from: Address, nonce: Hex): Promise<boolean>;
  /** La transacción que la ejecutó (evento AuthorizationUsed en los bloques recientes), o null. */
  findTx(from: Address, nonce: Hex): Promise<Hash | null>;
}

const AUTH_STATE_ABI = parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)"]);
export const AUTHORIZATION_USED = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
/** ~1 h de bloques en Avalanche (≈ 2 s por bloque); las RPC públicas limitan el rango de getLogs. */
const LOG_WINDOW_BLOCKS = 2_000n;

/** `range` fija los bloques donde buscar el evento (para revisar un pago viejo con settle-check). */
export function usdcAuthorizationReader(client: PublicClient, usdc: Address, range?: { fromBlock: bigint; toBlock: bigint }): AuthorizationReader {
  return {
    isUsed: (from, nonce) => client.readContract({ address: usdc, abi: AUTH_STATE_ABI, functionName: "authorizationState", args: [from, nonce] }),
    async findTx(from, nonce) {
      const latest = range ? range.toBlock : await client.getBlockNumber();
      const logs = await client.getLogs({
        address: usdc,
        event: AUTHORIZATION_USED,
        args: { authorizer: from, nonce },
        fromBlock: range ? range.fromBlock : latest > LOG_WINDOW_BLOCKS ? latest - LOG_WINDOW_BLOCKS : 0n,
        toBlock: latest,
      });
      return logs[0]?.transactionHash ?? null;
    },
  };
}

/** from y nonce de la autorización EIP-3009 de un pago x402 (exact/EVM), o null si no la trae. */
export function authorizationOf(payload: unknown): { from: Address; nonce: Hex } | null {
  const auth = (payload as { payload?: { authorization?: { from?: unknown; nonce?: unknown } } } | null)?.payload?.authorization;
  const from = typeof auth?.from === "string" && /^0x[0-9a-fA-F]{40}$/.test(auth.from) ? (auth.from as Address) : null;
  const nonce = typeof auth?.nonce === "string" && /^0x[0-9a-fA-F]{64}$/.test(auth.nonce) ? (auth.nonce as Hex) : null;
  return from && nonce ? { from, nonce } : null;
}

export type RecoveryResult =
  | { status: "settled"; tx: Hash }
  | { status: "used-no-tx" } // se usó, pero no encontré la transacción (raro: avisar al admin)
  | { status: "not-settled" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Revisa varias veces (la transacción puede seguir en el mempool) si la autorización se ejecutó.
 * Nunca lanza: un error de la RPC cuenta como "todavía no sé" y se reintenta.
 */
export async function recoverSettlement(
  reader: AuthorizationReader,
  auth: { from: Address; nonce: Hex },
  opts: { attempts?: number; delayMs?: number } = {}
): Promise<RecoveryResult> {
  const attempts = opts.attempts ?? 8;
  const delayMs = opts.delayMs ?? 4_000;
  let used = false;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(delayMs);
    try {
      used ||= await reader.isUsed(auth.from, auth.nonce);
      if (!used) continue;
      const tx = await reader.findTx(auth.from, auth.nonce);
      if (tx) return { status: "settled", tx };
    } catch {
      // la RPC falló: se reintenta en la siguiente vuelta
    }
  }
  return used ? { status: "used-no-tx" } : { status: "not-settled" };
}
