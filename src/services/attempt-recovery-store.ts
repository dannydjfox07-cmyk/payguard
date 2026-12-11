import type { Database } from "bun:sqlite";
import { db } from "../database/db";
import { keccak256, stringToHex } from "viem";
import { isKnownPreBroadcastExecutorRejection } from "./attempt-recovery-state";

export interface PersistAttemptRecoveryInput {
  invoiceId: number;
  paymentAttemptId: number;
  attemptUpdatedAt: string;
  errorHash: string;
  recoveryCode: string;
  authorizedBy: string;
  authorizationSignatureHash: string;
  nonce: string;
  chainId: number;
  contractAddress: string;
  onchainInvoiceId: string;
  recipient: string;
  amountRaw: string;
  executorNonce: number;
  headBlock: string;
  eventFromBlock: string;
  eventToBlock: string;
  evidenceSummary: string;
}

export function persistPreBroadcastRecovery(input: PersistAttemptRecoveryInput, database: Database = db) {
  return database.transaction(() => {
    const current = database.query(`SELECT i.status AS invoice_status,i.policy_decision,i.execution_status,
      p.id AS attempt_id,p.status AS attempt_status,p.tx_hash,p.error_message,p.updated_at
      FROM invoices i JOIN payment_attempts p ON p.invoice_id=i.id WHERE i.id=?`).get(input.invoiceId) as {
        invoice_status: string; policy_decision: string | null; execution_status: string;
        attempt_id: number; attempt_status: string; tx_hash: string | null; error_message: string | null; updated_at: string;
      } | null;
    if (!current || current.invoice_status !== "approved" || current.policy_decision !== "AUTO_APPROVED"
      || current.execution_status !== "unknown" || current.attempt_id !== input.paymentAttemptId
      || current.attempt_status !== "unknown" || current.tx_hash !== null
      || current.updated_at !== input.attemptUpdatedAt || !current.error_message
      || !isKnownPreBroadcastExecutorRejection(current.error_message)
      || keccak256(stringToHex(current.error_message)).toLowerCase() !== input.errorHash.toLowerCase()) {
      throw new Error("Attempt state changed or no longer qualifies for proven pre-broadcast recovery.");
    }
    if (database.query("SELECT 1 FROM payment_attempt_recovery_audit WHERE invoice_id=? AND recovery_status='authorized'").get(input.invoiceId)) {
      throw new Error("A recovery authorization is already waiting for a separate retry.");
    }
    database.query(`INSERT INTO payment_attempt_recovery_audit (
      invoice_id,payment_attempt_id,original_status,original_tx_hash,original_error_message,
      recovery_code,recovery_status,authorized_by,authorization_signature_hash,nonce,
      chain_id,contract_address,onchain_invoice_id,recipient,amount_raw,
      contract_paid_before,executor_nonce,evidence_head_block,evidence_event_from_block,
      evidence_event_to_block,evidence_summary
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?)`).run(
      input.invoiceId,input.paymentAttemptId,current.attempt_status,current.tx_hash,current.error_message,
      input.recoveryCode,"authorized",input.authorizedBy,input.authorizationSignatureHash,input.nonce.toLowerCase(),
      input.chainId,input.contractAddress,input.onchainInvoiceId,input.recipient,input.amountRaw,
      input.executorNonce,input.headBlock,input.eventFromBlock,input.eventToBlock,input.evidenceSummary,
    );
    const changed = database.query(`UPDATE invoices SET execution_status='awaiting_funds',
      execution_reason='Owner-authorized recovery recorded for a proven pre-broadcast RPC rejection. A separate fresh retry authorization is required.',
      updated_at=CURRENT_TIMESTAMP WHERE id=? AND execution_status='unknown' AND status='approved' AND policy_decision='AUTO_APPROVED'`).run(input.invoiceId);
    if (changed.changes !== 1) throw new Error("Invoice changed before recovery could be committed.");
    return database.query("SELECT * FROM payment_attempt_recovery_audit WHERE id=last_insert_rowid()").get();
  })();
}
