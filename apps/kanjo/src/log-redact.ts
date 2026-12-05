/**
 * Los errores de viem imprimen la URL completa de la RPC ("URL: https://lb.drpc.org/...?dkey=...").
 * Las RPC de proveedor llevan la llave en la ruta o en la consulta, así que cualquier
 * console.error(error) la dejaría en los logs de Dokploy. Esto reemplaza esas URLs por su origen
 * ("https://lb.drpc.org/…") en todo lo que se imprime.
 */
import { format } from "node:util";

const RPC_ENV = ["AVALANCHE_RPC_URL", "AVALANCHE_FUJI_RPC_URL"];
/** Parámetros de consulta que suelen ser llaves. */
const KEY_PARAMS = /([?&](?:dkey|apikey|api_key|api-key|key|token|access_token)=)[^&\s"'`]+/gi;

/** Origen de una URL más "/…", o null si no es una URL con ruta o consulta que ocultar. */
function masked(url: string): string | null {
  try {
    const u = new URL(url);
    return u.pathname.length > 1 || u.search ? `${u.origin}/…` : null;
  } catch {
    return null;
  }
}

export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const name of RPC_ENV) {
    const url = env[name]?.trim();
    const mask = url && masked(url);
    if (url && mask) out = out.split(url).join(mask);
  }
  return out.replace(KEY_PARAMS, "$1***");
}

let installed = false;

/** Pasa log, info, warn y error por redact(). Se llama una vez al arrancar. */
export function installLogRedaction(): void {
  if (installed) return;
  installed = true;
  for (const level of ["log", "info", "warn", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => original(redact(format(...args)));
  }
}
