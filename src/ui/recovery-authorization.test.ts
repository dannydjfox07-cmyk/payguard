import { describe, expect, test } from "bun:test";
import { keccak256, parseUnits, stringToHex } from "viem";
import { generateInvoiceId } from "../../src/blockchain/invoice-id";
import { attemptRecoveryAuthorizationMessage } from "../../src/services/attempt-recovery-authorization";
import {
  cancelRecoveryFlow,
  signRecoveryChallenge,
  submitConfirmedRecovery,
  validateRecoveryChallenge,
  type RecoveryChallenge,
  type RecoveryInvoice,
  type RecoveryNetwork,
  type SignedRecoveryAuthorization,
} from "./recovery-authorization";

const owner = "0xee2b2f61A71580d6aAE41C421D85b8C54181a5Bc";
const recipient = "0xf3f0F1d3a5A49425Fd5fb62ff7b2198e755dE806";
const contract = "0xadD7E275a42F093a9c05b5919841AD2796C761ef";
const executor = "0x9965b8727BadbcB1Ed93965c213872C575F8931F";
const originalError = "Transaction submission outcome is uncertain. Details: the method is currently not implemented: eth_sendTransaction";
const invoice: RecoveryInvoice = {
  id: 26,
  supplier: "Acme Software Ltd",
  invoice_number: "INV-PG-LOWVAULT-TEST-20261210-02",
  amount: "0.25",
  currency: "tUSD8",
  recipient,
  execution_status: "unknown",
  payment_onchain_invoice_id: generateInvoiceId("Acme Software Ltd", "INV-PG-LOWVAULT-TEST-20261210-02"),
  payment_attempt_id: 1,
  payment_status: "unknown",
  payment_tx_hash: null,
  payment_error: originalError,
  payment_updated_at: "2026-12-10 17:28:54",
};
const network: RecoveryNetwork = { chainId: 44005, contract, owner, executor, tokenDecimals: 6 };

function makeChallenge(now = Date.now()): RecoveryChallenge {
  const fields = {
    chainId: 44005,
    contractAddress: contract,
    invoiceId: 26,
    attemptId: 1,
    onchainInvoiceId: invoice.payment_onchain_invoice_id!,
    recipient,
    amountRaw: parseUnits(invoice.amount, 6).toString(),
    attemptUpdatedAt: invoice.payment_updated_at!,
    errorHash: keccak256(stringToHex(originalError)),
    expiresAt: now + 60_000,
    nonce: `0x${"a".repeat(64)}`,
  };
  return {
    fields,
    message: attemptRecoveryAuthorizationMessage(fields),
    owner,
    evidence: {
      chainId: 44005,
      contractAddress: contract,
      executorAddress: executor,
      paidOnChain: false,
      eventScanComplete: true,
      matchingPaymentEvents: 0,
      conflictingInvoiceEvents: 0,
      executorNonce: 1,
      headBlock: "5377393",
      eventSearchFromBlock: "5357907",
      eventSearchToBlock: "5377393",
    },
  };
}

describe("buyer two-stage recovery authorization", () => {
  test("signing requests only personal_sign and never invokes the recovery POST", async () => {
    const challenge = makeChallenge();
    const methods: string[] = [];
    const pending = await signRecoveryChallenge({
      challenge,
      invoice,
      network,
      address: owner,
      chainId: 44005,
      provider: { request: async ({ method }) => { methods.push(method); return `0x${"12".repeat(65)}`; } },
    });
    expect(methods).toEqual(["personal_sign"]);
    expect(pending.signature).toMatch(/^0x[0-9a-f]{130}$/i);
  });

  test("recovery POST is blocked until explicit confirmation and sent exactly once after it", async () => {
    const pending: SignedRecoveryAuthorization = {
      invoice,
      challenge: makeChallenge(),
      address: owner,
      signature: `0x${"12".repeat(65)}`,
    };
    let postCalls = 0;
    const post = async () => {
      postCalls++;
      return { recovered: true, auditId: 4, status: "awaiting_funds", retryStarted: false };
    };
    await expect(submitConfirmedRecovery({ pending, explicitlyConfirmed: false, post })).rejects.toThrow("Buyer confirmation is required");
    expect(postCalls).toBe(0);
    await expect(submitConfirmedRecovery({ pending, explicitlyConfirmed: true, post })).resolves.toMatchObject({ recovered: true, retryStarted: false });
    expect(postCalls).toBe(1);
  });

  test("expired challenge cannot be signed or submitted", async () => {
    const challenge = makeChallenge(Date.now() - 120_000);
    await expect(signRecoveryChallenge({ challenge, invoice, network, address: owner, chainId: 44005, provider: { request: async () => `0x${"12".repeat(65)}` } })).rejects.toThrow("expired");
    let postCalls = 0;
    const pending: SignedRecoveryAuthorization = { invoice, challenge, address: owner, signature: `0x${"12".repeat(65)}` };
    await expect(submitConfirmedRecovery({ pending, explicitlyConfirmed: true, post: async () => { postCalls++; return { recovered: true, auditId: 4, status: "awaiting_funds", retryStarted: false }; } })).rejects.toThrow("expired");
    expect(postCalls).toBe(0);
  });

  test("wrong wallet or chain is rejected before asking the wallet to sign", async () => {
    let signCalls = 0;
    const input = { challenge: makeChallenge(), invoice, network, address: "0x1111111111111111111111111111111111111111", chainId: 44005, provider: { request: async () => { signCalls++; return `0x${"12".repeat(65)}`; } } };
    await expect(signRecoveryChallenge(input)).rejects.toThrow("not the current PayGuard contract owner");
    await expect(signRecoveryChallenge({ ...input, address: owner, chainId: 1 })).rejects.toThrow("different network");
    expect(signCalls).toBe(0);
  });

  test("cancellation discards the in-memory signed authorization", () => {
    expect(cancelRecoveryFlow()).toEqual({ kind: "idle" });
  });

  test("API failure is surfaced once and is not retried automatically", async () => {
    const pending: SignedRecoveryAuthorization = { invoice, challenge: makeChallenge(), address: owner, signature: `0x${"12".repeat(65)}` };
    let postCalls = 0;
    await expect(submitConfirmedRecovery({
      pending,
      explicitlyConfirmed: true,
      post: async () => { postCalls++; throw new Error("API unavailable"); },
    })).rejects.toThrow("API unavailable");
    expect(postCalls).toBe(1);
  });

  test("mutated invoice, attempt, error, or evidence fields fail challenge validation", () => {
    const challenge = makeChallenge();
    validateRecoveryChallenge({ challenge, invoice, network, address: owner, chainId: 44005 });
    expect(() => validateRecoveryChallenge({ challenge: { ...challenge, fields: { ...challenge.fields, amountRaw: "250001" } }, invoice, network, address: owner, chainId: 44005 })).toThrow("recipient or raw amount");
    expect(() => validateRecoveryChallenge({ challenge, invoice: { ...invoice, payment_attempt_id: 2 }, network, address: owner, chainId: 44005 })).toThrow("invoice and payment attempt");
    expect(() => validateRecoveryChallenge({ challenge: { ...challenge, evidence: { ...challenge.evidence, eventScanComplete: false } }, invoice, network, address: owner, chainId: 44005 })).toThrow("On-chain recovery evidence");
  });
});
