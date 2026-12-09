/**
 * Aviso de privacidad (paso 70): el enlace al aviso integral y el aviso simplificado que se muestra en el chat.
 *
 * Cada cliente recibe el aviso simplificado con su primer mensaje y otra vez cuando cambia la versión
 * (así se le informa de los cambios, como dice la sección 12 del aviso). Se guarda qué versión vio.
 */
import { db } from "./db.js";

/** Cambia esta versión cuando cambie el aviso: a cada cliente se le vuelve a mostrar en su siguiente mensaje. */
export const PRIVACY_VERSION = "2026-12";

export const PRIVACY_URL = process.env.PRIVACY_URL?.trim() || "https://sekisho.zerotwolabs.xyz/privacidad";

/** Correo para ejercer derechos (debe coincidir con el aviso integral). */
export const PRIVACY_EMAIL = "ricardo@zerotwolabs.xyz";

/** Aviso simplificado (artículo 16 de la LFPDPPP): responsable, datos, finalidades y opciones, con enlace al integral. */
export function privacyNotice(): string {
  return [
    "🔒 *Aviso de privacidad simplificado*",
    "",
    "Zero Two Labs (Calle Jesús Díaz León Mz 6 Lt 9, Col. Ampliación Gabriel Hernández, C.P. 07089, Gustavo A. Madero, CDMX) es responsable de tus datos personales.",
    "",
    "Usamos tu nombre e identificador de chat, lo que escribes o dices en la conversación, tus pedidos y la dirección de la wallet con la que pagas para atenderte con un agente de inteligencia artificial, tomar y cobrar tus pedidos, avisarle a la tienda y proteger el servicio.",
    "",
    "Tus mensajes se procesan con proveedores fuera de México y tus pagos quedan registrados en una cadena de bloques pública.",
    "",
    `Puedes borrar tu conversación y tu nombre con /olvidarme, y ejercer tus derechos o limitar el uso de tus datos en ${PRIVACY_EMAIL}.`,
    "",
    `Aviso completo: ${PRIVACY_URL}`,
    "",
    "Si sigues la conversación, aceptas este aviso.",
  ].join("\n");
}

if (!(db.prepare("PRAGMA table_info(customers)").all() as unknown as { name: string }[]).some((c) => c.name === "privacy_notice")) {
  db.exec("ALTER TABLE customers ADD COLUMN privacy_notice TEXT");
}

/**
 * Si a este cliente le falta ver la versión vigente del aviso, la marca como vista y devuelve true
 * (quien llama manda el aviso). El canal de voz web lo muestra en la página, no en el chat.
 */
export function takePrivacyNotice(customerId: string): boolean {
  if (customerId.startsWith("web-")) return false;
  const result = db
    .prepare("UPDATE customers SET privacy_notice = ? WHERE wa_id = ? AND (privacy_notice IS NULL OR privacy_notice != ?)")
    .run(PRIVACY_VERSION, customerId, PRIVACY_VERSION);
  return Number(result.changes) > 0;
}
