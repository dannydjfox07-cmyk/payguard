import { db } from "../database/db";
import type { Hex } from "viem";

export type ApprovalRequestStatus =
  | "prepared"
  | "submitted"
  | "pending"
  | "approved"
  | "rejected"
  | "failed"
  | "unknown";

export interface ApprovalRequest {
  id: number;
  invoice_id: number;
  onchain_invoice_id: string;
  tx_hash: string | null;
  status: ApprovalRequestStatus;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

// 1. Create a new approval request.
export function createApprovalRequest(
  invoiceId: number,
  onchainInvoiceId: Hex,
): ApprovalRequest {
  db.query(`
    INSERT INTO approval_requests (
      invoice_id,
      onchain_invoice_id
    )
    VALUES (?, ?)
  `).run(invoiceId, onchainInvoiceId);

  const request = getApprovalRequestByInvoiceId(invoiceId);

  if (!request) {
    throw new Error("Failed to create approval request.");
  }

  return request;
}

// 2. Retrieve an approval request by database invoice ID.
export function getApprovalRequestByInvoiceId(
  invoiceId: number,
): ApprovalRequest | null {
  return db.query(`
    SELECT *
    FROM approval_requests
    WHERE invoice_id = ?
  `).get(invoiceId) as ApprovalRequest | null;
}

// 3. Retrieve an approval request by on-chain invoice ID.
export function getApprovalRequestByOnchainId(
  onchainInvoiceId: Hex,
): ApprovalRequest | null {
  return db.query(`
    SELECT *
    FROM approval_requests
    WHERE onchain_invoice_id = ?
  `).get(onchainInvoiceId) as ApprovalRequest | null;
}

// 4. Record the blockchain transaction hash.
export function recordApprovalTransactionHash(
  invoiceId: number,
  transactionHash: Hex,
): void {
  const current = getApprovalRequestByInvoiceId(invoiceId);

  if (!current) {
    throw new Error("Approval request not found.");
  }

  // The same hash has already been recorded.
  // Treat this as a successful, idempotent operation.
  if (current.tx_hash?.toLowerCase() === transactionHash.toLowerCase()) {
    return;
  }

  // Never overwrite an existing, different transaction hash.
  if (current.tx_hash) {
    throw new Error(
      "A different transaction hash is already recorded. Reconciliation required.",
    );
  }

  if (current.status !== "prepared" && current.status !== "unknown") {
    throw new Error(
      `Cannot record transaction hash while request is ${current.status}.`,
    );
  }

  const result = db.query(`
    UPDATE approval_requests
    SET
      tx_hash = ?,
      status = 'submitted',
      error_message = NULL,
      updated_at = CURRENT_TIMESTAMP
    WHERE invoice_id = ?
      AND tx_hash IS NULL
      AND status IN ('prepared', 'unknown')
  `).run(transactionHash, invoiceId);

  if (result.changes !== 1) {
    throw new Error(
      "Could not record approval transaction hash. Reconciliation required.",
    );
  }
}

// 5. Update approval request status.
export function updateApprovalRequestStatus(
  invoiceId: number,
  status: ApprovalRequestStatus,
  errorMessage?: string,
): void {
  const transitions: Record<
    ApprovalRequestStatus,
    ApprovalRequestStatus[]
  > = {
    prepared: ["submitted", "failed", "unknown"],
    submitted: ["pending", "failed", "unknown"],
    pending: ["approved", "rejected"],
    approved: [],
    rejected: [],
    failed: [],
    unknown: [
      "submitted",
      "pending",
      "approved",
      "rejected",
      "failed",
    ],
  };

  const current = getApprovalRequestByInvoiceId(invoiceId);

  if (!current) {
    throw new Error("Approval request not found.");
  }

  if (!transitions[current.status].includes(status)) {
    throw new Error(
      `Invalid approval status transition: ${current.status} -> ${status}`,
    );
  }

  db.query(`
    UPDATE approval_requests
    SET
      status = ?,
      error_message = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE invoice_id = ?
  `).run(status, errorMessage ?? null, invoiceId);
}

// 6. Retrieve all pending approval requests.
export function getPendingApprovalRequests() {
  return db.query(`
    SELECT
      ar.*,
      i.supplier,
      i.invoice_number,
      i.amount,
      i.currency,
      i.recipient,
      i.description,
      i.po_number
    FROM approval_requests ar
    JOIN invoices i ON i.id = ar.invoice_id
    WHERE ar.status = 'pending'
    ORDER BY ar.created_at ASC
  `).all();
}

// 7. Retrieve approval requests that need reconciliation.
export function getApprovalRequestsForReconciliation():
  ApprovalRequestForReconciliation[] {
  return db.query(`
    SELECT
      ar.*,
      i.supplier,
      i.invoice_number,
      i.amount,
      i.currency,
      i.recipient,
      i.description,
      i.po_number,
      i.status AS invoice_status
    FROM approval_requests ar
    JOIN invoices i ON i.id = ar.invoice_id
    WHERE ar.status IN (
      'prepared',
      'submitted',
      'pending',
      'unknown'
    )
    ORDER BY ar.created_at ASC
  `).all() as ApprovalRequestForReconciliation[];
}

export interface ApprovalRequestForReconciliation
  extends ApprovalRequest {
  supplier: string;
  invoice_number: string;
  amount: string;
  currency: string;
  recipient: string;
  description: string | null;
  po_number: string;
  invoice_status: string;
}