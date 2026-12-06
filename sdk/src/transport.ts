import { fallback, http, type Transport } from "viem";
import type { NetworkConfig } from "./chains.js";

export interface SekishoTransportOptions {
  /**
   * Usar las RPC públicas de la red como respaldo de las tuyas. Por defecto true.
   * Con false solo se usan las de `rpcUrl` (por ejemplo, un nodo local o un fork, para que nada
   * salga a la red pública, o si no quieres que otra RPC lea los recibos de tus liquidaciones).
   */
  publicFallback?: boolean;
}

/**
 * Transporte con respaldo automático entre RPCs.
 * Orden: las RPCs del usuario (si las da) y después las públicas de la red (salvo publicFallback: false).
 * Si una RPC falla (403, 429, 5xx, timeout), viem pasa a la siguiente;
 * los errores del contrato (revert) no se reintentan.
 */
export function createSekishoTransport(
  config: NetworkConfig,
  rpcUrl?: string | readonly string[],
  options: SekishoTransportOptions = {},
): Transport {
  const given = rpcUrl === undefined ? [] : typeof rpcUrl === "string" ? [rpcUrl] : [...rpcUrl];
  // Una variable de entorno vacía no debe convertirse en una RPC
  const custom = given.map((url) => url.trim()).filter((url) => url.length > 0);
  const publicFallback = options.publicFallback ?? true;
  if (!publicFallback && custom.length === 0) {
    throw new Error("Sekisho: publicFallback: false requiere al menos una RPC en rpcUrl");
  }
  const urls = [...new Set(publicFallback ? [...custom, ...config.rpcUrls] : custom)];

  // retryCount: 0 en cada RPC para que el respaldo pase rápido a la siguiente;
  // el fallback reintenta la lista completa.
  return fallback(
    urls.map((url) => http(url, { retryCount: 0, timeout: 10_000 })),
    { retryCount: 2 },
  );
}