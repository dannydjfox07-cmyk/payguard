import {
  keccak256,
  stringToBytes,
  type Hex,
} from "viem";

export function generateInvoiceId(
  supplier: string,
  invoiceNumber: string,
): Hex {
  const normalized = [
    supplier.trim().toLowerCase(),
    invoiceNumber.trim().toLowerCase(),
  ].join("::");

  return keccak256(stringToBytes(normalized));
}