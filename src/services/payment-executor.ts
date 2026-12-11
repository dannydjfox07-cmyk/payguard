import {
  formatUnits,
  getAddress,
  parseUnits,
  type Abi,
  type Address,
  type Hex,
} from "viem";

import { generateInvoiceId } from "../blockchain/invoice-id";
import {
  publicClient,
  executorWalletClient,
  EXECUTOR_ADDRESS,
  PAYGUARD_ADDRESS,
  qdayChain,
} from "../blockchain/client";
import { assertExecutorConfiguration, requireLocalExecutorAccount } from "../blockchain/executor-configuration";

import payguardAbi from "../blockchain/payguard-abi.json" with {
  type: "json",
};

import {
  createPaymentAttempt,
  getPaymentAttemptByInvoiceId,
  isRecoveredAttemptClaimed,
  recordTransactionHash,
  updatePaymentAttemptStatus,
} from "./payment-attempts";

import { markInvoicePaid, updateInvoiceExecution } from "../invoice/invoice-records";
import { preparePaymentIfAvailable } from "./execution-state";

const abi = payguardAbi as Abi;

export async function executeAutonomousPayment(invoice: {
  id: number;
  supplier: string;
  invoiceNumber: string;
  recipient: string;
  amount: string;
}) {
  console.log("\n========== PAYGUARD PAYMENT EXECUTION ==========\n");

  // 1. Validate amount and recipient.

  if (!/^\d+(\.\d{1,6})?$/.test(invoice.amount)) {
    throw new Error("Invalid tUSD8 payment amount.");
  }

  const amount = parseUnits(invoice.amount, 6);

  if (amount === 0n) {
    throw new Error("Payment amount must be greater than zero.");
  }

  const recipient = getAddress(invoice.recipient);

  // 2. Generate deterministic on-chain invoice ID.

  const invoiceId = generateInvoiceId(
    invoice.supplier,
    invoice.invoiceNumber,
  );

  console.log("Invoice:", invoice.invoiceNumber);
  console.log("Database invoice ID:", invoice.id);
  console.log("On-chain invoice ID:", invoiceId);
  console.log("Recipient:", recipient);
  console.log("Amount:", invoice.amount, "tUSD8");

  // Reject stale or misconfigured signers before creating an attempt or simulating.
  const executorAccount = requireLocalExecutorAccount(executorWalletClient.account);
  const [actualChainId, contractExecutor] = await Promise.all([
    publicClient.getChainId(),
    publicClient.readContract({ address: PAYGUARD_ADDRESS, abi, functionName: "executor" }) as Promise<Address>,
  ]);
  assertExecutorConfiguration({
    chainId: actualChainId,
    expectedChainId: qdayChain.id,
    accountType: executorAccount.type,
    accountAddress: executorAccount.address,
    configuredAddress: EXECUTOR_ADDRESS,
    contractExecutor,
  });

  // 3. Prevent duplicate payment attempts.

  const existingAttempt = getPaymentAttemptByInvoiceId(invoice.id);

  if (existingAttempt && !isRecoveredAttemptClaimed(invoice.id)) {
    throw new Error(
      `Payment attempt already exists with status: ${existingAttempt.status}. ` +
      "Reconciliation is required before attempting another payment.",
    );
  }

  // 4. Check whether this invoice was already paid on-chain.

  const alreadyPaid = await publicClient.readContract({
    address: PAYGUARD_ADDRESS,
    abi,
    functionName: "paidInvoices",
    args: [invoiceId],
  });

  if (alreadyPaid) {
    throw new Error("This invoice has already been paid on-chain.");
  }

  // 5. Read on-chain spending and vault limits.

  const [
    maxPayment,
    spendingLimit,
    currentSpending,
    vaultBalance,
    reservedBalance,
  ] = await Promise.all([
    publicClient.readContract({
      address: PAYGUARD_ADDRESS,
      abi,
      functionName: "MAX_AUTONOMOUS_PAYMENT",
    }),

    publicClient.readContract({
      address: PAYGUARD_ADDRESS,
      abi,
      functionName: "AUTONOMOUS_SPENDING_LIMIT",
    }),

    publicClient.readContract({
      address: PAYGUARD_ADDRESS,
      abi,
      functionName: "autonomousSpentRolling",
    }),

    publicClient.readContract({
      address: PAYGUARD_ADDRESS,
      abi,
      functionName: "vaultBalance",
    }),

    publicClient.readContract({
      address: PAYGUARD_ADDRESS,
      abi,
      functionName: "reservedBalance",
    }),
  ]) as [bigint, bigint, bigint, bigint, bigint];

  console.log("\nOn-chain checks:");
  console.log("Maximum autonomous payment:", formatUnits(maxPayment, 6));
  console.log("Current rolling spending:", formatUnits(currentSpending, 6));
  console.log("Spending limit:", formatUnits(spendingLimit, 6));
  console.log("Vault balance:", formatUnits(vaultBalance, 6));
  console.log("Reserved balance:", formatUnits(reservedBalance, 6));

  if (amount > maxPayment) {
    throw new Error("Payment exceeds autonomous payment limit.");
  }

  if (currentSpending + amount > spendingLimit) {
    throw new Error("Payment exceeds rolling spending limit.");
  }

  // 6. Only prepare a transaction after on-chain funds checks pass.
  const request = await preparePaymentIfAvailable(amount, vaultBalance, reservedBalance, async () => {
    console.log("\nSimulating autonomous payment...");
    const { request: preparedRequest } = await publicClient.simulateContract({
      // Passing the LocalAccount preserves Viem's local signing path. Passing
      // EXECUTOR_ADDRESS here would override the WalletClient account with a
      // JSON-RPC account and make the RPC handle eth_sendTransaction.
      account: executorAccount,
      address: PAYGUARD_ADDRESS,
      abi,
      functionName: "autoPay",
      args: [invoiceId, recipient, amount],
    });
    console.log("Simulation successful.");
    createPaymentAttempt(invoice.id, invoiceId);
    console.log("Payment attempt created.");
    return preparedRequest;
  });

  // 8. Submit transaction and persist its hash.

  let transactionHash: Hex;

  try {
    console.log("\nSubmitting transaction...");

    transactionHash = await executorWalletClient.writeContract(request);

    console.log("Transaction submitted:", transactionHash);

    recordTransactionHash(invoice.id, transactionHash);
    updateInvoiceExecution(invoice.id, "submitted");
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);

    try {
      const attempt = getPaymentAttemptByInvoiceId(invoice.id);

      if (attempt && attempt.status === "prepared") {
        updatePaymentAttemptStatus(
          invoice.id,
          "unknown",
          message,
        );
      }
    } catch (trackingError) {
      console.error(
        "Could not update payment attempt status:",
        trackingError,
      );
    }

    throw new Error(
      `Transaction submission outcome is uncertain. ` +
      `Payment attempt requires reconciliation. Details: ${message}`,
    );
  }

  // 9. Wait for blockchain confirmation.

  console.log("\nWaiting for confirmation...");

  let receipt;

  try {
    receipt = await publicClient.waitForTransactionReceipt({
      hash: transactionHash,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);

    updatePaymentAttemptStatus(
      invoice.id,
      "unknown",
      message,
    );

    throw new Error(
      `Could not establish transaction confirmation. ` +
      `Attempt marked unknown. Transaction: ${transactionHash}`,
    );
  }

  if (receipt.status !== "success") {
    updatePaymentAttemptStatus(
      invoice.id,
      "failed",
      `Transaction reverted: ${transactionHash}`,
    );

    throw new Error(
      `Payment transaction reverted: ${transactionHash}`,
    );
  }

  // 10. Verify the exact payment event.

  const events = await publicClient.getLogs({
    address: PAYGUARD_ADDRESS,
    event: {
      type: "event",
      name: "AutonomousPaymentExecuted",
      inputs: [
        { indexed: true, name: "invoiceId", type: "bytes32" },
        { indexed: true, name: "recipient", type: "address" },
        { indexed: false, name: "amount", type: "uint256" },
      ],
    },
    fromBlock: receipt.blockNumber,
    toBlock: receipt.blockNumber,
  });

  const matchingEvent = events.some((event) => {
    const eventRecipient = event.topics[2]
      ? getAddress(`0x${event.topics[2].slice(-40)}`)
      : null;

    const eventAmount = event.data
      ? BigInt(event.data)
      : null;

    return (
      event.transactionHash === transactionHash &&
      event.topics[1]?.toLowerCase() === invoiceId.toLowerCase() &&
      eventRecipient?.toLowerCase() === recipient.toLowerCase() &&
      eventAmount === amount
    );
  });

  if (!matchingEvent) {
    updatePaymentAttemptStatus(
      invoice.id,
      "unknown",
      "Transaction succeeded but the expected payment event could not be verified.",
    );

    throw new Error(
      "Transaction succeeded, but the expected payment event could not be verified. " +
      "Manual reconciliation is required.",
    );
  }

  // 11. Mark payment attempt as confirmed.

  updatePaymentAttemptStatus(
    invoice.id,
    "confirmed",
  );

  // 12. Update invoice record only after successful verification.

  markInvoicePaid(invoice.id, transactionHash);

  console.log("\n========== PAYMENT SUCCESSFUL ==========\n");

  console.log("Invoice ID:", invoiceId);
  console.log("Transaction:", transactionHash);
  console.log("Block:", receipt.blockNumber.toString());
  console.log("Amount:", formatUnits(amount, 6), "tUSD8");
  console.log("Recipient:", recipient);

  return {
    success: true,
    invoiceId,
    transactionHash,
    blockNumber: receipt.blockNumber.toString(),
    amount: formatUnits(amount, 6),
    recipient,
  };
}
