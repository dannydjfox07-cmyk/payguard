import { db } from "../database/db";
import type { Database } from "bun:sqlite";
import { hasConfirmedPayment } from "./execution-state";

export type SupplierLifecycle = "submitted" | "processing" | "blocked" | "awaiting_buyer_approval" | "approved" | "awaiting_funds" | "payment_processing" | "paid" | "failed" | "unknown";
export type SupplierTrackingRecord = {
  id: number;
  supplier: string; invoice_number: string; amount: string; currency: string; created_at: string;
  invoice_status: string; policy_decision: string | null; execution_status: string; execution_reason: string | null;
  payment_status: string | null; payment_tx_hash: string | null; approval_status: string | null;
};
export type SupplierTrackingDto = {
  invoiceNumber: string; supplier: string; amount: string; currency: string; submittedAt: string;
  policyDecision: string | null; lifecycle: SupplierLifecycle; explanation: string | null;
  transactionHash: string | null; explorer: string | null;
};

export function toSupplierTrackingDto(
  record: SupplierTrackingRecord,
  options: { confirmedApprovalPaymentHash?: string | null; approvalStatus?: string | null; explorer?: string | null } = {},
): SupplierTrackingDto {
  let lifecycle: SupplierLifecycle = "submitted";
  let explanation: string | null = null;
  let transactionHash: string | null = null;
  const paymentConfirmed = hasConfirmedPayment(record.payment_status, record.payment_tx_hash);
  const approvalStatus = options.approvalStatus ?? record.approval_status;
  const policyDecision = record.policy_decision === "AUTO_APPROVED" || record.policy_decision === "HUMAN_REVIEW" || record.policy_decision === "BLOCKED"
    ? record.policy_decision
    : null;

  if (record.invoice_status === "rejected" || policyDecision === "BLOCKED") {
    lifecycle = "blocked";
    explanation = "The invoice did not pass PayGuard policy checks.";
  } else if (record.payment_status === "unknown" || approvalStatus === "unknown" || approvalStatus === "conflict" || record.execution_status === "unknown") {
    lifecycle = "unknown";
    explanation = "Payment status is being reconciled. Check again later.";
  } else if (record.payment_status === "failed" || approvalStatus === "failed" || record.execution_status === "failed") {
    lifecycle = "failed";
    explanation = "Payment could not be completed. The buyer is reviewing the issue.";
  } else if (paymentConfirmed) {
    lifecycle = "paid";
    transactionHash = record.payment_tx_hash;
  } else if (options.confirmedApprovalPaymentHash) {
    lifecycle = "paid";
    transactionHash = options.confirmedApprovalPaymentHash;
  } else if (approvalStatus === "rejected") {
    lifecycle = "blocked";
    explanation = "The buyer rejected the payment request.";
  } else if (approvalStatus === "pending" || record.execution_status === "awaiting_buyer_approval") {
    lifecycle = "awaiting_buyer_approval";
    explanation = "The invoice passed checks and is awaiting buyer approval.";
  } else if (record.execution_status === "awaiting_funds") {
    lifecycle = "awaiting_funds";
    explanation = "The invoice was approved by policy. Payment has not been initiated because the PayGuard vault has insufficient available funds.";
  } else if (record.payment_status === "submitted" || record.payment_status === "prepared" || record.execution_status === "submitted" || record.execution_status === "processing") {
    lifecycle = "payment_processing";
    explanation = "Payment has been initiated and is awaiting confirmation.";
  } else if (policyDecision === "AUTO_APPROVED" || record.invoice_status === "approved") {
    lifecycle = "approved";
    explanation = "The invoice passed policy checks. Payment has not yet been confirmed.";
  } else if (record.invoice_status === "received") {
    lifecycle = "unknown";
    explanation = "Invoice processing did not finish. Check again later.";
  } else if (record.invoice_status === "verified") {
    lifecycle = "processing";
    explanation = "Invoice verification is complete; payment decision is still being recorded.";
  }

  return {
    invoiceNumber: record.invoice_number,
    supplier: record.supplier,
    amount: record.amount,
    currency: record.currency,
    submittedAt: record.created_at,
    policyDecision,
    lifecycle,
    explanation,
    transactionHash,
    explorer: transactionHash ? options.explorer ?? null : null,
  };
}

async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function issueSupplierTrackingToken(invoiceId: number, database: Database = db): Promise<string> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const tokenHash = await hashToken(token);
  database.query(`INSERT OR REPLACE INTO supplier_tracking_tokens (invoice_id, token_hash) VALUES (?, ?)`)
    .run(invoiceId, tokenHash);
  return token;
}

export async function getSupplierInvoiceByToken(token: string, database: Database = db) {
  const tokenHash = await hashToken(token.toLowerCase());
  return database.query(`
    SELECT i.id, i.supplier, i.invoice_number, i.amount, i.currency, i.created_at,
      i.status AS invoice_status, i.policy_decision, i.execution_status, i.execution_reason,
      p.status AS payment_status, p.tx_hash AS payment_tx_hash, a.status AS approval_status
    FROM supplier_tracking_tokens t
    JOIN invoices i ON i.id=t.invoice_id
    LEFT JOIN payment_attempts p ON p.invoice_id=i.id
    LEFT JOIN approval_requests a ON a.invoice_id=i.id
    WHERE t.token_hash=?
  `).get(tokenHash) as SupplierTrackingRecord | null;
}
