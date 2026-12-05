/**
 * Salud de la RPC propia (AVALANCHE_RPC_URL). Si falla, Kanjō sigue funcionando con las RPC públicas
 * (respaldo del SDK), pero sin aviso nadie se enteraría de que la llave venció o el proveedor está caído.
 * Cada 5 min se le pide el último bloque; /status expone el resultado (nunca la URL) y el monitor alerta.
 */

export interface RpcHealth {
  /** ¿Hay RPC propia? Sin ella se usan las públicas y no hay nada que vigilar. */
  custom: boolean;
  ok: boolean | null;
  checkedAt: string | null;
  /** Desde cuándo falla sin interrupción (null si responde). */
  failingSince: string | null;
  /** Motivo corto y sin secretos: "timeout", "HTTP 429", "sin respuesta válida"… */
  lastError: string | null;
}

const state: RpcHealth = { custom: false, ok: null, checkedAt: null, failingSince: null, lastError: null };

export function rpcHealth(): RpcHealth {
  return { ...state };
}

/** Para pruebas: vuelve al estado inicial. */
export function resetRpcHealth(custom = false): void {
  Object.assign(state, { custom, ok: null, checkedAt: null, failingSince: null, lastError: null });
}

export function noteRpcResult(result: { ok: true } | { ok: false; error: string }, now = new Date()): void {
  state.custom = true;
  state.checkedAt = now.toISOString();
  state.ok = result.ok;
  if (result.ok) {
    state.failingSince = null;
    state.lastError = null;
  } else {
    state.failingSince ??= now.toISOString();
    state.lastError = result.error;
  }
}

/** Pide eth_blockNumber. Nunca lanza ni devuelve la URL (lleva la llave del proveedor). */
export async function pingRpc(url: string, fetchImpl: typeof fetch = fetch, timeoutMs = 8_000): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const json = (await res.json().catch(() => null)) as { result?: unknown; error?: { code?: number } } | null;
    if (typeof json?.result === "string" && /^0x[0-9a-f]+$/i.test(json.result)) return { ok: true };
    return { ok: false, error: json?.error ? `error RPC ${json.error.code ?? ""}`.trim() : "sin respuesta válida" };
  } catch (error) {
    const name = (error as Error)?.name;
    return { ok: false, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "error de red" };
  }
}

/** Revisa al arrancar y cada `intervalMs`. Sin RPC propia no hace nada. */
export function startRpcHealthCheck(url: string | undefined, intervalMs = 5 * 60_000): void {
  if (!url) return;
  state.custom = true;
  let wasFailing = false;
  const check = async () => {
    const result = await pingRpc(url);
    noteRpcResult(result);
    if (!result.ok && !wasFailing) console.warn(`[rpc] La RPC propia no responde (${result.error}): sigo con las públicas de respaldo.`);
    if (result.ok && wasFailing) console.log("[rpc] La RPC propia volvió a responder.");
    wasFailing = !result.ok;
  };
  void check();
  setInterval(() => void check(), intervalMs).unref();
}
