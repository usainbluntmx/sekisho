/**
 * Tope de gas por transacción del SDK. transferWithAuthorization usa ~103k y distribute ~93k;
 * el tope deja margen para despliegues de wallets ERC-6492 y createVault.
 */
export const SETTLEMENT_GAS_CAP = 1_000_000n;

/**
 * Límite de gas: estimación + 20 %, nunca por encima del tope.
 * Protege contra RPCs que devuelven estimaciones absurdas (el nodo rechazaría la tx
 * con "exceeds block gas limit").
 */
export function settlementGasLimit(estimated: bigint, cap: bigint = SETTLEMENT_GAS_CAP): bigint {
  const padded = (estimated * 12n) / 10n;
  return padded > cap ? cap : padded;
}
/**
 * Límite de gas para transacciones que arma un tercero (la liquidación de un pago firmado por el
 * cliente, o un despliegue ERC-6492): si la estimación ya pasa el tope, lanza en lugar de enviar una
 * transacción recortada que fallaría por falta de gas y quemaría el AVAX del operador.
 */
export function strictSettlementGasLimit(estimated: bigint, cap: bigint = SETTLEMENT_GAS_CAP): bigint {
  if (estimated > cap) {
    throw new Error(`Sekisho: la transacción necesita ${estimated} de gas, más que el tope de ${cap}; no se envía`);
  }
  return settlementGasLimit(estimated, cap);
}
