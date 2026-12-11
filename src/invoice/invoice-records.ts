import { db } from "../database/db";
import type { Database } from "bun:sqlite";
import type { Invoice } from "./invoice-types";

export function registerInvoice(invoice: Invoice) {
  const result = db.query(`
    INSERT OR IGNORE INTO invoices (
      supplier,
      invoice_number,
      po_number,
      amount,
      currency,
      recipient,
      description,
      due_date
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    invoice.supplier.trim(),
    invoice.invoiceNumber.trim(),
    invoice.poNumber.trim(),
    invoice.amount,
    invoice.currency,
    invoice.recipient,
    invoice.description,
    invoice.dueDate,
  );

  if (result.changes === 0) {
    return {
      success: false,
      duplicate: true,
      message: "This invoice has already been registered.",
    };
  }

  return {
    success: true,
    duplicate: false,
    invoiceId: Number(result.lastInsertRowid),
    message: "Invoice successfully registered.",
  };
}

export type InvoiceStatus =
  | "received"
  | "needs_review"
  | "verified"
  | "pending_approval"
  | "approved"
  | "paid"
  | "rejected";

export type PolicyDecision = "AUTO_APPROVED" | "HUMAN_REVIEW" | "BLOCKED";
export type InvoiceExecutionStatus =
  | "not_started"
  | "awaiting_funds"
  | "awaiting_buyer_approval"
  | "processing"
  | "submitted"
  | "unknown"
  | "failed"
  | "confirmed";

export interface InvoiceRecord {
  id: number;
  supplier: string;
  invoice_number: string;
  po_number: string;
  amount: string;
  currency: string;
  recipient: string;
  description: string | null;
  due_date: string | null;
  status: InvoiceStatus;
  policy_decision: PolicyDecision | null;
  execution_status: InvoiceExecutionStatus;
  execution_reason: string | null;
  tx_hash: string | null;
  created_at: string;
  updated_at: string;
}

export function updateInvoicePolicyDecision(id: number, decision: PolicyDecision) {
  db.query(`UPDATE invoices SET policy_decision = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(decision, id);
}

export function updateInvoiceExecution(
  id: number,
  status: InvoiceExecutionStatus,
  reason: string | null = null,
  database: Database = db,
) {
  database.query(`UPDATE invoices SET execution_status = ?, execution_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(status, reason, id);
  return database.query("SELECT * FROM invoices WHERE id = ?").get(id) as InvoiceRecord | null;
}

// Atomic claim prevents simultaneous retry requests from submitting duplicates.
export function claimInvoicePaymentRetry(id: number, database: Database = db) {
  return database.transaction(() => {
    const result = database.query(`UPDATE invoices
      SET execution_status = 'processing', execution_reason = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'approved' AND policy_decision = 'AUTO_APPROVED'
        AND execution_status = 'awaiting_funds'
        AND (NOT EXISTS (SELECT 1 FROM payment_attempts p WHERE p.invoice_id = invoices.id)
          OR EXISTS (SELECT 1 FROM payment_attempts p
            JOIN payment_attempt_recovery_audit r ON r.payment_attempt_id = p.id AND r.invoice_id = p.invoice_id
            WHERE p.invoice_id = invoices.id AND p.status = 'unknown' AND p.tx_hash IS NULL AND r.recovery_status = 'authorized'))`)
      .run(id);
    return result.changes === 1;
  })();
}

// Retrieve invoice by database ID
export function getInvoiceById(id: number) {
  return db.query(`
    SELECT * FROM invoices
    WHERE id = ?
  `).get(id) as InvoiceRecord | null;
}

// Retrieve invoices by status
export function getInvoicesByStatus(status: InvoiceStatus) {
  return db.query(`
    SELECT * FROM invoices
    WHERE status = ?
    ORDER BY created_at DESC
  `).all(status) as InvoiceRecord[];
}

// Update invoice status with transition rules
export function updateInvoiceStatus(
  id: number,
  newStatus: InvoiceStatus
) {
  const invoice = getInvoiceById(id);

  if (!invoice) {
    throw new Error("Invoice not found.");
  }

  const allowedTransitions: Record<
    InvoiceStatus,
    InvoiceStatus[]
  > = {
    received: ["needs_review", "verified", "rejected"],

    needs_review: ["verified", "rejected"],

    verified: ["approved", "pending_approval", "rejected"],

    pending_approval: ["approved", "rejected"],

    approved: ["paid"],

    paid: [],

    rejected: [],
  };

  const allowed = allowedTransitions[invoice.status];
  console.log("=== STATUS DEBUG ===");
  console.log("Current status:", JSON.stringify(invoice.status));
  console.log("New status:", JSON.stringify(newStatus));
  console.log("Allowed transitions:", allowed);
  console.log("Is transition allowed:", allowed.includes(newStatus));
  console.log("====================");

  if (!allowed.includes(newStatus)) {
    throw new Error(
      `Cannot change invoice status from ${invoice.status} to ${newStatus}`
    );
  }

  db.query(`
    UPDATE invoices
    SET status = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(newStatus, id);

  return getInvoiceById(id);
}

// Mark invoice as paid after successful blockchain transaction
export function markInvoicePaid(
  id: number,
  transactionHash: string
) {
  const invoice = getInvoiceById(id);

  if (!invoice) {
    throw new Error("Invoice not found.");
  }

  if (invoice.status !== "approved") {
    throw new Error(
      "Only approved invoices can be marked as paid."
    );
  }

  const update = db.query(`
    UPDATE invoices
    SET status = 'paid',
        execution_status = 'confirmed',
        execution_reason = NULL,
        tx_hash = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND status = 'approved'
  `).run(transactionHash, id);

  if (update.changes !== 1) {
    throw new Error("Invoice payment status update failed.");
  }

  return getInvoiceById(id);
}
