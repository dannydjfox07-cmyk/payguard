import type { PaymentAttemptStatus } from "./payment-attempts";
import type { InvoiceExecutionStatus } from "../invoice/invoice-records";

export function classifyExecutionFailure(
  message: string,
  attemptStatus: PaymentAttemptStatus | null,
): { status: InvoiceExecutionStatus; reason: string } {
  if (message.includes("Insufficient available vault balance.")) {
    return { status: "awaiting_funds", reason: "Payment is waiting for sufficient available funds in the PayGuard vault." };
  }
  if (attemptStatus === "failed") {
    return { status: "failed", reason: "Payment could not be completed. The buyer is reviewing the issue." };
  }
  if (attemptStatus) {
    return { status: "unknown", reason: "Payment submission requires reconciliation before it can be retried." };
  }
  return { status: "unknown", reason: "Payment execution could not be verified. Reconciliation is required before retrying." };
}

export function canRetryAutonomousPayment(input: {
  invoiceStatus: string;
  policyDecision: string | null;
  executionStatus: string;
  paymentAttemptExists: boolean;
}): boolean {
  return input.invoiceStatus === "approved"
    && input.policyDecision === "AUTO_APPROVED"
    && input.executionStatus === "awaiting_funds"
    && !input.paymentAttemptExists;
}

export function hasConfirmedPayment(status: string | null, transactionHash: string | null): boolean {
  return status === "confirmed" && transactionHash !== null;
}

export async function preparePaymentIfAvailable<T>(
  amount: bigint,
  vaultBalance: bigint,
  reservedBalance: bigint,
  prepare: () => Promise<T>,
): Promise<T> {
  if (amount > vaultBalance - reservedBalance) {
    throw new Error("Insufficient available vault balance.");
  }
  return prepare();
}
