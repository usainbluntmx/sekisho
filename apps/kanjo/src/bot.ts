import { getCustomerStore, getStore, isVisibleTo, setCustomerStore, upsertCustomer } from "./store.js";
import { forgetCustomer } from "./retention.js";
import { clearHistory } from "./memory.js";
import { runAgent } from "./agent.js";
import { handleMerchant } from "./onboarding.js";
import { recordFeedback } from "./feedback.js";
import { customerReply, storeMessage } from "./relay.js";
import { privacyNotice, takePrivacyNotice } from "./privacy.js";


/** Lo que se le pasa al agente de un solo mensaje (protege el gasto); el alta recibe el texto completo. */
export const AGENT_MAX_TEXT = 1000;

/** Recordatorio en cada respuesta cuando el dueño está probando su propia tienda como cliente. */
export const TESTING_BANNER = "🧪 Estás viendo tu tienda como cliente · /vender para volver a tu panel";

export interface ChatMessage {
  from: string;
  name: string;
  type: string;
  text?: string;
}

/**
 * Cómo responder: WhatsApp en producción, consola en el chat local, JSON en el canal web.
 * `voice` indica que el cliente habló (mandó audio); cada canal decide si contesta en voz.
 */
export type Reply = (to: string, text: string, opts?: { voice?: boolean }) => Promise<void>;

export async function handleMessage(msg: ChatMessage, reply: Reply): Promise<void> {
  if (!msg.text) {
    return reply(
      msg.from,
      msg.type === "audio"
        ? "No alcancé a escuchar bien tu audio 🙈 ¿Me lo mandas otra vez o me lo escribes?"
        : "Por ahora entiendo mensajes de texto y audios 🙂"
    );
  }

  upsertCustomer(msg.from, msg.name);

  // Aviso de privacidad (paso 70): con el primer mensaje y cada vez que cambia su versión
  if (takePrivacyNotice(msg.from)) await reply(msg.from, privacyNotice());

  // Privacidad: funcionan siempre, aunque el cliente todavía no haya abierto ninguna tienda
  const lowerText = msg.text.trim().toLowerCase();
  if (lowerText === "/privacidad") return reply(msg.from, privacyNotice());
  if (lowerText === "/olvidarme") {
    return reply(
      msg.from,
      "Puedo borrar tu conversación y tu nombre. Tus pedidos se conservan (son el registro de venta de la tienda), pero sin tu nombre.\n\nSi estás de acuerdo, escribe: */olvidarme confirmo*"
    );
  }
  if (lowerText === "/olvidarme confirmo") {
    forgetCustomer(msg.from);
    return reply(msg.from, "Listo: borré tu conversación y tu nombre 🙂 Si vuelves a escribir, empezamos de cero.");
  }

  // Comentarios (/feedback <texto>): funcionan en cualquier momento, también a mitad del alta de una tienda
  const feedback = msg.text.trim().match(/^\/feedback(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  if (feedback) return reply(msg.from, recordFeedback(msg.from, feedback[1] ?? ""));

  // Mensajes sobre un pedido entre la tienda y su cliente (funcionan en cualquier modo)
  if (/^\/mensaje(@\w+)?(\s|$)/i.test(msg.text.trim())) return reply(msg.from, storeMessage(msg.from, msg.text));
  if (/^\/responder(@\w+)?(\s|$)/i.test(msg.text.trim())) return reply(msg.from, customerReply(msg.from, msg.text));

  // Alta de comerciantes y comandos del administrador (MERCHANT_ONBOARDING=on): no pasan por el agente
  const merchantReplies = await handleMerchant(msg.from, msg.text);
  if (merchantReplies) {
    for (const text of merchantReplies) await reply(msg.from, text);
    return;
  }

  // Cambiar de tienda: "/tienda <id>" (WhatsApp) o "/start <id>" (link t.me/<bot>?start=<id> de Telegram)
  const switchTo = msg.text.trim().match(/^\/(?:tienda|start)\s+([a-z0-9-]{3,40})$/i);
  if (switchTo) {
    const target = getStore(switchTo[1].toLowerCase());
    if (!target || !isVisibleTo(target, msg.from) || !setCustomerStore(msg.from, target.id)) {
      return reply(msg.from, "No encontré esa tienda 🙈 Revisa el link que te compartieron.");
    }
    clearHistory(msg.from); // la conversación anterior era con otra tienda
    return reply(msg.from, `¡Hola! Ahora estás con *${target.name}* 🙂 ¿En qué te ayudo?`);
  }

  const store = getCustomerStore(msg.from);
  if (!store) {
    return reply(msg.from, "¡Hola! 🙂 Para empezar, abre el link de la tienda donde quieres comprar (te lo comparte el negocio).\n\n¿Tienes un negocio y quieres vender aquí? Escribe /vender.");
  }

  // El dueño probando su tienda (/probar o su propio link): cada respuesta se lo recuerda
  const testing = store.owner === msg.from;
  const withBanner = (text: string) => (testing ? `${text}\n\n${TESTING_BANNER}` : text);

  // "/start" sin tienda (abrir el bot directo): saludo con la tienda actual, sin gastar una llamada al agente
  if (msg.text.trim().toLowerCase() === "/start") {
    return reply(msg.from, withBanner(`¡Hola! Estás con *${store.name}* 🙂 ¿En qué te ayudo?`));
  }

  // Comando de soporte: reinicia la conversación
  if (msg.text.trim().toLowerCase() === "/reiniciar") {
    clearHistory(msg.from);
    return reply(msg.from, withBanner("Listo, empezamos de nuevo 🙂 ¿En qué te ayudo?"));
  }

  try {
    const answer = await runAgent({
      store,
      customerWaId: msg.from,
      customerName: msg.name,
      text: msg.text.slice(0, AGENT_MAX_TEXT),
      voice: msg.type === "audio",
    });
    if (testing && msg.type === "audio") {
      // En voz, el recordatorio va aparte y en texto (no se lee en voz alta)
      await reply(msg.from, answer, { voice: true });
      await reply(msg.from, TESTING_BANNER);
    } else {
      await reply(msg.from, withBanner(answer), { voice: msg.type === "audio" });
    }
  } catch (error) {
    console.error("[bot] Error del agente:", error);
    await reply(msg.from, "Tuve un problema técnico 😅 ¿Me escribes de nuevo en un momento?");
  }
}