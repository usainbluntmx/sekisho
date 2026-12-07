import { formatEther, formatUnits, parseUnits } from "viem";
import { NET_LABEL, type Alert, type Facts, type Watch } from "./types.js";

export const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;
export const avax = (wei: bigint) => Number(formatEther(wei)).toFixed(4);
export const usdc = (atomic: bigint) => formatUnits(atomic, 6);

/** Reglas puras: de lo leído a la lista de alertas. Cada alerta tiene una clave estable para no repetirla. */
export function evaluate(facts: Facts, rules: Watch["rules"]): Alert[] {
  const alerts: Alert[] = [];
  const now = facts.at.getTime();

  for (const b of facts.balances) {
    if (b.wei < b.minWei) {
      alerts.push({
        key: `avax:${b.network}:${b.address.toLowerCase()}`,
        text:
          `AVAX bajo: ${b.label} (${NET_LABEL[b.network]}, ${short(b.address)}) tiene ${avax(b.wei)} AVAX, ` +
          `mínimo ${avax(b.minWei)}. Sin gas no se liquidan pagos ni se reparte.`,
      });
    }
  }

  for (const e of facts.endpoints) {
    if (!e.ok) {
      alerts.push({
        key: `down:${e.label}`,
        text: `${e.label} no responde bien: ${e.error ?? (e.status ? `HTTP ${e.status}` : "sin respuesta")} (${e.url})`,
      });
    }
  }

  for (const k of facts.kanjo) {
    const s = k.status;
    if (!s) continue;
    const where = `${k.label} (${NET_LABEL[k.network]})`;
    if (s.network !== k.network) {
      alerts.push({
        key: `kanjo:${k.network}:network`,
        text: `${where} responde como ${s.network} (chainId ${s.chainId}) en ${k.url}: revisa NETWORK y el dominio de cada instancia.`,
      });
      continue;
    }
    if (s.outbox.failed24h > 0) {
      alerts.push({
        key: `kanjo:${k.network}:outbox-failed`,
        text: `${where}: ${s.outbox.failed24h} aviso(s) a clientes o comercios fallaron en las últimas 24 h (Telegram o WhatsApp no los aceptó).`,
      });
    }
    if (s.outbox.oldestPendingMinutes !== null && s.outbox.oldestPendingMinutes > rules.kanjoOutboxMaxMinutes) {
      alerts.push({
        key: `kanjo:${k.network}:outbox-stuck`,
        text: `${where}: hay ${s.outbox.pending} aviso(s) sin enviar; el más viejo lleva ${s.outbox.oldestPendingMinutes} min.`,
      });
    }
    if (s.rpc?.custom && s.rpc.failingSince && now - Date.parse(s.rpc.failingSince) > (rules.kanjoRpcMaxMinutes ?? 15) * 60_000) {
      alerts.push({
        key: `kanjo:${k.network}:rpc`,
        text: `${where}: la RPC propia no responde desde ${s.rpc.failingSince} (${s.rpc.lastError ?? "sin detalle"}). Los cobros siguen con las RPC públicas de respaldo, pero revisa tu cuenta del proveedor (llave, límite o caída).`,
      });
    }
    if (s.fx && (s.fx.stale.length || s.fx.missing.length)) {
      const parts = [
        s.fx.stale.length ? `viejos: ${s.fx.stale.join(", ")} (revisados ${s.fx.date ?? "sin fecha"})` : "",
        s.fx.missing.length ? `sin tipo de cambio: ${s.fx.missing.join(", ")}` : "",
      ].filter(Boolean);
      alerts.push({
        key: `kanjo:${k.network}:fx`,
        text: `${where}: tipos de cambio ${parts.join(" · ")}. Actualiza FX_RATES y FX_RATES_DATE en Dokploy y redepliega (los precios ya guardados no cambian; afecta altas nuevas y aproximados).`,
      });
    }
    if (s.payments && s.payments.unreconciled > 0) {
      alerts.push({
        key: `kanjo:${k.network}:unreconciled`,
        text: `${where}: ${s.payments.unreconciled} cobro(s) entraron en la cadena pero su pedido no quedó pagado. Kanjō lo reintenta cada 5 min; si sigue, revisa los logs ("Conciliación").`,
      });
    }
    if (s.backup?.enabled) {
      const maxHours = rules.kanjoBackupMaxHours ?? 26;
      if (s.backup.lastError) {
        alerts.push({
          key: `kanjo:${k.network}:backup`,
          text: `${where}: el respaldo de la base falló (${s.backup.lastError.message}). Última copia buena: ${s.backup.lastAt ?? "ninguna"}.`,
        });
      } else if (!s.backup.lastAt || now - Date.parse(s.backup.lastAt) > maxHours * 3_600_000) {
        alerts.push({
          key: `kanjo:${k.network}:backup`,
          text: `${where}: no hay copia de la base desde ${s.backup.lastAt ?? "nunca"} (se respalda cada 24 h).`,
        });
      }
    }
    if (s.distributor.lastRunAt && now - Date.parse(s.distributor.lastRunAt) > rules.kanjoDistributorMaxMinutes * 60_000) {
      alerts.push({
        key: `kanjo:${k.network}:distributor`,
        text: `${where}: el repartidor no revisa los vaults desde ${s.distributor.lastRunAt} (revisa cada 15 min).`,
      });
    }
  }

  const ageMin = parseUnits(rules.pendingAgeMinUsdc, 6);
  for (const v of facts.vaults) {
    const where = `${v.label} (${NET_LABEL[v.network]}, vault ${short(v.vault)})`;
    if (v.pending >= v.splitAt) {
      alerts.push({
        key: `split:${v.network}:${v.merchant.toLowerCase()}`,
        text: `Reparto atrasado: ${where} tiene ${usdc(v.pending)} USDC pendientes, arriba del umbral de ${usdc(v.splitAt)}. El repartidor debió repartir.`,
      });
    } else if (
      v.pending >= ageMin &&
      v.lastPaymentAt &&
      now - v.lastPaymentAt.getTime() > rules.pendingMaxHours * 3_600_000
    ) {
      alerts.push({
        key: `stale:${v.network}:${v.merchant.toLowerCase()}`,
        text: `Reparto atrasado: ${where} tiene ${usdc(v.pending)} USDC pendientes y su último pago fue hace más de ${rules.pendingMaxHours} h.`,
      });
    }
  }

  const m = facts.metrics;
  if (m && !m.syncing && m.syncedBlock !== null && m.chainHead !== null) {
    const lag = m.chainHead - m.syncedBlock;
    if (lag > BigInt(rules.metricsMaxLagBlocks)) {
      alerts.push({
        key: "metrics:lag",
        text: `Las métricas van ${lag} bloques atrás de la cadena: el indexador dejó de avanzar.`,
      });
    }
  }

  for (const a of facts.admin) {
    alerts.push({
      key: `admin:${a.tx}:${a.event}`,
      text: `Evento de administración en ${a.contract === "safe" ? "la Safe" : "la factory"} (${NET_LABEL[a.network]}): ${a.event}, bloque ${a.block}, tx ${a.tx}. Confirma que fuiste tú.`,
    });
  }

  for (const s of facts.services) {
    if (s.problems.length) {
      alerts.push({
        key: `service:${s.id}`,
        text: `El servicio "${s.name}" del directorio no responde lo que promete: ${s.problems.join("; ")}`,
      });
    }
  }

  if (facts.ci && facts.ci.status === "completed" && facts.ci.conclusion !== "success") {
    alerts.push({
      key: `ci:${facts.ci.id}`,
      text: `El CI de main terminó en "${facts.ci.conclusion}": ${facts.ci.title} (${facts.ci.sha.slice(0, 7)}) ${facts.ci.url}`,
    });
  }

  for (const e of facts.errors) alerts.push({ key: `error:${e.key}`, text: `No se pudo leer ${e.text}` });

  return alerts;
}
