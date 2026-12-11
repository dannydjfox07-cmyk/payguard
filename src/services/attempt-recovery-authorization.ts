import type { Address, Hex } from "viem";

export interface AttemptRecoveryAuthorizationFields {
  chainId: number;
  contractAddress: string;
  invoiceId: number;
  attemptId: number;
  onchainInvoiceId: string;
  recipient: string;
  amountRaw: string;
  attemptUpdatedAt: string;
  errorHash: string;
  expiresAt: number;
  nonce: string;
}

export function attemptRecoveryAuthorizationMessage(fields: AttemptRecoveryAuthorizationFields) {
  return `PayGuard owner-authorized recovery of a proven pre-broadcast payment failure\n${JSON.stringify({
    chainId: fields.chainId,
    contractAddress: fields.contractAddress.toLowerCase(),
    invoiceId: fields.invoiceId,
    attemptId: fields.attemptId,
    onchainInvoiceId: fields.onchainInvoiceId.toLowerCase(),
    recipient: fields.recipient.toLowerCase(),
    amountRaw: fields.amountRaw,
    attemptUpdatedAt: fields.attemptUpdatedAt,
    errorHash: fields.errorHash.toLowerCase(),
    expiresAt: fields.expiresAt,
    nonce: fields.nonce.toLowerCase(),
    recoveryCode: "RPC_METHOD_NOT_IMPLEMENTED_BEFORE_BROADCAST",
  })}`;
}

export async function verifyAttemptRecoveryAuthorization(input: {
  fields: AttemptRecoveryAuthorizationFields;
  expected: Omit<AttemptRecoveryAuthorizationFields, "expiresAt" | "nonce">;
  address: string;
  owner: string;
  signature: string;
  now?: number;
  verify: (address: Address, message: string, signature: Hex) => Promise<boolean>;
}): Promise<boolean> {
  const { fields, expected } = input;
  const now = input.now ?? Date.now();
  try {
    const addressPattern = /^0x[0-9a-fA-F]{40}$/;
    if (!addressPattern.test(input.address) || !addressPattern.test(input.owner)) return false;
    if (input.address.toLowerCase() !== input.owner.toLowerCase()) return false;
    if (fields.chainId !== expected.chainId || !Number.isSafeInteger(fields.chainId)) return false;
    if (fields.contractAddress.toLowerCase() !== expected.contractAddress.toLowerCase()) return false;
    if (fields.invoiceId !== expected.invoiceId || fields.attemptId !== expected.attemptId) return false;
    if (fields.onchainInvoiceId.toLowerCase() !== expected.onchainInvoiceId.toLowerCase()) return false;
    if (fields.recipient.toLowerCase() !== expected.recipient.toLowerCase()) return false;
    if (fields.amountRaw !== expected.amountRaw || !/^(0|[1-9]\d*)$/.test(fields.amountRaw)) return false;
    if (fields.attemptUpdatedAt !== expected.attemptUpdatedAt || fields.errorHash.toLowerCase() !== expected.errorHash.toLowerCase()) return false;
    if (!Number.isSafeInteger(fields.expiresAt) || fields.expiresAt <= now || fields.expiresAt > now + 5 * 60 * 1000) return false;
    if (!/^0x[0-9a-fA-F]{64}$/.test(fields.nonce) || !/^0x[0-9a-fA-F]{64}$/.test(fields.errorHash)) return false;
    return await input.verify(input.address as Address, attemptRecoveryAuthorizationMessage(fields), input.signature as Hex);
  } catch {
    return false;
  }
}
