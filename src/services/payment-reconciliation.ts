import { getAddress, parseAbi, parseUnits, type Hex } from "viem";
import { generateInvoiceId } from "../blockchain/invoice-id";
import { publicClient, PAYGUARD_ADDRESS } from "../blockchain/client";
import payguardAbi from "../blockchain/payguard-abi.json" with { type: "json" };
import { getInvoiceById, markInvoicePaid, updateInvoiceExecution } from "../invoice/invoice-records";
import { getUnfinishedPaymentAttempts, recordTransactionHash, updatePaymentAttemptStatus } from "./payment-attempts";

const abi = payguardAbi as never;
const paymentEvent = parseAbi(["event AutonomousPaymentExecuted(bytes32 indexed invoiceId, address indexed recipient, uint256 amount)"])[0]!;
const CONTRACT_DEPLOYMENT_BLOCK = 4440932n;

/** Read-only chain reconciliation. No branch submits or resubmits a transaction. */
export async function reconcileAutonomousPaymentAttempts() {
  const results: Array<{ invoiceId: number; status: "confirmed" | "failed" | "unknown" }> = [];
  for (const attempt of getUnfinishedPaymentAttempts()) {
    const invoice = getInvoiceById(attempt.invoice_id);
    if (!invoice) continue;
    const onchainInvoiceId = generateInvoiceId(invoice.supplier, invoice.invoice_number);
    const expectedAmount = parseUnits(invoice.amount, 6);
    let transactionHash = attempt.tx_hash;
    let attemptStatus = attempt.status;
    try {
      if (!transactionHash) {
        // A prepared attempt without a hash cannot be safely resubmitted. Only
        // recover it if chain evidence identifies the exact payment.
        const isPaid = await publicClient.readContract({ address: PAYGUARD_ADDRESS, abi, functionName: "paidInvoices", args: [onchainInvoiceId] }) as boolean;
        if (!isPaid) {
          if (attempt.status === "prepared") {
            updatePaymentAttemptStatus(invoice.id, "unknown", "Prepared transaction has no recorded hash; chain evidence is inconclusive.");
            updateInvoiceExecution(invoice.id, "unknown", "A prepared transaction has no recorded hash. Reconciliation is required; it will not be retried automatically.");
          }
          results.push({ invoiceId: invoice.id, status: "unknown" });
          continue;
        }
        const events = await publicClient.getContractEvents({ address: PAYGUARD_ADDRESS, abi: [paymentEvent], eventName: "AutonomousPaymentExecuted", args: { invoiceId: onchainInvoiceId }, fromBlock: CONTRACT_DEPLOYMENT_BLOCK, toBlock: "latest" });
        const match = events.find((event) => event.args.invoiceId?.toLowerCase() === onchainInvoiceId.toLowerCase() && event.args.recipient && getAddress(event.args.recipient) === getAddress(invoice.recipient) && event.args.amount === expectedAmount);
        if (!match?.transactionHash) {
          if (attempt.status === "prepared") updatePaymentAttemptStatus(invoice.id, "unknown", "On-chain invoice is marked paid but the exact payment event could not be verified.");
          updateInvoiceExecution(invoice.id, "unknown", "The contract reports this invoice paid, but matching payment evidence is unavailable. Manual reconciliation is required.");
          results.push({ invoiceId: invoice.id, status: "unknown" });
          continue;
        }
        transactionHash = match.transactionHash;
      }

      if (transactionHash && !attempt.tx_hash) {
        recordTransactionHash(invoice.id, transactionHash as Hex);
        attemptStatus = "submitted";
      }

      const receipt = await publicClient.getTransactionReceipt({ hash: transactionHash as `0x${string}` });
      if (receipt.status !== "success") {
        if (attemptStatus === "prepared" || attemptStatus === "submitted" || attemptStatus === "unknown") updatePaymentAttemptStatus(invoice.id, "failed", `Reconciled transaction reverted: ${transactionHash}`);
        updateInvoiceExecution(invoice.id, "failed", "The payment transaction was confirmed as reverted. Buyer review is required.");
        results.push({ invoiceId: invoice.id, status: "failed" });
        continue;
      }
      const logs = await publicClient.getContractEvents({ address: PAYGUARD_ADDRESS, abi: [paymentEvent], eventName: "AutonomousPaymentExecuted", args: { invoiceId: onchainInvoiceId }, fromBlock: receipt.blockNumber, toBlock: receipt.blockNumber });
      const exactEvent = logs.some((event) => event.transactionHash === transactionHash && event.args.invoiceId?.toLowerCase() === onchainInvoiceId.toLowerCase() && !!event.args.recipient && getAddress(event.args.recipient) === getAddress(invoice.recipient) && event.args.amount === expectedAmount);
      if (!exactEvent) {
        if (attemptStatus !== "unknown") updatePaymentAttemptStatus(invoice.id, "unknown", "Successful receipt did not contain the expected payment event.");
        updateInvoiceExecution(invoice.id, "unknown", "Transaction evidence does not match this invoice; manual reconciliation is required.");
        results.push({ invoiceId: invoice.id, status: "unknown" });
        continue;
      }
      if (attemptStatus !== "confirmed") updatePaymentAttemptStatus(invoice.id, "confirmed");
      if (invoice.status === "approved") markInvoicePaid(invoice.id, transactionHash);
      else updateInvoiceExecution(invoice.id, "confirmed");
      results.push({ invoiceId: invoice.id, status: "confirmed" });
    } catch {
      // RPC uncertainty is not evidence of failure or permission to retry.
      if (attempt.status === "prepared") updateInvoiceExecution(invoice.id, "unknown", "The prepared payment outcome could not be established from chain data. Reconciliation is required.");
      results.push({ invoiceId: invoice.id, status: "unknown" });
    }
  }
  return results;
}
