import {
  formatUnits,
  getAddress,
  parseUnits,
  type Abi,
  type Address,
  type Hex,
} from "viem";

import {
  publicClient,
  executorWalletClient,
  EXECUTOR_ADDRESS,
  PAYGUARD_ADDRESS,
} from "../blockchain/client";

import payguardAbi from "../blockchain/payguard-abi.json" with {
  type: "json",
};

import { generateInvoiceId } from "../blockchain/invoice-id";

import {
  createApprovalRequest,
  getApprovalRequestByInvoiceId,
  recordApprovalTransactionHash,
  updateApprovalRequestStatus,
} from "./approval-requests";

const abi = payguardAbi as Abi;

export async function requestHumanApproval(invoice: {
  id: number;
  supplier: string;
  invoiceNumber: string;
  recipient: string;
  amount: string;
}) {
  console.log("\n========== HUMAN APPROVAL REQUEST ==========\n");

  // 1. Validate amount and recipient.

  if (!/^\d+(\.\d{1,6})?$/.test(invoice.amount)) {
    throw new Error("Invalid tUSD8 payment amount.");
  }

  const amount = parseUnits(invoice.amount, 6);

  if (amount === 0n) {
    throw new Error("Approval amount must be greater than zero.");
  }

  const recipient = getAddress(invoice.recipient);

  // 2. Generate the shared on-chain invoice ID.

  const invoiceId = generateInvoiceId(
    invoice.supplier,
    invoice.invoiceNumber,
  );

  console.log("Invoice:", invoice.invoiceNumber);
  console.log("On-chain invoice ID:", invoiceId);
  console.log("Recipient:", recipient);
  console.log("Amount:", invoice.amount, "tUSD8");

  // 3. Prevent duplicate local requests.

  const existingRequest = getApprovalRequestByInvoiceId(invoice.id);

  if (existingRequest) {
    throw new Error(
      `Approval request already exists with status: ${existingRequest.status}. ` +
      "Reconciliation is required before retrying.",
    );
  }

  // 4. Check on-chain invoice state.

  const [alreadyPaid, alreadyRejected, existingOnchainRequest] =
    await Promise.all([
      publicClient.readContract({
        address: PAYGUARD_ADDRESS,
        abi,
        functionName: "paidInvoices",
        args: [invoiceId],
      }),

      publicClient.readContract({
        address: PAYGUARD_ADDRESS,
        abi,
        functionName: "rejectedInvoices",
        args: [invoiceId],
      }),

      publicClient.readContract({
        address: PAYGUARD_ADDRESS,
        abi,
        functionName: "approvalRequests",
        args: [invoiceId],
      }),
    ]);

  if (alreadyPaid) {
    throw new Error("This invoice has already been paid on-chain.");
  }

  if (alreadyRejected) {
    throw new Error("This invoice has already been rejected on-chain.");
  }

  const approvalRequest = existingOnchainRequest as {
    recipient: Address;
    amount: bigint;
    exists: boolean;
  };

  if (approvalRequest.exists) {
    throw new Error(
      "An approval request already exists on-chain. Reconciliation required.",
    );
  }

  // 5. Check available vault balance.

  const [vaultBalance, reservedBalance] = await Promise.all([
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
  ]) as [bigint, bigint];

  const availableBalance = vaultBalance - reservedBalance;

  console.log("\nVault checks:");
  console.log("Vault balance:", formatUnits(vaultBalance, 6));
  console.log("Reserved balance:", formatUnits(reservedBalance, 6));
  console.log("Available balance:", formatUnits(availableBalance, 6));

  if (amount > availableBalance) {
    throw new Error("Insufficient available vault balance.");
  }

  // 6. Simulate the approval request.

  console.log("\nSimulating human approval request...");

  const { request } = await publicClient.simulateContract({
    account: EXECUTOR_ADDRESS,
    address: PAYGUARD_ADDRESS,
    abi,
    functionName: "requestHumanApproval",
    args: [invoiceId, recipient, amount],
  });

  console.log("Simulation successful.");

  // 7. Create a persistent local record before broadcasting.

  createApprovalRequest(invoice.id, invoiceId);

  console.log("Approval request record created.");

  // 8. Submit transaction and persist its hash.

  let transactionHash: Hex | undefined;

  try {
    console.log("\nSubmitting approval request...");

    transactionHash = await executorWalletClient.writeContract(request);

    console.log("Transaction submitted:", transactionHash);

    recordApprovalTransactionHash(invoice.id, transactionHash);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);

    try {
      const localRequest = getApprovalRequestByInvoiceId(invoice.id);

      // If writeContract returned a hash, the transaction was broadcast.
      // Make another attempt to preserve that hash.
      if (transactionHash && localRequest) {
        recordApprovalTransactionHash(invoice.id, transactionHash);
      } else if (
        localRequest &&
        localRequest.status === "prepared"
      ) {
        // No hash was returned. We cannot safely assume
        // that the transaction was never broadcast.
        updateApprovalRequestStatus(
          invoice.id,
          "unknown",
          message,
        );
      }
    } catch (trackingError) {
      console.error(
        "Approval transaction recovery failed:",
        trackingError,
      );
    }

    throw new Error(
      `Approval request submission outcome is uncertain. ` +
      `Reconciliation required. Details: ${message}`,
    );
  }

  if (!transactionHash) {
    throw new Error(
      "Transaction hash is unavailable. Reconciliation required.",
    );
  }
  // 9. Wait for transaction confirmation.

  console.log("\nWaiting for confirmation...");

  let receipt;

  try {
    receipt = await publicClient.waitForTransactionReceipt({
      hash: transactionHash,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);

    updateApprovalRequestStatus(
      invoice.id,
      "unknown",
      message,
    );

    throw new Error(
      `Could not establish approval request confirmation. ` +
      `Transaction: ${transactionHash}`,
    );
  }

  if (receipt.status !== "success") {
    updateApprovalRequestStatus(
      invoice.id,
      "failed",
      `Transaction reverted: ${transactionHash}`,
    );

    throw new Error(
      `Approval request transaction reverted: ${transactionHash}`,
    );
  }

  // 10. Verify the HumanPaymentRequested event.

  let matchingEvent = false;

  try {
    const events = await publicClient.getLogs({
      address: PAYGUARD_ADDRESS,
      event: {
        type: "event",
        name: "HumanPaymentRequested",
        inputs: [
          { indexed: true, name: "invoiceId", type: "bytes32" },
          { indexed: true, name: "recipient", type: "address" },
          { indexed: false, name: "amount", type: "uint256" },
        ],
      },
      fromBlock: receipt.blockNumber,
      toBlock: receipt.blockNumber,
    });

    matchingEvent = events.some((event) => {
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
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);

    updateApprovalRequestStatus(
      invoice.id,
      "unknown",
      `Event verification failed: ${message}`,
    );

    throw new Error(
      `Transaction succeeded, but event verification could not be completed. ` +
      `Reconciliation required. Transaction: ${transactionHash}`,
    );
  }

  if (!matchingEvent) {
    updateApprovalRequestStatus(
      invoice.id,
      "unknown",
      "Transaction succeeded but HumanPaymentRequested event could not be verified.",
    );

    throw new Error(
      "Approval request transaction succeeded, but its expected event could not be verified. " +
      "Manual reconciliation required.",
    );
  }

  // 11. Mark the request as pending.

  updateApprovalRequestStatus(invoice.id, "pending");

  console.log("\n========== APPROVAL REQUEST SUCCESSFUL ==========\n");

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
    status: "pending",
  };
}