import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  createWalletClient,
  encodeAbiParameters,
  encodeEventTopics,
  http,
  parseAbi,
  parseTransaction,
  publicActions,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { avalancheFuji } from "viem/chains";
import { SETTLEMENT_GAS_CAP, createSekishoClient, settlementGasLimit, splitVaultAbi } from "../src/index.js";
import { writeContractWithGasCap } from "../src/facilitator.js";

interface ReceiptMock {
  status?: Hex;
  logs?: unknown[];
}

/** RPC local que responde lo mínimo para enviar una tx y guarda la tx cruda recibida. */
function mockRpc(estimate: Hex, receipt: ReceiptMock = {}): Promise<{ url: string; sent: Hex[]; server: Server }> {
  const sent: Hex[] = [];
  const results: Record<string, (params: unknown[]) => unknown> = {
    eth_chainId: () => "0xa869",
    eth_estimateGas: () => estimate,
    eth_getTransactionCount: () => "0x7",
    eth_maxPriorityFeePerGas: () => "0x1",
    eth_getBlockByNumber: () => ({
      number: "0x1",
      hash: `0x${"11".repeat(32)}`,
      parentHash: `0x${"00".repeat(32)}`,
      timestamp: "0x1",
      gasLimit: "0x1c9c380",
      gasUsed: "0x0",
      baseFeePerGas: "0x64",
      transactions: [],
    }),
    eth_sendRawTransaction: (params) => {
      sent.push(params[0] as Hex);
      return `0x${"ab".repeat(32)}`;
    },
        // Lecturas del cliente (vaultOf / predictVault): siempre el mismo vault
        eth_call: () => `0x${"00".repeat(12)}6827b96001ee85ef16fa7a85c4a7daf62cd4ac2f`,
        eth_blockNumber: () => "0x2",
        eth_getTransactionReceipt: () => ({
          transactionHash: `0x${"ab".repeat(32)}`,
          transactionIndex: "0x0",
          blockHash: `0x${"11".repeat(32)}`,
          blockNumber: "0x1",
          from: `0x${"00".repeat(20)}`,
          to: `0x${"00".repeat(20)}`,
          cumulativeGasUsed: "0x16b48",
          gasUsed: "0x16b48",
          effectiveGasPrice: "0x64",
          contractAddress: null,
          logs: receipt.logs ?? [],
          logsBloom: `0x${"00".repeat(256)}`,
          status: receipt.status ?? "0x1",
          type: "0x2",
        }),
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      const handler = results[method];
      const payload = handler
        ? { jsonrpc: "2.0", id, result: handler(params) }
        : { jsonrpc: "2.0", id, error: { code: -32601, message: `no mock for ${method}` } };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(payload));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sent, server })
    )
  );
}

const USDC = "0x5425890298aed601595a70AB815c96711a31Bc65" as const;
const transferCall = {
  address: USDC as Hex,
  abi: parseAbi(["function transfer(address to, uint256 value) returns (bool)"]),
  functionName: "transfer",
  args: ["0x6827B96001EE85eF16fa7a85c4A7daf62CD4AC2f", 20000n] as const,
};

async function sentGas(estimate: Hex): Promise<bigint> {
  const rpc = await mockRpc(estimate);
  try {
    const client = createWalletClient({
      account: privateKeyToAccount(generatePrivateKey()),
      chain: avalancheFuji,
      transport: http(rpc.url, { retryCount: 0 }),
    }).extend(publicActions);
    await writeContractWithGasCap(client, transferCall);
    return parseTransaction(rpc.sent[0]).gas!;
  } finally {
    rpc.server.close();
  }
}

describe("settlement gas limit", () => {
  it("pads a normal estimate by 20%", () => {
    expect(settlementGasLimit(102_800n)).toBe(123_360n);
  });

  it("never exceeds the cap", () => {
    expect(settlementGasLimit(2_964_519_140_687_938n)).toBe(SETTLEMENT_GAS_CAP);
  });

  it("sends a normal settlement with estimate + 20%", async () => {
    expect(await sentGas("0x19190")).toBe(123_360n); // 102 800 gas estimados
  });

  it("a settlement that needs more gas than the cap is not sent (the operator's AVAX is not burned)", async () => {
    const rpc = await mockRpc("0x16e360"); // 1 500 000 gas: una firma ERC-1271 costosa, por ejemplo
    try {
      const client = createWalletClient({
        account: privateKeyToAccount(generatePrivateKey()),
        chain: avalancheFuji,
        transport: http(rpc.url, { retryCount: 0 }),
      }).extend(publicActions);
      await expect(writeContractWithGasCap(client, transferCall)).rejects.toThrow(/tope/);
      await expect(writeContractWithGasCap(client, { ...transferCall, gas: SETTLEMENT_GAS_CAP + 1n })).rejects.toThrow(/tope/);
      expect(rpc.sent).toHaveLength(0);
    } finally {
      rpc.server.close();
    }
  });

  it("SekishoClient.distribute (its own transaction) still caps an absurd estimate", async () => {
    const rpc = await mockRpc("0xa8836e64beb5e", { logs: [distributedLog(40_000n, 600n)] });
    try {
      const sekisho = client(rpc.url);
      await sekisho.distribute(MERCHANT);
      expect(parseTransaction(rpc.sent[0]).gas).toBe(SETTLEMENT_GAS_CAP);
    } finally {
      rpc.server.close();
    }
  }, 20_000);
});

const VAULT = "0x6827B96001EE85eF16fa7a85c4A7daf62CD4AC2f" as const;
const MERCHANT = "0xAdc41EBCd5e6cBaC36B688a1c447262A17c56dae" as const;

/** Log Distributed(token, total, fee, merchantAmount) emitido por `address`. */
function distributedLog(total: bigint, fee: bigint, address: Hex = VAULT, token: Hex = USDC) {
  return {
    address,
    topics: encodeEventTopics({ abi: splitVaultAbi, eventName: "Distributed", args: { token } }),
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [total, fee, total - fee]),
    blockHash: `0x${"11".repeat(32)}`,
    blockNumber: "0x1",
    logIndex: "0x0",
    transactionHash: `0x${"ab".repeat(32)}`,
    transactionIndex: "0x0",
    removed: false,
  };
}

function client(url: string) {
  // Solo la RPC simulada: nada sale a las públicas
  return createSekishoClient({ network: "avalancheFuji", rpcUrl: url, publicFallback: false, account: privateKeyToAccount(generatePrivateKey()) });
}

describe("writes check the receipt (0.5.3)", () => {
  it("a reverted distribute throws instead of returning its hash", async () => {
    const rpc = await mockRpc("0x19190", { status: "0x0" });
    try {
      await expect(client(rpc.url).distribute(MERCHANT)).rejects.toThrow(/revirtió/);
    } finally {
      rpc.server.close();
    }
  });

  it("distributeWithReceipt returns the amounts from the Distributed event, not from an earlier read", async () => {
    const rpc = await mockRpc("0x19190", { logs: [distributedLog(5_000_000n, 75_000n)] });
    try {
      const split = await client(rpc.url).distributeWithReceipt(MERCHANT);
      expect(split).toMatchObject({ total: 5_000_000n, fee: 75_000n, merchantAmount: 4_925_000n });
      expect(split.vault.toLowerCase()).toBe(VAULT.toLowerCase());
    } finally {
      rpc.server.close();
    }
  });

  it("a Distributed event from another contract does not count", async () => {
    const other = "0x1111111111111111111111111111111111111111";
    const rpc = await mockRpc("0x19190", { logs: [distributedLog(5_000_000n, 75_000n, other)] });
    try {
      await expect(client(rpc.url).distributeWithReceipt(MERCHANT)).rejects.toThrow(/no emitió Distributed/);
    } finally {
      rpc.server.close();
    }
  });

  it("the zero address is refused before any call (its vault could never be created)", async () => {
    const rpc = await mockRpc("0x19190");
    try {
      const sekisho = client(rpc.url);
      const zero = "0x0000000000000000000000000000000000000000";
      await expect(sekisho.getPayTo(zero)).rejects.toThrow(/0x0000/);
      await expect(sekisho.pending(zero)).rejects.toThrow(/0x0000/);
      await expect(sekisho.distribute(zero)).rejects.toThrow(/0x0000/);
      await expect(sekisho.createVault(zero)).rejects.toThrow(/0x0000/);
      expect(rpc.sent).toHaveLength(0);
    } finally {
      rpc.server.close();
    }
  });
});
