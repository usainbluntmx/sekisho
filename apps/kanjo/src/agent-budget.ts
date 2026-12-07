/**
 * Tope diario de llamadas al agente (paso 68): un tope global, además de los límites por persona, para
 * que un ataque o un error no gaste sin fin en Anthropic. AGENT_DAILY_MAX (por defecto 2000; 0 lo apaga)
 * cuenta conversaciones atendidas por el agente en el día UTC. Al llegar al tope el cliente recibe un
 * aviso de mucha demanda y el admin un solo aviso por día.
 */
import { enqueueNotification } from "./outbox.js";

let day = "";
let count = 0;
let warned = false;

export function agentDailyMax(): number {
  const raw = process.env.AGENT_DAILY_MAX;
  if (raw === undefined || raw.trim() === "") return 2000;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 0 ? n : 2000;
}

/** Cuenta una llamada; false si ya se llegó al tope de hoy. */
export function allowAgentCall(now = new Date()): boolean {
  const today = now.toISOString().slice(0, 10);
  if (today !== day) {
    day = today;
    count = 0;
    warned = false;
  }
  const max = agentDailyMax();
  if (max === 0) return true;
  if (count >= max) {
    if (!warned) {
      warned = true;
      console.warn(`[agent] Tope diario alcanzado (${max} conversaciones): el agente no responde hasta mañana (UTC)`);
      const admin = process.env.KANJO_ADMIN_ID?.trim();
      if (admin) {
        try {
          enqueueNotification(`agent-budget:${today}`, admin, `⚠️ El agente llegó a su tope diario (${max} respuestas, AGENT_DAILY_MAX). Los clientes reciben un aviso de mucha demanda hasta las 00:00 UTC.`);
        } catch (error) {
          console.error("[agent] No se pudo avisar al admin del tope diario:", error);
        }
      }
    }
    return false;
  }
  count++;
  return true;
}

/** Para pruebas: reinicia el contador. */
export function resetAgentBudget(): void {
  day = "";
  count = 0;
  warned = false;
}
