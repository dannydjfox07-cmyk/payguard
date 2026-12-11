import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { keccak256, stringToHex } from "viem";
import { claimInvoicePaymentRetry } from "../invoice/invoice-records";
import { createPaymentAttempt } from "./payment-attempts";
import { canRecoverPreBroadcastAttempt, isKnownPreBroadcastExecutorRejection } from "./attempt-recovery-state";
import { persistPreBroadcastRecovery } from "./attempt-recovery-store";
import { attemptRecoveryAuthorizationMessage, verifyAttemptRecoveryAuthorization, type AttemptRecoveryAuthorizationFields } from "./attempt-recovery-authorization";

const databases: Database[] = [];
const provenError = "RPC error. Details: the method is currently not implemented: eth_sendTransaction";
const invoiceId = `0x${"a".repeat(64)}` as const;

function makeDatabase(input: { attemptStatus?: string; txHash?: string | null; error?: string; executionStatus?: string } = {}) {
  const database = new Database(":memory:");
  databases.push(database);
  database.run(`CREATE TABLE invoices (id INTEGER PRIMARY KEY,status TEXT,policy_decision TEXT,execution_status TEXT,execution_reason TEXT,updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
  database.run(`CREATE TABLE payment_attempts (id INTEGER PRIMARY KEY AUTOINCREMENT,invoice_id INTEGER UNIQUE,onchain_invoice_id TEXT UNIQUE,tx_hash TEXT UNIQUE,status TEXT,error_message TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT '2026-12-10 17:28:54')`);
  database.run(`CREATE TABLE payment_attempt_recovery_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,invoice_id INTEGER,payment_attempt_id INTEGER,original_status TEXT,original_tx_hash TEXT,original_error_message TEXT,
    recovery_code TEXT,recovery_status TEXT,authorized_by TEXT,authorization_signature_hash TEXT UNIQUE,nonce TEXT UNIQUE,
    chain_id INTEGER,contract_address TEXT,onchain_invoice_id TEXT,recipient TEXT,amount_raw TEXT,contract_paid_before INTEGER,
    executor_nonce INTEGER,evidence_head_block TEXT,evidence_event_from_block TEXT,evidence_event_to_block TEXT,evidence_summary TEXT,consumed_at TEXT
  )`);
  database.query("INSERT INTO invoices(id,status,policy_decision,execution_status) VALUES(1,'approved','AUTO_APPROVED',?)").run(input.executionStatus ?? "unknown");
  database.query("INSERT INTO payment_attempts(invoice_id,onchain_invoice_id,tx_hash,status,error_message) VALUES(1,?,?,?,?)").run(invoiceId,input.txHash ?? null,input.attemptStatus ?? "unknown",input.error ?? provenError);
  return database;
}

function recoveryRecord(database: Database) {
  const attempt = database.query("SELECT id,updated_at,error_message FROM payment_attempts WHERE invoice_id=1").get() as { id: number; updated_at: string; error_message: string };
  return {
    invoiceId: 1,
    paymentAttemptId: attempt.id,
    attemptUpdatedAt: attempt.updated_at,
    errorHash: keccak256(stringToHex(attempt.error_message)),
    recoveryCode: "RPC_METHOD_NOT_IMPLEMENTED_BEFORE_BROADCAST",
    authorizedBy: "0x3333333333333333333333333333333333333333",
    authorizationSignatureHash: "f".repeat(64),
    nonce: `0x${"b".repeat(64)}`,
    chainId: 44005,
    contractAddress: "0x1111111111111111111111111111111111111111",
    onchainInvoiceId: invoiceId,
    recipient: "0x2222222222222222222222222222222222222222",
    amountRaw: "250000",
    executorNonce: 3,
    headBlock: "5358423",
    eventFromBlock: "5357907",
    eventToBlock: "5358423",
    evidenceSummary: "paid=false; no matching event; pending nonce equals latest nonce",
  };
}

afterEach(() => { while (databases.length) databases.pop()?.close(); });

describe("proven pre-broadcast recovery", () => {
  test("only the exact unsupported eth_sendTransaction error is treated as pre-broadcast proof", () => {
    expect(isKnownPreBroadcastExecutorRejection(provenError)).toBe(true);
    expect(isKnownPreBroadcastExecutorRejection("Transaction submission outcome is uncertain." )).toBe(false);
    const eligible = { invoiceStatus: "approved", policyDecision: "AUTO_APPROVED", executionStatus: "unknown", attemptStatus: "unknown", transactionHash: null, errorMessage: provenError, paidOnChain: false, matchingPaymentEvent: false, executorPendingNonce: 3, executorLatestNonce: 3 };
    expect(canRecoverPreBroadcastAttempt(eligible)).toBe(true);
    expect(canRecoverPreBroadcastAttempt({ ...eligible, transactionHash: `0x${"c".repeat(64)}` })).toBe(false);
    expect(canRecoverPreBroadcastAttempt({ ...eligible, errorMessage: "RPC timeout" })).toBe(false);
    expect(canRecoverPreBroadcastAttempt({ ...eligible, paidOnChain: true })).toBe(false);
    expect(canRecoverPreBroadcastAttempt({ ...eligible, matchingPaymentEvent: true })).toBe(false);
    expect(canRecoverPreBroadcastAttempt({ ...eligible, executorPendingNonce: 4 })).toBe(false);
    expect(canRecoverPreBroadcastAttempt({ ...eligible, attemptStatus: "submitted" })).toBe(false);
  });

  test("owner recovery is bound to the attempt and refuses an owner change or mutated fields", async () => {
    const expected = { chainId: 44005, contractAddress: "0x1111111111111111111111111111111111111111", invoiceId: 1, attemptId: 7, onchainInvoiceId: invoiceId, recipient: "0x2222222222222222222222222222222222222222", amountRaw: "250000", attemptUpdatedAt: "2026-12-10 17:28:54", errorHash: `0x${"c".repeat(64)}` };
    const fields: AttemptRecoveryAuthorizationFields = { ...expected, expiresAt: 10_000, nonce: `0x${"b".repeat(64)}` };
    const owner = "0x3333333333333333333333333333333333333333";
    const input = { fields, expected, address: owner, owner, signature: `0x${"d".repeat(130)}`, now: 9_000, verify: async (_address: `0x${string}`, message: string) => message === attemptRecoveryAuthorizationMessage(fields) };
    expect(await verifyAttemptRecoveryAuthorization(input)).toBe(true);
    expect(await verifyAttemptRecoveryAuthorization({ ...input, owner: "0x4444444444444444444444444444444444444444" })).toBe(false);
    expect(await verifyAttemptRecoveryAuthorization({ ...input, fields: { ...fields, amountRaw: "250001" } })).toBe(false);
    expect(await verifyAttemptRecoveryAuthorization({ ...input, fields: { ...fields, expiresAt: 8_999 } })).toBe(false);
  });

  test("audited recovery keeps the original attempt and requires a separate atomic retry claim", () => {
    const database = makeDatabase();
    const input = recoveryRecord(database);
    const audit = persistPreBroadcastRecovery(input, database) as { id: number; recovery_status: string; original_error_message: string };
    expect(audit.recovery_status).toBe("authorized");
    expect(audit.original_error_message).toBe(provenError);
    expect(database.query("SELECT execution_status FROM invoices WHERE id=1").get()).toEqual({ execution_status: "awaiting_funds" });
    expect(database.query("SELECT status,tx_hash,error_message FROM payment_attempts WHERE invoice_id=1").get()).toEqual({ status: "unknown", tx_hash: null, error_message: provenError });
    expect(claimInvoicePaymentRetry(1, database)).toBe(true);
    expect(claimInvoicePaymentRetry(1, database)).toBe(false);
    const rearmed = createPaymentAttempt(1, invoiceId, database);
    expect(rearmed?.status).toBe("prepared");
    expect(database.query("SELECT COUNT(*) AS count FROM payment_attempts WHERE invoice_id=1").get()).toEqual({ count: 1 });
    expect(database.query("SELECT recovery_status FROM payment_attempt_recovery_audit WHERE id=?").get(audit.id)).toEqual({ recovery_status: "consumed" });
    expect(claimInvoicePaymentRetry(1, database)).toBe(false);
  });

  test("recovery cannot clear a hash-bearing or otherwise uncertain attempt", () => {
    const withHash = makeDatabase({ txHash: `0x${"e".repeat(64)}` });
    expect(() => persistPreBroadcastRecovery(recoveryRecord(withHash), withHash)).toThrow("no longer qualifies");
    const uncertain = makeDatabase({ error: "RPC timeout; transaction may have been submitted." });
    expect(() => persistPreBroadcastRecovery(recoveryRecord(uncertain), uncertain)).toThrow("no longer qualifies");
    expect(withHash.query("SELECT COUNT(*) AS count FROM payment_attempt_recovery_audit").get()).toEqual({ count: 0 });
    expect(uncertain.query("SELECT COUNT(*) AS count FROM payment_attempt_recovery_audit").get()).toEqual({ count: 0 });
  });
});
