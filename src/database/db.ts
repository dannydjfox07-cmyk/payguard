import { Database } from "bun:sqlite";

export const db = new Database("payguard.db");

db.run("PRAGMA journal_mode = WAL");

db.run(`
  CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    supplier TEXT NOT NULL,
    invoice_number TEXT NOT NULL,
    po_number TEXT NOT NULL,

    amount TEXT NOT NULL,
    currency TEXT NOT NULL,
    recipient TEXT NOT NULL,

    description TEXT,
    due_date TEXT,

    status TEXT NOT NULL DEFAULT 'received',

    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    UNIQUE(supplier, invoice_number)
  )
`);

// Check whether tx_hash column already exists
const columns = db.query("PRAGMA table_info(invoices)").all() as {
  name: string;
}[];

const hasTxHash = columns.some(
  (column) => column.name === "tx_hash"
);

const hasPolicyDecision = columns.some((column) => column.name === "policy_decision");
if (!hasPolicyDecision) {
  db.run("ALTER TABLE invoices ADD COLUMN policy_decision TEXT");
  db.run(`UPDATE invoices SET policy_decision = CASE status
    WHEN 'rejected' THEN 'BLOCKED'
    WHEN 'pending_approval' THEN 'HUMAN_REVIEW'
    WHEN 'approved' THEN 'AUTO_APPROVED'
    WHEN 'paid' THEN 'AUTO_APPROVED'
    ELSE NULL END`);
}

const hasExecutionStatus = columns.some((column) => column.name === "execution_status");
if (!hasExecutionStatus) {
  db.run("ALTER TABLE invoices ADD COLUMN execution_status TEXT NOT NULL DEFAULT 'not_started'");
  db.run(`UPDATE invoices SET execution_status = CASE status
    WHEN 'paid' THEN 'confirmed'
    WHEN 'pending_approval' THEN 'awaiting_buyer_approval'
    ELSE 'not_started' END`);
}

const hasExecutionReason = columns.some((column) => column.name === "execution_reason");
if (!hasExecutionReason) db.run("ALTER TABLE invoices ADD COLUMN execution_reason TEXT");

// Add tx_hash if it doesn't exist
if (!hasTxHash) {
  db.run(`
    ALTER TABLE invoices
    ADD COLUMN tx_hash TEXT
  `);
}

// Payment transaction tracking
db.run(`
  CREATE TABLE IF NOT EXISTS payment_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    invoice_id INTEGER NOT NULL UNIQUE,
    onchain_invoice_id TEXT NOT NULL UNIQUE,

    tx_hash TEXT UNIQUE,

    status TEXT NOT NULL DEFAULT 'prepared'
      CHECK (
        status IN (
          'prepared',
          'submitted',
          'confirmed',
          'failed',
          'unknown'
        )
      ),

    error_message TEXT,

    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (invoice_id)
      REFERENCES invoices(id)
  )
`);

db.run(`
  CREATE INDEX IF NOT EXISTS idx_payment_attempts_status
  ON payment_attempts(status)
`);

// Human approval request tracking
db.run(`
  CREATE TABLE IF NOT EXISTS approval_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    invoice_id INTEGER NOT NULL UNIQUE,
    onchain_invoice_id TEXT NOT NULL UNIQUE,

    tx_hash TEXT UNIQUE,

    status TEXT NOT NULL DEFAULT 'prepared'
      CHECK (
        status IN (
          'prepared',
          'submitted',
          'pending',
          'approved',
          'rejected',
          'failed',
          'unknown'
        )
      ),

    error_message TEXT,

    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (invoice_id)
      REFERENCES invoices(id)
  )
`);

db.run(`
  CREATE INDEX IF NOT EXISTS idx_approval_requests_status
  ON approval_requests(status)
`);

db.run(`
  CREATE TABLE IF NOT EXISTS supplier_tracking_tokens (
    invoice_id INTEGER PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (invoice_id) REFERENCES invoices(id)
  )
`);

db.run(`CREATE TABLE IF NOT EXISTS used_retry_authorizations (
  signature_hash TEXT PRIMARY KEY,
  nonce TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)`);

// Upgrade existing databases without dropping previously consumed signatures.
const retryAuthorizationColumns = db.query("PRAGMA table_info(used_retry_authorizations)").all() as { name: string }[];
if (!retryAuthorizationColumns.some((column) => column.name === "nonce")) {
  db.run("ALTER TABLE used_retry_authorizations ADD COLUMN nonce TEXT");
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_used_retry_authorizations_nonce ON used_retry_authorizations(nonce)");
}

// Append-only evidence for owner-authorized recovery of proven pre-broadcast failures.
db.run(`CREATE TABLE IF NOT EXISTS payment_attempt_recovery_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL,
  payment_attempt_id INTEGER NOT NULL,
  original_status TEXT NOT NULL,
  original_tx_hash TEXT,
  original_error_message TEXT NOT NULL,
  recovery_code TEXT NOT NULL,
  recovery_status TEXT NOT NULL CHECK (recovery_status IN ('authorized', 'consumed')),
  authorized_by TEXT NOT NULL,
  authorization_signature_hash TEXT NOT NULL UNIQUE,
  nonce TEXT NOT NULL UNIQUE,
  chain_id INTEGER NOT NULL,
  contract_address TEXT NOT NULL,
  onchain_invoice_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  amount_raw TEXT NOT NULL,
  contract_paid_before INTEGER NOT NULL CHECK (contract_paid_before = 0),
  executor_nonce INTEGER NOT NULL,
  evidence_head_block TEXT NOT NULL,
  evidence_event_from_block TEXT NOT NULL,
  evidence_event_to_block TEXT NOT NULL,
  evidence_summary TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  consumed_at TEXT,
  FOREIGN KEY (invoice_id) REFERENCES invoices(id),
  FOREIGN KEY (payment_attempt_id) REFERENCES payment_attempts(id)
)`);
db.run("CREATE INDEX IF NOT EXISTS idx_payment_attempt_recovery_invoice ON payment_attempt_recovery_audit(invoice_id, recovery_status)");
