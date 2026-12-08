import { db } from "../database/db";
import type { Hex } from "viem";

export type PaymentAttemptStatus =
  | "prepared"
  | "submitted"
  | "confirmed"
  | "failed"
  | "unknown";

export interface PaymentAttempt {
  id: number;
  invoice_id: number;
  onchain_invoice_id: string;
  tx_hash: string | null;
  status: PaymentAttemptStatus;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

// Create an attempt before broadcasting a transaction.
export function createPaymentAttempt(
  invoiceId: number,
  onchainInvoiceId: Hex,
) {
  db.query(`
    INSERT INTO payment_attempts (
      invoice_id,
      onchain_invoice_id,
      status
    )
    VALUES (?, ?, 'prepared')
  `).run(invoiceId, onchainInvoiceId);

  return getPaymentAttemptByInvoiceId(invoiceId);
}

// Record the transaction hash immediately after submission.
export function recordTransactionHash(
  invoiceId: number,
  transactionHash: Hex,
) {
  const result = db.query(`
    UPDATE payment_attempts
    SET
      tx_hash = ?,
      status = 'submitted',
      error_message = NULL,
      updated_at = CURRENT_TIMESTAMP
    WHERE invoice_id = ?
      AND status IN ('prepared', 'unknown')
      AND tx_hash IS NULL
  `).run(transactionHash, invoiceId);

  if (result.changes !== 1) {
    throw new Error(
      "Could not record transaction hash. Payment attempt may already have progressed.",
    );
  }

  return getPaymentAttemptByInvoiceId(invoiceId);
}

// Update the payment attempt status.
export function updatePaymentAttemptStatus(
  invoiceId: number,
  newStatus: PaymentAttemptStatus,
  errorMessage?: string,
) {
  const allowedTransitions: Record<
    PaymentAttemptStatus,
    PaymentAttemptStatus[]
  > = {
    prepared: ["submitted", "failed", "unknown"],
    submitted: ["confirmed", "failed", "unknown"],
    confirmed: [],
    failed: [],
    unknown: ["submitted", "confirmed", "failed"],
  };

  const attempt = getPaymentAttemptByInvoiceId(invoiceId);

  if (!attempt) {
    throw new Error("Payment attempt not found.");
  }

  if (!allowedTransitions[attempt.status].includes(newStatus)) {
    throw new Error(
      `Cannot change payment attempt from ${attempt.status} to ${newStatus}.`,
    );
  }

  const result = db.query(`
    UPDATE payment_attempts
    SET
      status = ?,
      error_message = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE invoice_id = ?
      AND status = ?
  `).run(
    newStatus,
    errorMessage ?? null,
    invoiceId,
    attempt.status,
  );

  if (result.changes !== 1) {
    throw new Error("Payment attempt update failed.");
  }

  return getPaymentAttemptByInvoiceId(invoiceId);
}

// Retrieve an attempt by its invoice database ID.
export function getPaymentAttemptByInvoiceId(
  invoiceId: number,
) {
  return db.query(`
    SELECT *
    FROM payment_attempts
    WHERE invoice_id = ?
  `).get(invoiceId) as PaymentAttempt | null;
}

// Retrieve attempts that may need recovery.
export function getUnfinishedPaymentAttempts() {
  return db.query(`
    SELECT *
    FROM payment_attempts
    WHERE status IN ('prepared', 'submitted', 'unknown')
    ORDER BY created_at ASC
  `).all() as PaymentAttempt[];
}