import {
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  http,
  type Address,
  type Hex,
} from "viem";

import { privateKeyToAccount } from "viem/accounts";

const rpcUrl = process.env.QDAY_RPC_URL;
const executorPrivateKey = process.env.EXECUTOR_PRIVATE_KEY;
const payGuardAddress = process.env.PAYGUARD_ADDRESS;
const tusd8Address = process.env.TUSD8_ADDRESS;

if (!rpcUrl) throw new Error("QDAY_RPC_URL is missing.");
if (!executorPrivateKey) throw new Error("EXECUTOR_PRIVATE_KEY is missing.");
if (!payGuardAddress) throw new Error("PAYGUARD_ADDRESS is missing.");
if (!tusd8Address) throw new Error("TUSD8_ADDRESS is missing.");

if (!/^0x[0-9a-fA-F]{64}$/.test(executorPrivateKey)) {
  throw new Error("Invalid executor private key format.");
}

export const qdayChain = defineChain({
  id: 44005,
  name: "QDay Aevum Testnet",
  nativeCurrency: {
    name: "tQDAY",
    symbol: "tQDAY",
    decimals: 18,
  },
  rpcUrls: {
    default: {
      http: [rpcUrl],
    },
  },
  blockExplorers: {
    default: {
      name: "QDay Explorer",
      url: "https://explorer-test.qday.info",
    },
  },
});

export const PAYGUARD_ADDRESS: Address = getAddress(payGuardAddress);
export const TUSD8_ADDRESS: Address = getAddress(tusd8Address);

const executorAccount = privateKeyToAccount(
  executorPrivateKey as Hex,
);

export const publicClient = createPublicClient({
  chain: qdayChain,
  transport: http(rpcUrl),
});

export const executorWalletClient = createWalletClient({
  account: executorAccount,
  chain: qdayChain,
  transport: http(rpcUrl),
});

export const EXECUTOR_ADDRESS = executorAccount.address;
