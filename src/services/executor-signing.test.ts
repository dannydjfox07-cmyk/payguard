import { describe, expect, test } from "bun:test";
import { createWalletClient, custom, defineChain, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { assertExecutorConfiguration, requireLocalExecutorAccount } from "../blockchain/executor-configuration";

const chain = defineChain({
  id: 44005,
  name: "QDay Aevum Testnet",
  nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc-test.qday.info"] } },
});
const abi = parseAbi(["function deposit(uint256 amount)"]);
const contract = "0x1111111111111111111111111111111111111111" as const;

function walletWithRecorder(methods: string[], rawTransactions: string[]) {
  const account = privateKeyToAccount(`0x${"01".repeat(32)}` as Hex);
  const transport = custom({
    request: async ({ method, params }: { method: string; params?: readonly unknown[] }) => {
      methods.push(method);
      if (method === "eth_sendRawTransaction") {
        const raw = params?.[0];
        if (typeof raw === "string") rawTransactions.push(raw);
        return `0x${"ab".repeat(32)}`;
      }
      if (method === "eth_sendTransaction") return `0x${"cd".repeat(32)}`;
      if (method === "eth_chainId") return "0xabe5";
      throw new Error(`Unexpected mock RPC method: ${method}`);
    },
  } as never);
  return { account, client: createWalletClient({ account, chain, transport }) };
}

describe("executor signing configuration", () => {
  test("WalletClient with the local account submits a signed raw transaction", async () => {
    const methods: string[] = [];
    const rawTransactions: string[] = [];
    const { account, client } = walletWithRecorder(methods, rawTransactions);
    const signer = requireLocalExecutorAccount(client.account);
    await client.writeContract({
      account: signer,
      address: contract,
      abi,
      functionName: "deposit",
      args: [250_000n],
      chainId: 44005,
      nonce: 0,
      gas: 100_000n,
      gasPrice: 1n,
    } as never);
    expect(account.address).toBe(signer.address);
    expect(methods).toEqual(["eth_sendRawTransaction"]);
    expect(rawTransactions).toHaveLength(1);
    expect(rawTransactions[0]).toMatch(/^0x[0-9a-f]+$/i);
  });

  test("an address string overrides the local signer and selects eth_sendTransaction", async () => {
    const methods: string[] = [];
    const rawTransactions: string[] = [];
    const { account, client } = walletWithRecorder(methods, rawTransactions);
    await client.writeContract({
      account: account.address,
      address: contract,
      abi,
      functionName: "deposit",
      args: [250_000n],
      chainId: 44005,
      nonce: 0,
      gas: 100_000n,
      gasPrice: 1n,
    } as never);
    expect(methods).toContain("eth_sendTransaction");
    expect(rawTransactions).toHaveLength(0);
  });

  test("rejects non-local accounts, wrong chain, and executor address mismatches", () => {
    const local = privateKeyToAccount(`0x${"02".repeat(32)}` as Hex);
    expect(requireLocalExecutorAccount(local).address).toBe(local.address);
    expect(() => requireLocalExecutorAccount(local.address)).toThrow("locally derived signing account");
    const correct = { chainId: 44005, expectedChainId: 44005, accountType: "local", accountAddress: local.address, configuredAddress: local.address, contractExecutor: local.address };
    expect(() => assertExecutorConfiguration(correct)).not.toThrow();
    expect(() => assertExecutorConfiguration({ ...correct, chainId: 1 })).toThrow("chain mismatch");
    expect(() => assertExecutorConfiguration({ ...correct, accountType: "json-rpc" })).toThrow("locally derived");
    expect(() => assertExecutorConfiguration({ ...correct, contractExecutor: "0x3333333333333333333333333333333333333333" })).toThrow("PayGuard contract executor");
  });
});
