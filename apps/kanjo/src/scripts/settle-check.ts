import { decodeEventLog, encodeEventTopics, getAddress, type Hash, type Hex } from "viem";
import { sekisho } from "../payments/usdc-sekisho.js";
import { AUTHORIZATION_USED, usdcAuthorizationReader } from "../settle-recovery.js";

// Revisión de solo lectura del rescate de cobros (paso 63) contra un pago real:
//   node dist/scripts/settle-check.js <hash de un pago x402>
// Saca de la transacción la autorización EIP-3009 (pagador + nonce) y comprueba que el lector del
// rescate la ve como usada y encuentra esa misma transacción. No firma ni envía nada.

const hash = process.argv[2] as Hash | undefined;
if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
  console.error("Uso: node dist/scripts/settle-check.js <hash de un pago>");
  process.exit(1);
}

const client = sekisho.publicClient;
const usdc = sekisho.config.usdc;
let failures = 0;
const check = (label: string, ok: boolean) => {
  console.log(`${ok ? "✅" : "❌"} ${label}`);
  if (!ok) failures++;
};

try {
  const receipt = await client.getTransactionReceipt({ hash });
  const [topic0] = encodeEventTopics({ abi: [AUTHORIZATION_USED], eventName: "AuthorizationUsed" });
  const log = receipt.logs.find((l) => getAddress(l.address) === getAddress(usdc) && l.topics[0] === topic0);
  check(`La transacción trae el evento AuthorizationUsed de USDC (bloque ${receipt.blockNumber})`, Boolean(log));
  if (!log) process.exit(1);

  const { args } = decodeEventLog({ abi: [AUTHORIZATION_USED], data: log.data, topics: log.topics });
  const { authorizer, nonce } = args as { authorizer: `0x${string}`; nonce: Hex };
  console.log(`   Pagador ${authorizer} · nonce ${nonce.slice(0, 10)}…`);

  const reader = usdcAuthorizationReader(client, usdc, { fromBlock: receipt.blockNumber - 5n, toBlock: receipt.blockNumber + 5n });
  check("USDC la marca como usada (authorizationState)", await reader.isUsed(authorizer, nonce));
  check("El lector del rescate encuentra esta misma transacción", (await reader.findTx(authorizer, nonce))?.toLowerCase() === hash.toLowerCase());
  const unused = `0x${"00".repeat(31)}01` as Hex;
  check("Un nonce que nunca se usó sale como no usado", !(await reader.isUsed(authorizer, unused)));
} catch (error) {
  console.error(`❌ ${(error as Error).message.split("\n")[0]}`);
  process.exit(1);
}
console.log(failures === 0 ? "\n✅ El rescate de cobros lee bien la cadena" : `\n❌ ${failures} revisión(es) fallaron`);
process.exit(failures === 0 ? 0 : 1);
