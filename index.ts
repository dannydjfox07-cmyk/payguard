import { processInvoice } from "./src/services/invoice-processor";
import { db } from "./src/database/db";
import { publicClient, PAYGUARD_ADDRESS, TUSD8_ADDRESS, qdayChain } from "./src/blockchain/client";
import abiJson from "./src/blockchain/payguard-abi.json" with { type: "json" };
import { formatUnits, parseAbi, parseUnits, verifyMessage, type Abi, type Address } from "viem";
import { z } from "zod";
import { inspectApprovalRequests } from "./src/services/approval-reconciliation";
import { getAutonomousSpending } from "./src/blockchain/payguard-reads";
import { verifyInvoice } from "./src/services/verification";
import { evaluatePaymentPolicy } from "./src/services/payment-policy";
import { InvoiceUploadError, submitSupplierInvoice } from "./src/services/invoice-upload";
import { getSupplierInvoiceByToken, issueSupplierTrackingToken, toSupplierTrackingDto } from "./src/services/supplier-tracking";
import { consumeRetryAuthorization } from "./src/services/payment-attempts";
import { retryAutonomousPayment } from "./src/services/retry-autonomous-payment";
import { verifyRetryAuthorization } from "./src/services/retry-authorization";
import { getInvoiceById } from "./src/invoice/invoice-records";
import { generateInvoiceId } from "./src/blockchain/invoice-id";
import { reconcileAutonomousPaymentAttempts } from "./src/services/payment-reconciliation";
import { authorizePreBroadcastRecovery, createPreBroadcastRecoveryChallenge, RecoveryCheckError } from "./src/services/payment-attempt-recovery";

const abi = abiJson as Abi;
const tokenMetadataAbi = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const port = Number(process.env.PORT ?? 3000);
const json = (data: unknown, status = 200) => Response.json(data, { status });
const invoiceInput = z.object({ text: z.string().min(20).max(200_000) });
type OverviewCounts = {
  totalInvoices: number;
  pendingApprovals: number | null;
  autonomousPayments: number;
  paymentVolume: string | null;
  blockedInvoices: number;
};

Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204 });
    if (!url.pathname.startsWith("/api/")) return new Response("PayGuard API", { status: 200 });
    try {
      if (req.method === "GET" && url.pathname === "/api/health") return json({ ok: true });
      if (req.method === "POST" && url.pathname === "/api/payments/reconcile") {
        const results = await reconcileAutonomousPaymentAttempts();
        return json({ reconciled: results.length, confirmed: results.filter((result) => result.status === "confirmed").length, failed: results.filter((result) => result.status === "failed").length, unresolved: results.filter((result) => result.status === "unknown").length });
      }
      const recoveryMatch = url.pathname.match(/^\/api\/invoices\/(\d+)\/recover-payment-attempt$/);
      if (recoveryMatch && req.method === "GET") {
        try {
          return json(await createPreBroadcastRecoveryChallenge(Number(recoveryMatch[1])));
        } catch (error) {
          if (error instanceof RecoveryCheckError) {
            return json({
              eligible: false,
              status: error.eligibility,
              code: error.code,
              reason: error.message,
              challenge: null,
            }, error.eligibility === "unresolved" ? 503 : 409);
          }
          return json({
            eligible: false,
            status: "unresolved",
            code: "recovery_check_failed",
            reason: "Required recovery evidence could not be completely verified.",
            challenge: null,
          }, 503);
        }
      }
      if (recoveryMatch && req.method === "POST") {
        const recoveryInput = z.object({
          address: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
          signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
          fields: z.object({
            chainId: z.number().int().positive(),
            contractAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
            invoiceId: z.number().int().positive(),
            attemptId: z.number().int().positive(),
            onchainInvoiceId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
            recipient: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
            amountRaw: z.string().regex(/^(0|[1-9]\d*)$/),
            attemptUpdatedAt: z.string().min(1).max(64),
            errorHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
            expiresAt: z.number().int(),
            nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
          }),
        }).safeParse(await req.json());
        if (!recoveryInput.success) return json({ error: "A valid owner-signed recovery challenge is required." }, 400);
        try {
          return json(await authorizePreBroadcastRecovery({
            invoiceId: Number(recoveryMatch[1]),
            ...recoveryInput.data,
            verify: (address, message, signature) => verifyMessage({ address, message, signature }),
          }));
        } catch (error) {
          const message = error instanceof Error ? error.message : "Recovery authorization failed.";
          return json({ error: message }, message.startsWith("Only the current PayGuard owner") ? 403 : 409);
        }
      }
      if (req.method === "POST" && url.pathname === "/api/supplier/invoices") {
        const contentLength = Number(req.headers.get("content-length") ?? 0);
        if (contentLength > 11 * 1024 * 1024) return json({ error: "Invoice uploads must be 10 MB or smaller." }, 413);
        const form = await req.formData();
        const file = form.get("file");
        if (!(file instanceof File)) return json({ error: "Choose an invoice file to upload." }, 400);
        try {
          const submission = await submitSupplierInvoice(file, (text, onRegistered) => processInvoice(text, onRegistered), issueSupplierTrackingToken);
          const result = submission.result as { paymentDecision?: string; verification?: { approved: boolean; checks: Record<string, boolean>; issues: string[] }; executionReason?: string; executionStatus?: string } | null;
          const record = submission.trackingToken ? await getSupplierInvoiceByToken(submission.trackingToken) : null;
          const invoiceRecord = submission.invoiceId === null ? null : getInvoiceById(submission.invoiceId);
          const approvalState = record ? await inspectApprovalRequests(record.id).then((states) => states[0] ?? null) : null;
          const tracking = record ? toSupplierTrackingDto(record, { approvalStatus: approvalState?.blockchainStatus, confirmedApprovalPaymentHash: approvalState?.blockchainStatus === "approved" ? approvalState.decisionTransactionHash : null, explorer: qdayChain.blockExplorers?.default?.url ?? null }) : null;
          const verification = result?.verification ?? (invoiceRecord ? verifyInvoice({ supplier: invoiceRecord.supplier, invoiceNumber: invoiceRecord.invoice_number, poNumber: invoiceRecord.po_number, amount: invoiceRecord.amount, currency: invoiceRecord.currency as "tUSD8", recipient: invoiceRecord.recipient, description: invoiceRecord.description ?? "", dueDate: invoiceRecord.due_date ?? "" }) : null);
          const executionReason = tracking?.explanation ?? null;
          const supplierInvoice = tracking ? { supplier: tracking.supplier, invoice_number: tracking.invoiceNumber, amount: tracking.amount, currency: tracking.currency, created_at: tracking.submittedAt } : null;
          const safeResult = tracking ? { status: tracking.lifecycle, paymentDecision: tracking.policyDecision ?? "UNKNOWN", executionReason, policy: { decision: tracking.policyDecision ?? "UNKNOWN", reasons: executionReason ? [executionReason] : [] }, verification } : null;
          return json({ result: safeResult, invoice: supplierInvoice, trackingToken: submission.trackingToken, filename: submission.filename, fileSize: submission.fileSize, explorer: tracking?.explorer ?? null, processingError: submission.processingError ? "Invoice processing did not complete." : null }, submission.processingError ? 202 : 201);
        } catch (error) {
          if (error instanceof InvoiceUploadError) return json({ error: error.message, code: error.code }, error.status);
          console.error("Supplier invoice processing failed.");
          return json({ error: "Invoice processing could not be completed. Check the file and try again." }, 500);
        }
      }
      const supplierTrackingMatch = url.pathname.match(/^\/api\/supplier\/invoices\/([a-f0-9]{64})$/i);
      if (req.method === "GET" && supplierTrackingMatch) {
        const invoice = await getSupplierInvoiceByToken(supplierTrackingMatch[1]!);
        if (!invoice) return json({ error: "Tracking code not found." }, 404);
        const approvalState = await inspectApprovalRequests(invoice.id).then((states) => states[0] ?? null);
        const invoiceRecord = getInvoiceById(invoice.id);
        const verification = invoiceRecord ? verifyInvoice({ supplier: invoiceRecord.supplier, invoiceNumber: invoiceRecord.invoice_number, poNumber: invoiceRecord.po_number, amount: invoiceRecord.amount, currency: invoiceRecord.currency as "tUSD8", recipient: invoiceRecord.recipient, description: invoiceRecord.description ?? "", dueDate: invoiceRecord.due_date ?? "" }) : null;
        const tracking = toSupplierTrackingDto(invoice, {
          approvalStatus: approvalState?.blockchainStatus,
          confirmedApprovalPaymentHash: approvalState?.blockchainStatus === "approved" ? approvalState.decisionTransactionHash : null,
          explorer: qdayChain.blockExplorers?.default?.url ?? null,
        });
        return json({ invoice: { supplier: tracking.supplier, invoice_number: tracking.invoiceNumber, amount: tracking.amount, currency: tracking.currency, created_at: tracking.submittedAt }, verification, paymentDecision: tracking.policyDecision ?? "UNKNOWN", policyCurrent: null, lifecycle: tracking.lifecycle, transactionHash: tracking.transactionHash, transactionEvidence: tracking.transactionHash ? "confirmed" : "off-chain", explorer: tracking.explorer, explanation: tracking.explanation });
      }
      if (req.method === "GET" && url.pathname === "/api/invoices") {
        const invoices = db.query(`SELECT i.*, p.id AS payment_attempt_id, p.status AS payment_status, p.tx_hash AS payment_tx_hash, p.error_message AS payment_error, p.created_at AS payment_created_at, p.updated_at AS payment_updated_at, p.onchain_invoice_id AS payment_onchain_invoice_id, a.onchain_invoice_id, a.tx_hash AS approval_tx_hash, a.status AS approval_status, a.error_message AS approval_error, a.created_at AS approval_created_at, a.updated_at AS approval_updated_at FROM invoices i LEFT JOIN payment_attempts p ON p.invoice_id=i.id LEFT JOIN approval_requests a ON a.invoice_id=i.id`).all();
        const [chainApprovals, spending] = await Promise.all([
          inspectApprovalRequests(),
          getAutonomousSpending().catch(() => null),
        ]);
        const states = new Map(chainApprovals.map((item) => [item.invoiceId, item]));
        return json(invoices.map((row) => {
          const item = row as { id: number; supplier: string; invoice_number: string; po_number: string; amount: string; currency: "tUSD8"; recipient: string; description: string | null; due_date: string | null; status: string; updated_at: string };
          const invoice = { supplier: item.supplier, invoiceNumber: item.invoice_number, poNumber: item.po_number, amount: item.amount, currency: item.currency, recipient: item.recipient, description: item.description ?? "", dueDate: item.due_date ?? "" };
          const verification = verifyInvoice(invoice);
          const policyCurrent = spending ? evaluatePaymentPolicy({ invoice, verification, isDuplicate: false, monthlySpend: spending.formatted }) : null;
          const chainState = states.get(item.id);
          const approvalStatus = chainState?.blockchainStatus ?? (row as { approval_status?: string | null }).approval_status ?? null;
          const enriched = {
            ...(row as Record<string, unknown>),
            verification,
            policyCurrent,
            ...(chainState ? {
              approval_status: chainState.blockchainStatus,
              approval_chain_details: chainState.details,
              approval_action_tx_hash: chainState.decisionTransactionHash,
              approval_action_timestamp: chainState.decisionTimestamp,
            } : {}),
            approval_status: approvalStatus,
          };
          const record = enriched as Record<string, unknown>;
          const paymentStatus = record.payment_status as string | null;
          const paymentHash = record.payment_tx_hash as string | null;
          const approvalHash = record.approval_tx_hash as string | null;
          const actionHash = record.approval_action_tx_hash as string | null;
          const paymentTimestamp = record.payment_updated_at as string | null;
          const approvalTimestamp = record.approval_updated_at as string | null;
          const invoiceTimestamp = item.updated_at;
          let activityKind = `invoice_${item.status}`;
          let activityHash: string | null = null;
          let activityOnChain = false;
          let activityTimestamp = invoiceTimestamp;
          if (paymentStatus === "confirmed" && paymentHash) {
            activityKind = "autonomous_payment_confirmed";
            activityHash = paymentHash;
            activityOnChain = true;
            activityTimestamp = paymentTimestamp ?? invoiceTimestamp;
          } else if (approvalStatus === "approved" && actionHash) {
            activityKind = "buyer_payment_confirmed";
            activityHash = actionHash;
            activityOnChain = true;
            activityTimestamp = chainState?.decisionTimestamp ?? approvalTimestamp ?? invoiceTimestamp;
          } else if (approvalStatus === "rejected" && actionHash) {
            activityKind = "buyer_rejection_confirmed";
            activityHash = actionHash;
            activityOnChain = true;
            activityTimestamp = chainState?.decisionTimestamp ?? approvalTimestamp ?? invoiceTimestamp;
          } else if (approvalStatus === "pending" && approvalHash) {
            activityKind = "approval_request_confirmed";
            activityHash = approvalHash;
            activityOnChain = true;
            activityTimestamp = approvalTimestamp ?? invoiceTimestamp;
          } else if (paymentStatus) {
            activityKind = `payment_${paymentStatus}`;
            activityHash = paymentHash;
            activityOnChain = paymentStatus === "submitted" && !!paymentHash;
            activityTimestamp = paymentTimestamp ?? invoiceTimestamp;
          } else if (approvalStatus) {
            activityKind = `approval_${approvalStatus}`;
            activityHash = approvalHash;
            activityOnChain = !!approvalHash;
            activityTimestamp = approvalTimestamp ?? invoiceTimestamp;
          }
          const activityEvidence = activityKind === "approval_request_confirmed"
            ? "request_on_chain"
            : activityKind === "payment_failed" || activityKind === "approval_failed"
              ? "failed_on_chain"
              : activityKind === "payment_unknown" || activityKind === "approval_unknown" || activityKind === "approval_conflict"
                ? "unknown"
                : activityKind.endsWith("_confirmed")
                  ? "confirmed_on_chain"
                  : activityOnChain
                    ? "submitted_on_chain"
                    : "off_chain";
          return { ...enriched, activity_kind: activityKind, activity_hash: activityHash, activity_evidence: activityEvidence, activity_at: activityTimestamp };
        }).sort((left, right) => Date.parse(String(right.activity_at)) - Date.parse(String(left.activity_at))));
      }
      if (req.method === "GET" && url.pathname === "/api/overview") {
        const approvalStates = await inspectApprovalRequests();
        const totalInvoices = (db.query("SELECT COUNT(*) AS n FROM invoices").get() as { n: number }).n;
        const policyBlockedIds = (db.query("SELECT id FROM invoices WHERE status='rejected'").all() as { id: number }[]).map((row) => row.id);
        const confirmedAutonomous = db.query(`SELECT pa.invoice_id, i.amount FROM payment_attempts pa JOIN invoices i ON i.id=pa.invoice_id WHERE pa.status='confirmed' AND pa.tx_hash IS NOT NULL`).all() as { invoice_id: number; amount: string }[];
        const humanPayments = approvalStates.filter((item) => item.blockchainStatus === "approved");
        const unresolvedApprovals = approvalStates.some((item) => item.blockchainStatus === "unknown" || item.blockchainStatus === "conflict");
        const pendingCount = unresolvedApprovals ? null : approvalStates.filter((item) => item.blockchainStatus === "pending").length;
        const humanAmounts = humanPayments.map((item) => db.query("SELECT amount FROM invoices WHERE id=?").get(item.invoiceId) as { amount: string } | null);
        const rejectedApprovalIds = approvalStates.filter((item) => item.blockchainStatus === "rejected").map((item) => item.invoiceId);
        const counts: OverviewCounts = {
          totalInvoices,
          pendingApprovals: pendingCount,
          autonomousPayments: confirmedAutonomous.length,
          paymentVolume: null,
          blockedInvoices: new Set([...policyBlockedIds, ...rejectedApprovalIds]).size,
        };
        const chain = await Promise.allSettled([
          publicClient.readContract({ address: PAYGUARD_ADDRESS, abi, functionName: "owner" }) as Promise<string>,
          publicClient.readContract({ address: PAYGUARD_ADDRESS, abi, functionName: "vaultBalance" }) as Promise<bigint>,
          publicClient.readContract({ address: PAYGUARD_ADDRESS, abi, functionName: "reservedBalance" }) as Promise<bigint>,
          publicClient.readContract({ address: PAYGUARD_ADDRESS, abi, functionName: "autonomousSpentRolling" }) as Promise<bigint>,
          publicClient.readContract({ address: PAYGUARD_ADDRESS, abi, functionName: "AUTONOMOUS_SPENDING_LIMIT" }) as Promise<bigint>,
          publicClient.readContract({ address: PAYGUARD_ADDRESS, abi, functionName: "executor" }) as Promise<string>,
          publicClient.readContract({ address: TUSD8_ADDRESS, abi: tokenMetadataAbi, functionName: "symbol" }) as Promise<string>,
          publicClient.readContract({ address: TUSD8_ADDRESS, abi: tokenMetadataAbi, functionName: "decimals" }) as Promise<number>,
        ]);
        const value = (i: number) => chain[i]?.status === "fulfilled" ? chain[i].value : null;
        const amount = (i: number) => { const v = value(i); const decimals = value(7); return typeof v === "bigint" && typeof decimals === "number" ? formatUnits(v, decimals) : null; };
        const decimals = value(7);
        let paymentVolume: string | null = null;
        if (!unresolvedApprovals && typeof decimals === "number" && humanAmounts.every((row): row is { amount: string } => row !== null)) {
          try {
            const volume = [...confirmedAutonomous.map((row) => row.amount), ...humanAmounts.map((row) => row.amount)]
              .reduce((sum, amount) => sum + parseUnits(amount, decimals), 0n);
            paymentVolume = formatUnits(volume, decimals);
          } catch {
            paymentVolume = null;
          }
        }
        counts.paymentVolume = paymentVolume;
        return json({ counts, network: { name: qdayChain.name, chainId: qdayChain.id, nativeCurrency: qdayChain.nativeCurrency, contract: PAYGUARD_ADDRESS, token: TUSD8_ADDRESS, tokenSymbol: value(6), tokenDecimals: value(7), owner: value(0), executor: value(5), explorer: qdayChain.blockExplorers?.default?.url ?? null }, spending: { vault: amount(1), reserved: amount(2), rolling30d: amount(3), limit: amount(4) } });
      }
      if (req.method === "POST" && url.pathname === "/api/invoices/process") {
        const parsed = invoiceInput.safeParse(await req.json());
        if (!parsed.success) return json({ error: "Invoice text must contain at least 20 characters and stay under 200 KB." }, 400);
        return json(await processInvoice(parsed.data.text), 201);
      }
      const retryMatch = url.pathname.match(/^\/api\/invoices\/(\d+)\/retry-payment$/);
      if (req.method === "POST" && retryMatch) {
        const invoiceId = Number(retryMatch[1]);
        const retryInput = z.object({
          address: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
          signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
          fields: z.object({
            chainId: z.number().int().positive(),
            contractAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
            invoiceId: z.number().int().positive(),
            onchainInvoiceId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
            recipient: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
            amountRaw: z.string().regex(/^(0|[1-9]\d*)$/),
            expiresAt: z.number().int(),
            nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
          }),
        }).safeParse(await req.json());
        if (!retryInput.success) return json({ error: "A buyer wallet signature is required." }, 400);
        const authorization = retryInput.data;
        const invoice = getInvoiceById(invoiceId);
        if (!invoice) return json({ error: "Invoice not found." }, 404);
        const contractOwner = await publicClient.readContract({ address: PAYGUARD_ADDRESS, abi, functionName: "owner" }) as Address;
        const expected = {
          chainId: qdayChain.id,
          contractAddress: PAYGUARD_ADDRESS,
          invoiceId,
          onchainInvoiceId: generateInvoiceId(invoice.supplier, invoice.invoice_number),
          recipient: invoice.recipient,
          amountRaw: parseUnits(invoice.amount, 6).toString(),
        };
        if (!(await verifyRetryAuthorization({ fields: authorization.fields, expected, address: authorization.address, signature: authorization.signature, owner: contractOwner, verify: (address, message, signature) => verifyMessage({ address, message, signature }) }))) {
          return json({ error: "Only the current PayGuard contract owner can authorize a retry." }, 403);
        }
        if (!(await consumeRetryAuthorization(authorization.signature, authorization.fields.nonce))) return json({ error: "This retry authorization has already been used." }, 409);
        try {
          return json(await retryAutonomousPayment(invoiceId));
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("This invoice is not waiting for funds")) return json({ error: error.message }, 409);
          if (error instanceof Error && error.message === "Invoice not found.") return json({ error: error.message }, 404);
          throw error;
        }
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      console.error("API error:", error);
      return json({ error: error instanceof Error ? error.message : "Request failed" }, 500);
    }
  },
});
console.log(`PayGuard API listening on http://localhost:${port}`);
