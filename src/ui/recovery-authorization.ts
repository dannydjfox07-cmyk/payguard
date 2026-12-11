import { keccak256, parseUnits, stringToHex } from "viem";
import { attemptRecoveryAuthorizationMessage, type AttemptRecoveryAuthorizationFields } from "../../src/services/attempt-recovery-authorization";
import { generateInvoiceId } from "../../src/blockchain/invoice-id";

export interface RecoveryInvoice {
  id: number;
  supplier: string;
  invoice_number: string;
  amount: string;
  currency: string;
  recipient: string;
  execution_status: string;
  payment_onchain_invoice_id: string | null;
  payment_attempt_id: number | null;
  payment_status: string | null;
  payment_tx_hash: string | null;
  payment_error: string | null;
  payment_updated_at: string | null;
}

export interface RecoveryNetwork {
  chainId: number;
  contract: string;
  owner: string | null;
  executor: string | null;
  tokenDecimals: number | null;
}

export interface RecoveryChallenge {
  fields: AttemptRecoveryAuthorizationFields;
  message: string;
  owner: string;
  evidence: {
    chainId: number;
    contractAddress: string;
    executorAddress: string;
    paidOnChain: boolean;
    eventScanComplete: boolean;
    matchingPaymentEvents: number;
    conflictingInvoiceEvents: number;
    executorNonce: number;
    headBlock: string;
    eventSearchFromBlock: string;
    eventSearchToBlock: string;
  };
}

export interface SignedRecoveryAuthorization {
  invoice: RecoveryInvoice;
  challenge: RecoveryChallenge;
  address: string;
  signature: `0x${string}`;
}

export interface RecoveryPostResponse {
  recovered: boolean;
  auditId: number;
  status: string;
  retryStarted: boolean;
}

export type RecoveryFlowState =
  | { kind: "idle" }
  | { kind: "loading"; invoice: RecoveryInvoice }
  | { kind: "signing"; invoice: RecoveryInvoice }
  | { kind: "review"; pending: SignedRecoveryAuthorization }
  | { kind: "submitting"; pending: SignedRecoveryAuthorization }
  | { kind: "expired"; invoice: RecoveryInvoice }
  | { kind: "result"; invoice: RecoveryInvoice; response: RecoveryPostResponse }
  | { kind: "error"; invoice: RecoveryInvoice; stage: "challenge" | "signature" | "submission"; message: string };

export interface RecoveryWalletProvider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export function validateRecoveryChallenge(input: {
  challenge: RecoveryChallenge;
  invoice: RecoveryInvoice;
  network: RecoveryNetwork;
  address: string;
  chainId: number;
  now?: number;
}): void {
  const { challenge, invoice, network, address, chainId } = input;
  const fields = challenge.fields;
  const now = input.now ?? Date.now();
  const equalAddress = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
  if (invoice.execution_status !== "unknown" || invoice.payment_status !== "unknown" || invoice.payment_tx_hash !== null || invoice.payment_attempt_id === null || !invoice.payment_error || !invoice.payment_updated_at) {
    throw new Error("This invoice no longer has a recoverable unknown payment attempt.");
  }
  if (address.toLowerCase() !== challenge.owner.toLowerCase() || address.toLowerCase() !== network.owner?.toLowerCase()) {
    throw new Error("The connected wallet is not the current PayGuard contract owner.");
  }
  if (chainId !== network.chainId || fields.chainId !== network.chainId || challenge.evidence.chainId !== network.chainId) {
    throw new Error("The recovery challenge is for a different network.");
  }
  if (!equalAddress(fields.contractAddress, network.contract)
    || !equalAddress(challenge.evidence.contractAddress, network.contract)) {
    throw new Error("The recovery challenge is for a different PayGuard contract.");
  }
  if (!network.executor || !equalAddress(challenge.evidence.executorAddress, network.executor)) {
    throw new Error("The configured executor does not match the verified recovery challenge.");
  }
  const expectedOnchainId = generateInvoiceId(invoice.supplier, invoice.invoice_number);
  const decimals = network.tokenDecimals;
  if (decimals === null || !Number.isInteger(decimals) || decimals < 0) {
    throw new Error("Token decimals are unavailable; the raw payment amount cannot be verified.");
  }
  const expectedAmount = parseUnits(invoice.amount, decimals).toString();
  const expectedErrorHash = keccak256(stringToHex(invoice.payment_error));
  if (fields.invoiceId !== invoice.id || fields.attemptId !== invoice.payment_attempt_id) {
    throw new Error("The recovery challenge does not match this invoice and payment attempt.");
  }
  if (fields.onchainInvoiceId.toLowerCase() !== expectedOnchainId.toLowerCase()) {
    throw new Error("The recovery challenge contains a different on-chain invoice ID.");
  }
  if (!invoice.payment_onchain_invoice_id || invoice.payment_onchain_invoice_id.toLowerCase() !== expectedOnchainId.toLowerCase()) {
    throw new Error("The stored invoice and payment attempt on-chain IDs do not match.");
  }
  if (!equalAddress(fields.recipient, invoice.recipient) || fields.amountRaw !== expectedAmount) {
    throw new Error("The recovery challenge recipient or raw amount does not match the invoice.");
  }
  if (fields.attemptUpdatedAt !== invoice.payment_updated_at || fields.errorHash.toLowerCase() !== expectedErrorHash.toLowerCase()) {
    throw new Error("The recovery challenge does not bind the original payment attempt failure.");
  }
  if (!Number.isSafeInteger(fields.expiresAt) || fields.expiresAt <= now || fields.expiresAt > now + 5 * 60 * 1000) {
    throw new Error("The recovery challenge has expired or has an invalid expiry. Fetch a fresh challenge.");
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(fields.nonce)) {
    throw new Error("The recovery challenge nonce is invalid.");
  }
  if (challenge.evidence.paidOnChain
    || !challenge.evidence.eventScanComplete
    || challenge.evidence.matchingPaymentEvents !== 0
    || challenge.evidence.conflictingInvoiceEvents !== 0) {
    throw new Error("On-chain recovery evidence is not clear; do not sign this challenge.");
  }
  if (challenge.message !== attemptRecoveryAuthorizationMessage(fields)) {
    throw new Error("The recovery challenge message does not match its signed fields.");
  }
}

export async function signRecoveryChallenge(input: {
  provider: RecoveryWalletProvider;
  challenge: RecoveryChallenge;
  invoice: RecoveryInvoice;
  network: RecoveryNetwork;
  address: string;
  chainId: number;
  now?: number;
}): Promise<SignedRecoveryAuthorization> {
  validateRecoveryChallenge(input);
  const messageBytes = new TextEncoder().encode(input.challenge.message);
  const hexMessage = `0x${Array.from(messageBytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const signature = await input.provider.request({
    method: "personal_sign",
    params: [hexMessage, input.address],
  });
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new Error("The wallet did not return a valid recovery signature.");
  }
  if (input.challenge.fields.expiresAt <= Date.now()) {
    throw new Error("The recovery challenge expired while the wallet was signing. Fetch a fresh challenge.");
  }
  return { invoice: input.invoice, challenge: input.challenge, address: input.address, signature: signature as `0x${string}` };
}

export async function submitConfirmedRecovery(input: {
  pending: SignedRecoveryAuthorization;
  explicitlyConfirmed: boolean;
  post: (path: string, init: RequestInit) => Promise<RecoveryPostResponse>;
}): Promise<RecoveryPostResponse> {
  if (!input.explicitlyConfirmed) throw new Error("Buyer confirmation is required before submitting recovery authorization.");
  if (input.pending.challenge.fields.expiresAt <= Date.now()) {
    throw new Error("The recovery challenge has expired. Fetch a new challenge and sign again.");
  }
  return input.post(`/api/invoices/${input.pending.invoice.id}/recover-payment-attempt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      address: input.pending.address,
      signature: input.pending.signature,
      fields: input.pending.challenge.fields,
    }),
  });
}

export function cancelRecoveryFlow(): RecoveryFlowState {
  return { kind: "idle" };
}
