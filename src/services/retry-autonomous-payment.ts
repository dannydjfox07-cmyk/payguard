import { getInvoiceById, claimInvoicePaymentRetry, updateInvoiceExecution } from "../invoice/invoice-records";
import { getPaymentAttemptByInvoiceId, isRecoveredAttemptClaimed } from "./payment-attempts";
import { executeAutonomousPayment } from "./payment-executor";
import { classifyExecutionFailure } from "./execution-state";

export async function retryAutonomousPayment(invoiceId: number) {
  if (!claimInvoicePaymentRetry(invoiceId)) {
    throw new Error("This invoice is not waiting for funds, or a payment attempt already exists.");
  }

  const invoice = getInvoiceById(invoiceId);
  if (!invoice) throw new Error("Invoice not found.");

  try {
    const payment = await executeAutonomousPayment({
      id: invoice.id,
      supplier: invoice.supplier,
      invoiceNumber: invoice.invoice_number,
      recipient: invoice.recipient,
      amount: invoice.amount,
    });
    return { success: true, status: "paid", executionStatus: "confirmed", payment };
  } catch (error) {
    const attempt = getPaymentAttemptByInvoiceId(invoiceId);
    const attemptStatus = isRecoveredAttemptClaimed(invoiceId) ? null : attempt?.status ?? null;
    const outcome = classifyExecutionFailure(error instanceof Error ? error.message : "", attemptStatus);
    updateInvoiceExecution(invoiceId, outcome.status, outcome.reason);
    return { success: false, status: "approved", executionStatus: outcome.status, executionReason: outcome.reason };
  }
}
