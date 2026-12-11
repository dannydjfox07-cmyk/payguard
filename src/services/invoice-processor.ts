import { parseInvoice } from "../invoice/invoice-parser";

import {
  registerInvoice,
  updateInvoiceStatus,
  getInvoiceById,
  updateInvoicePolicyDecision,
  updateInvoiceExecution,
} from "../invoice/invoice-records";
import { getPaymentAttemptByInvoiceId } from "./payment-attempts";
import { classifyExecutionFailure } from "./execution-state";

import { verifyInvoice } from "./verification";
import { evaluatePaymentPolicy } from "./payment-policy";
import { executeAutonomousPayment } from "./payment-executor";
import { getAutonomousSpending } from "../blockchain/payguard-reads";
import { requestHumanApproval } from "./human-approval";

export async function processInvoice(
  invoiceText: string,
  onInvoiceRegistered?: (invoiceId: number) => Promise<void> | void,
) {
  console.log("\n========== PAYGUARD PROCESSING ==========\n");

  // STEP 1: Extract invoice information.
  console.log("Step 1: Extracting invoice...");

  const invoice = await parseInvoice(invoiceText);

  console.log("Invoice extracted:", invoice.invoiceNumber);

  // STEP 2: Register invoice and detect duplicates.
  console.log("\nStep 2: Registering invoice...");

  const registration = registerInvoice(invoice);

  if (!registration.success) {
    return {
      success: false,
      status: "rejected",
      paymentDecision: "BLOCKED",
      invoiceNumber: invoice.invoiceNumber,
      reasons: ["Duplicate invoice detected."],
    };
  }

  const invoiceId = registration.invoiceId!;
  await onInvoiceRegistered?.(invoiceId);

  // STEP 3: Verify purchase order.
  console.log("\nStep 3: Verifying purchase order...");

  const verification = verifyInvoice(invoice);

  console.log("Verification:", verification);

  // STEP 4: Evaluate payment policy.
  console.log("\nStep 4: Evaluating payment policy...");

  const spending = await getAutonomousSpending();

  console.log(
    "Current rolling autonomous spending:",
    spending.formatted,
    "tUSD8",
  );

  const policy = evaluatePaymentPolicy({
    invoice,
    verification,
    isDuplicate: false,
    monthlySpend: spending.formatted,
  });
  updateInvoicePolicyDecision(invoiceId, policy.decision);
  console.log("Payment decision:", policy.decision);

  // STEP 5: Handle the policy decision.
  console.log("\nStep 5: Processing payment decision...");

  if (policy.decision === "BLOCKED") {
    updateInvoiceStatus(invoiceId, "rejected");
    updateInvoiceExecution(invoiceId, "not_started", "Payment was blocked by PayGuard policy.");

    return {
      success: true,
      status: "rejected",
      invoice: getInvoiceById(invoiceId),
      paymentDecision: "BLOCKED",
      verification,
      policy,
      message: "Invoice rejected by PayGuard.",
    };
  }

  // Move invoice into verified state.
  updateInvoiceStatus(invoiceId, "verified");

  // HUMAN REVIEW: Request on-chain approval from the buyer.
  if (policy.decision === "HUMAN_REVIEW") {
    updateInvoiceExecution(invoiceId, "awaiting_buyer_approval");
    console.log("\nStep 6: Requesting human approval...");

    try {
      const approval = await requestHumanApproval({
        id: invoiceId,
        supplier: invoice.supplier,
        invoiceNumber: invoice.invoiceNumber,
        recipient: invoice.recipient,
        amount: invoice.amount,
      });

      // Only mark pending after the on-chain request is confirmed.
      updateInvoiceStatus(invoiceId, "pending_approval");

      return {
        success: true,
        status: "pending_approval",
        invoice: getInvoiceById(invoiceId),
        paymentDecision: "HUMAN_REVIEW",
        verification,
        policy,
        approval,
        message: "Invoice is awaiting buyer approval.",
      };
    } catch (error) {
      const errorMessage = "Buyer approval could not be requested. Reconciliation is required.";
      updateInvoiceExecution(invoiceId, "unknown", errorMessage);

      console.error("\nHuman approval request failed:", errorMessage);

      return {
        success: false,
        status: "verified",
        invoice: getInvoiceById(invoiceId),
        paymentDecision: "HUMAN_REVIEW",
        verification,
        policy,
        approval: null,
        error: errorMessage,
        message:
          "Invoice passed verification, but the approval request requires investigation.",
      };
    }
  }
  // AUTO APPROVED: Prepare for autonomous execution.
  updateInvoiceStatus(invoiceId, "approved");
  updateInvoiceExecution(invoiceId, "processing");

  console.log("\nStep 6: Executing autonomous payment...");

  try {
    const payment = await executeAutonomousPayment({
      id: invoiceId,
      supplier: invoice.supplier,
      invoiceNumber: invoice.invoiceNumber,
      recipient: invoice.recipient,
      amount: invoice.amount,
    });

    console.log("\nStep 7: Payment confirmed.");

    return {
      success: true,
      status: "paid",
      invoice: getInvoiceById(invoiceId),
      paymentDecision: "AUTO_APPROVED",
      verification,
      policy,
      payment,
      message: "Invoice successfully paid on-chain.",
    };
  } catch (error) {
    const attempt = getPaymentAttemptByInvoiceId(invoiceId);
    const outcome = classifyExecutionFailure(error instanceof Error ? error.message : "", attempt?.status ?? null);
    updateInvoiceExecution(invoiceId, outcome.status, outcome.reason);

    console.error("\nAutonomous payment failed:", outcome.status);

    // Keep the invoice approved.
    // A failed or uncertain transaction must not be treated as a rejection.
    return {
      success: false,
      status: "approved",
      executionStatus: outcome.status,
      invoice: getInvoiceById(invoiceId),
      paymentDecision: "AUTO_APPROVED",
      verification,
      policy,
      payment: null,
      error: outcome.reason,
      message:
        "Invoice passed policy checks, but payment execution requires investigation.",
    };
  }
}
