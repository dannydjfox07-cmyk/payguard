import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { updateInvoiceExecution, claimInvoicePaymentRetry } from "../invoice/invoice-records";
import { classifyExecutionFailure, canRetryAutonomousPayment, hasConfirmedPayment, preparePaymentIfAvailable } from "./execution-state";
import { getSupplierInvoiceByToken, issueSupplierTrackingToken, toSupplierTrackingDto } from "./supplier-tracking";
import { verifyRetryAuthorization } from "./retry-authorization";
import { consumeRetryAuthorization } from "./payment-attempts";

const databases: Database[] = [];
function makeDatabase() {
  const database = new Database(":memory:");
  databases.push(database);
  database.run(`CREATE TABLE invoices (
    id INTEGER PRIMARY KEY, supplier TEXT, invoice_number TEXT, amount TEXT, currency TEXT,
    created_at TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, status TEXT, policy_decision TEXT, execution_status TEXT, execution_reason TEXT
  )`);
  database.run("CREATE TABLE payment_attempts (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER UNIQUE, status TEXT, tx_hash TEXT)");
  database.run("CREATE TABLE approval_requests (invoice_id INTEGER PRIMARY KEY, status TEXT)");
  database.run("CREATE TABLE supplier_tracking_tokens (invoice_id INTEGER PRIMARY KEY, token_hash TEXT UNIQUE)");
  database.run("CREATE TABLE used_retry_authorizations (signature_hash TEXT PRIMARY KEY, nonce TEXT UNIQUE, created_at TEXT DEFAULT CURRENT_TIMESTAMP)");
  database.run("CREATE TABLE payment_attempt_recovery_audit (invoice_id INTEGER, payment_attempt_id INTEGER, recovery_status TEXT)");
  return database;
}

afterEach(() => { while (databases.length) databases.pop()?.close(); });

describe("invoice execution status", () => {
  test("persists a sanitized insufficient-funds outcome without an attempt", () => {
    const database = makeDatabase();
    database.query("INSERT INTO invoices(id,supplier,invoice_number,amount,currency,created_at,status,policy_decision,execution_status,execution_reason) VALUES (1,'Northwind','INV-1','5.00','tUSD8','2026-12-10','approved','AUTO_APPROVED','processing',NULL)").run();
    const result = classifyExecutionFailure("Insufficient available vault balance.", null);
    const invoice = updateInvoiceExecution(1, result.status, result.reason, database);
    expect(invoice?.status).toBe("approved");
    expect(invoice?.policy_decision).toBe("AUTO_APPROVED");
    expect(invoice?.execution_status).toBe("awaiting_funds");
    expect(invoice?.execution_reason).toContain("waiting for sufficient available funds");
    expect(database.query("SELECT COUNT(*) AS count FROM payment_attempts").get()).toEqual({ count: 0 });
    expect(result.reason).not.toContain("0x");
  });

  test("allows only a policy-approved funds-waiting invoice without an attempt to be retried", () => {
    const retryable = { invoiceStatus: "approved", policyDecision: "AUTO_APPROVED", executionStatus: "awaiting_funds", paymentAttemptExists: false };
    expect(canRetryAutonomousPayment(retryable)).toBe(true);
    expect(canRetryAutonomousPayment({ ...retryable, paymentAttemptExists: true })).toBe(false);
    expect(canRetryAutonomousPayment({ ...retryable, executionStatus: "unknown" })).toBe(false);
  });

  test("does not prepare, create an attempt, or submit when available funds are insufficient", async () => {
    let prepared = 0;
    let attempts = 0;
    let submissions = 0;
    await expect(preparePaymentIfAvailable(11n, 10n, 2n, async () => {
      prepared++;
      attempts++;
      submissions++;
    })).rejects.toThrow("Insufficient available vault balance.");
    expect(prepared).toBe(0);
    expect(attempts).toBe(0);
    expect(submissions).toBe(0);
  });

  test("concurrent retry claims have one winner and an existing attempt blocks a new claim", async () => {
    const database = makeDatabase();
    database.query("INSERT INTO invoices(id,supplier,invoice_number,amount,currency,created_at,status,policy_decision,execution_status,execution_reason) VALUES (1,'Northwind','INV-1','5.00','tUSD8','2026-12-10','approved','AUTO_APPROVED','awaiting_funds',NULL)").run();
    const claims = await Promise.all([Promise.resolve().then(() => claimInvoicePaymentRetry(1, database)), Promise.resolve().then(() => claimInvoicePaymentRetry(1, database))]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    database.query("INSERT INTO payment_attempts(invoice_id) VALUES (1)").run();
    expect(claimInvoicePaymentRetry(1, database)).toBe(false);
  });

  test("retry authorization binds all exact payment fields and rejects each mutation before verification", async () => {
    const expected = { chainId: 44005, contractAddress: "0x1111111111111111111111111111111111111111", invoiceId: 10, onchainInvoiceId: `0x${"a".repeat(64)}`, recipient: "0x2222222222222222222222222222222222222222", amountRaw: "250000" };
    const fields = { ...expected, expiresAt: 10_000, nonce: `0x${"b".repeat(64)}` };
    let verifyCalls = 0;
    const base = { fields, expected, address: "0x3333333333333333333333333333333333333333", owner: "0x3333333333333333333333333333333333333333", signature: `0x${"c".repeat(130)}`, now: 8_000, verify: async () => { verifyCalls++; return true; } };
    expect(await verifyRetryAuthorization(base)).toBe(true);
    expect(verifyCalls).toBe(1);
    const variants = [
      { recipient: "0x4444444444444444444444444444444444444444" },
      { amountRaw: "250001" },
      { contractAddress: "0x5555555555555555555555555555555555555555" },
      { chainId: 1 },
      { invoiceId: 11 },
      { onchainInvoiceId: `0x${"d".repeat(64)}` },
    ];
    for (const change of variants) {
      expect(await verifyRetryAuthorization({ ...base, fields: { ...fields, ...change } })).toBe(false);
    }
    expect(verifyCalls).toBe(1);
    expect(await verifyRetryAuthorization({ ...base, fields: { ...fields, expiresAt: 7_999 } })).toBe(false);
    expect(await verifyRetryAuthorization({ ...base, fields: { ...fields, expiresAt: 400_000 } })).toBe(false);
    expect(await verifyRetryAuthorization({ ...base, owner: "0x6666666666666666666666666666666666666666" })).toBe(false);
  });

  test("retry nonce and signature are consumed once, including concurrent requests", async () => {
    const database = makeDatabase();
    const signature = `0x${"a".repeat(130)}`;
    const nonce = `0x${"b".repeat(64)}`;
    const outcomes = await Promise.all([consumeRetryAuthorization(signature, nonce, database), consumeRetryAuthorization(signature, nonce, database)]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(await consumeRetryAuthorization(`0x${"c".repeat(130)}`, nonce, database)).toBe(false);
  });

  test("keeps uncertain and failed outcomes distinct from low funds", () => {
    expect(classifyExecutionFailure("RPC unavailable", "submitted").status).toBe("unknown");
    expect(classifyExecutionFailure("Transaction reverted", "failed").status).toBe("failed");
    expect(classifyExecutionFailure("Insufficient available vault balance.", null).status).toBe("awaiting_funds");
  });
});

describe("supplier tracking DTO", () => {
  test("returns only supplier-facing fields and scopes a bearer token to one invoice", async () => {
    const database = makeDatabase();
    database.run("INSERT INTO invoices(id,supplier,invoice_number,amount,currency,created_at,status,policy_decision,execution_status,execution_reason) VALUES (7,'Northwind','INV-7','5.00','tUSD8','2026-12-10','approved','AUTO_APPROVED','awaiting_funds','private internal message')");
    const token = await issueSupplierTrackingToken(7, database);
    const record = await getSupplierInvoiceByToken(token, database);
    expect(record?.id).toBe(7);
    expect(await getSupplierInvoiceByToken("0".repeat(64), database)).toBeNull();
    if (!record) throw new Error("Expected the matching invoice record");
    const dto = toSupplierTrackingDto(record, { explorer: "https://explorer.example" });
    expect(dto.lifecycle).toBe("awaiting_funds");
    expect(dto.explanation).toContain("not been initiated");
    expect(dto.transactionHash).toBeNull();
    expect(dto.explorer).toBeNull();
    expect(Object.keys(dto).sort()).toEqual(["amount","currency","explorer","explanation","invoiceNumber","lifecycle","policyDecision","submittedAt","supplier","transactionHash"].sort());
    expect(JSON.stringify(dto)).not.toMatch(/recipient|wallet|approval|onchain|invoice_id|private internal message/i);
  });

  test("exposes a transaction hash only after confirmed evidence", () => {
    const record = { id: 8, supplier: "Northwind", invoice_number: "INV-8", amount: "5.00", currency: "tUSD8", created_at: "2026-12-10", invoice_status: "approved", policy_decision: "AUTO_APPROVED", execution_status: "submitted", execution_reason: null, payment_status: "submitted", payment_tx_hash: "0x1234", approval_status: null };
    expect(hasConfirmedPayment("submitted", "0x1234")).toBe(false);
    const pending = toSupplierTrackingDto(record);
    expect(pending.transactionHash).toBeNull();
    const confirmed = toSupplierTrackingDto({ ...record, payment_status: "confirmed", execution_status: "confirmed" });
    expect(hasConfirmedPayment("confirmed", "0x1234")).toBe(true);
    expect(confirmed.transactionHash).toBe("0x1234");
  });

  test("keeps buyer approval pending and only calls a reconciled on-chain payment paid", () => {
    const humanReview = { id: 9, supplier: "Northwind", invoice_number: "INV-9", amount: "5.00", currency: "tUSD8", created_at: "2026-12-10", invoice_status: "pending_approval", policy_decision: "HUMAN_REVIEW", execution_status: "awaiting_buyer_approval", execution_reason: null, payment_status: null, payment_tx_hash: null, approval_status: "pending" };
    expect(toSupplierTrackingDto(humanReview).lifecycle).toBe("awaiting_buyer_approval");
    expect(toSupplierTrackingDto(humanReview).transactionHash).toBeNull();
    const buyerConfirmed = toSupplierTrackingDto(humanReview, { approvalStatus: "approved", confirmedApprovalPaymentHash: "0xfeed" });
    expect(buyerConfirmed.lifecycle).toBe("paid");
    expect(buyerConfirmed.transactionHash).toBe("0xfeed");
    const blocked = { ...humanReview, invoice_status: "rejected", policy_decision: "BLOCKED", execution_status: "not_started" };
    expect(toSupplierTrackingDto(blocked).lifecycle).toBe("blocked");
  });
});
