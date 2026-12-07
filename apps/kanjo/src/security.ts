import { timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";

/** Comparación en tiempo constante (no filtra secretos por diferencias de tiempo). */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Clave del cliente para los límites por IP (paso 69).
 *
 * TRUST_PROXY dice qué cabecera se cree: "cloudflare" (por defecto) solo CF-Connecting-IP, que pone
 * Cloudflare Tunnel y el cliente no puede falsificar mientras el origen solo sea accesible por el túnel;
 * "forwarded" el primer X-Forwarded-For (detrás de otro proxy que lo reescriba); "none" ninguna (se usa
 * la dirección de la conexión). Antes se aceptaba X-Forwarded-For siempre, y cualquiera que llegara al
 * origen sin pasar por el túnel elegía su IP en cada petición.
 *
 * IPv6 se agrupa por /64: una sola conexión doméstica tiene millones de direcciones.
 */
export function clientIp(c: Context, mode: string = process.env.TRUST_PROXY ?? "cloudflare"): string {
  const header =
    mode === "cloudflare"
      ? c.req.header("cf-connecting-ip")
      : mode === "forwarded"
        ? c.req.header("x-forwarded-for")?.split(",")[0]
        : undefined;
  const socket = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
  return ipKey(header?.trim() || socket || "local");
}

/** IPv4 tal cual; IPv6 recortada a su /64 ("2001:db8:1:2::/64"); una IPv4 mapeada en IPv6 vuelve a IPv4. */
export function ipKey(ip: string): string {
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (v4) return v4[1];
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const full = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${full.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

export interface RateLimitOptions {
  /** Peticiones permitidas por ventana. */
  max: number;
  /** Duración de la ventana en milisegundos. */
  windowMs: number;
}

/** Límite de peticiones por IP (ventana fija, en memoria: Kanjō corre en una instancia). */
export function rateLimit({ max, windowMs }: RateLimitOptions): MiddlewareHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();

  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  }, windowMs).unref();

  return async (c, next) => {
    const now = Date.now();
    const key = clientIp(c);

    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }

    entry.count += 1;
    if (entry.count > max) {
      c.header("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
      return c.json({ error: "Demasiadas solicitudes. Intenta de nuevo en un momento." }, 429);
    }

    await next();
  };
}

/** Tamaño máximo de body: ningún endpoint de Kanjō necesita más (los webhooks de Meta pesan pocos KB). */
export const MAX_BODY_BYTES = 64 * 1024;

/** Rechaza con 413 cualquier body mayor a MAX_BODY_BYTES, antes de parsearlo o validarlo. */
export const limitBody: MiddlewareHandler = bodyLimit({
  maxSize: MAX_BODY_BYTES,
  onError: (c) => c.text("Payload too large", 413),
});
/** CSP de las páginas donde se conecta una wallet: solo scripts propios (bundles en /public), nada embebido. */
export const SIGNING_PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** CSP de la página de voz: su script va en línea; fotos de productos (https) y audio de la respuesta. */
export const VOICE_PAGE_CSP =
  "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; " +
  "media-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Cabeceras de seguridad de las páginas HTML: CSP, sin embeber en otros sitios, sin Referer
 * (los links llevan tokens en la URL), sin caché (idem) y sin adivinar el tipo de contenido.
 */
export function pageSecurityHeaders(csp: string): MiddlewareHandler {
  return async (c, next) => {
    await next();
    c.header("content-security-policy", csp);
    c.header("x-frame-options", "DENY");
    c.header("referrer-policy", "no-referrer");
    c.header("x-content-type-options", "nosniff");
    c.header("cache-control", "no-store");
  };
}

/**
 * Forma canónica de una ruta, igual que la normaliza x402 al decidir qué cobra: segmentos
 * decodificados, sin barras repetidas ni barra final.
 */
export function canonicalPath(rawPath: string): string {
  const decoded = rawPath
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
  return decoded.replace(/\/+/g, "/").replace(/(.+?)\/+$/, "$1") || "/";
}

/**
 * Rutas no canónicas → 404. x402 reconoce `/API/PAY`, `/api/pay/`, `//api/pay` o `/api/%70ay` como
 * su ruta de cobro, pero Hono no les aplica el token ni el límite por IP de `/api/pay`. Se rechazan
 * antes de llegar a cualquier middleware: variantes con barras o escapes en cualquier ruta, y
 * variantes de mayúsculas de las rutas de `exact` (las demás llevan ids o tokens con mayúsculas).
 */
export function canonicalPaths(exact: string[]): MiddlewareHandler {
  const lower = new Map(exact.map((p) => [p.toLowerCase(), p]));
  return async (c, next) => {
    const raw = new URL(c.req.url).pathname;
    const canonical = canonicalPath(raw);
    const expected = lower.get(canonical.toLowerCase());
    if (canonical !== raw || (expected !== undefined && raw !== expected)) return c.json({ error: "Not found" }, 404);
    await next();
  };
}
