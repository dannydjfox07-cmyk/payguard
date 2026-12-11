import type { Address, Hex } from "viem";

const addressKey = (address: string) => address.toLowerCase();

export interface RetryAuthorizationFields {
  chainId: number;
  contractAddress: string;
  invoiceId: number;
  onchainInvoiceId: string;
  recipient: string;
  amountRaw: string;
  expiresAt: number;
  nonce: string;
}

// Fixed-order JSON gives personal_sign a deterministic, unambiguous payload.
export function retryAuthorizationMessage(fields: RetryAuthorizationFields): string {
  return `PayGuard autonomous payment retry authorization\n${JSON.stringify({
    chainId: fields.chainId,
    contractAddress: addressKey(fields.contractAddress),
    invoiceId: fields.invoiceId,
    onchainInvoiceId: fields.onchainInvoiceId.toLowerCase(),
    recipient: addressKey(fields.recipient),
    amountRaw: fields.amountRaw,
    expiresAt: fields.expiresAt,
    nonce: fields.nonce.toLowerCase(),
  })}`;
}

export async function verifyRetryAuthorization(input: {
  fields: RetryAuthorizationFields;
  expected: Omit<RetryAuthorizationFields, "expiresAt" | "nonce">;
  address: string;
  owner: string;
  signature: string;
  now?: number;
  verify: (address: Address, message: string, signature: Hex) => Promise<boolean>;
}): Promise<boolean> {
  const { fields, expected } = input;
  const now = input.now ?? Date.now();
  try {
    if (!/^0x[0-9a-fA-F]{40}$/.test(input.address) || !/^0x[0-9a-fA-F]{40}$/.test(input.owner) || addressKey(input.address) !== addressKey(input.owner)) return false;
    if (!Number.isSafeInteger(fields.chainId) || fields.chainId !== expected.chainId) return false;
    if (!/^0x[0-9a-fA-F]{40}$/.test(fields.contractAddress) || addressKey(fields.contractAddress) !== addressKey(expected.contractAddress)) return false;
    if (fields.invoiceId !== expected.invoiceId) return false;
    if (fields.onchainInvoiceId.toLowerCase() !== expected.onchainInvoiceId.toLowerCase()) return false;
    if (!/^0x[0-9a-fA-F]{40}$/.test(fields.recipient) || addressKey(fields.recipient) !== addressKey(expected.recipient)) return false;
    if (!/^(0|[1-9]\d*)$/.test(fields.amountRaw) || fields.amountRaw !== expected.amountRaw) return false;
    if (!Number.isSafeInteger(fields.expiresAt) || fields.expiresAt <= now || fields.expiresAt > now + 5 * 60 * 1000) return false;
    if (!/^0x[0-9a-fA-F]{64}$/.test(fields.nonce)) return false;
    return await input.verify(
      input.address as Address,
      retryAuthorizationMessage(fields),
      input.signature as Hex,
    );
  } catch {
    return false;
  }
}
