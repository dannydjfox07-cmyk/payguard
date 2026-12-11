import { db } from "../database/db";
import type { Database } from "bun:sqlite";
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
  database: Database = db,
) {
  return database.transaction(() => {
    const existing = getPaymentAttemptByInvoiceId(invoiceId, database);
    if (existing) {
      const rearmed = database.query(`UPDATE payment_attempts
        SET status = 'prepared', error_message = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'unknown' AND tx_hash IS NULL
          AND EXISTS (SELECT 1 FROM invoices i WHERE i.id = payment_attempts.invoice_id AND i.execution_status = 'processing')
          AND EXISTS (SELECT 1 FROM payment_attempt_recovery_audit r WHERE r.invoice_id = payment_attempts.invoice_id AND r.payment_attempt_id = payment_attempts.id AND r.recovery_status = 'authorized')`)
        .run(existing.id);
      if (rearmed.changes !== 1) throw new Error("Existing payment attempt is not eligible for audited recovery.");
      const consumed = database.query(`UPDATE payment_attempt_recovery_audit
        SET recovery_status = 'consumed', consumed_at = CURRENT_TIMESTAMP
        WHERE id = (SELECT id FROM payment_attempt_recovery_audit WHERE invoice_id = ? AND recovery_status = 'authorized' ORDER BY id DESC LIMIT 1)`)
        .run(invoiceId);
      if (consumed.changes !== 1) throw new Error("Could not consume the audited recovery decision.");
    } else {
      database.query(`
        INSERT INTO payment_attempts (invoice_id, onchain_invoice_id, status)
        VALUES (?, ?, 'prepared')
      `).run(invoiceId, onchainInvoiceId);
    }
    return getPaymentAttemptByInvoiceId(invoiceId, database);
  })();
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
    prepared: ["submitted", "confirmed", "failed", "unknown"],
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
  database: Database = db,
) {
  return database.query(`
    SELECT *
    FROM payment_attempts
    WHERE invoice_id = ?
  `).get(invoiceId) as PaymentAttempt | null;
}

// Only an owner-authorized recovery that is actively claimed for a fresh retry
// may pass the existing-attempt guard. It does not submit or rearm anything.
export function isRecoveredAttemptClaimed(invoiceId: number, database: Database = db): boolean {
  return database.query(`SELECT 1 FROM invoices i
    JOIN payment_attempts p ON p.invoice_id = i.id
    JOIN payment_attempt_recovery_audit r ON r.invoice_id = i.id AND r.payment_attempt_id = p.id
    WHERE i.id = ? AND i.execution_status = 'processing'
      AND p.status = 'unknown' AND p.tx_hash IS NULL AND r.recovery_status = 'authorized'
    LIMIT 1`).get(invoiceId) !== null;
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

export async function retryAuthorizationDigest(signature: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signature));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function consumeRetryAuthorization(signature: string, nonce: string, database: Database = db): Promise<boolean> {
  const hash = await retryAuthorizationDigest(signature);
  try {
    database.query("INSERT INTO used_retry_authorizations (signature_hash, nonce) VALUES (?, ?)").run(hash, nonce.toLowerCase());
    return true;
  } catch {
    return false;
  }
}
