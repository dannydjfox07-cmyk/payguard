import {
    formatUnits,
    getAddress,
    parseUnits,
    parseAbi,
    type Abi,
    type Address,
    type Hex,
} from "viem";

import {
    publicClient,
    PAYGUARD_ADDRESS,
} from "../blockchain/client";

import payguardAbi from "../blockchain/payguard-abi.json" with {
    type: "json",
};

import {
    getApprovalRequestsForReconciliation,
} from "./approval-requests";

const abi = payguardAbi as Abi;

const approvalEventsAbi = parseAbi([
    "event HumanPaymentRequested(bytes32 indexed invoiceId, address indexed recipient, uint256 amount)",
    "event HumanPaymentApproved(bytes32 indexed invoiceId, address indexed recipient, uint256 amount)",
    "event HumanPaymentRejected(bytes32 indexed invoiceId)",
]);

const CONTRACT_DEPLOYMENT_BLOCK = 4440932n;

async function getApprovalEventHistory(invoiceId: Hex) {
    const [requestEvents, approvedEvents, rejectedEvents] =
        await Promise.all([
            publicClient.getContractEvents({
                address: PAYGUARD_ADDRESS,
                abi: approvalEventsAbi,
                eventName: "HumanPaymentRequested",
                args: { invoiceId },
                fromBlock: CONTRACT_DEPLOYMENT_BLOCK,
                toBlock: "latest",
            }),

            publicClient.getContractEvents({
                address: PAYGUARD_ADDRESS,
                abi: approvalEventsAbi,
                eventName: "HumanPaymentApproved",
                args: { invoiceId },
                fromBlock: CONTRACT_DEPLOYMENT_BLOCK,
                toBlock: "latest",
            }),

            publicClient.getContractEvents({
                address: PAYGUARD_ADDRESS,
                abi: approvalEventsAbi,
                eventName: "HumanPaymentRejected",
                args: { invoiceId },
                fromBlock: CONTRACT_DEPLOYMENT_BLOCK,
                toBlock: "latest",
            }),
        ]);

    return {
        requestEvents,
        approvedEvents,
        rejectedEvents,
    };
}

type ReconciliationResult = {
    invoiceId: number;
    onchainInvoiceId: string;
    localStatus: string;
    transactionHash: string | null;
    blockchainStatus:
    | "pending"
    | "approved"
    | "rejected"
    | "failed"
    | "unknown"
    | "conflict";
    details: string;
    decisionTransactionHash: string | null;
    decisionTimestamp: string | null;
};

export async function inspectApprovalRequests(invoiceId?: number): Promise<
    ReconciliationResult[]
> {
    const requests = getApprovalRequestsForReconciliation().filter(
        (request) => invoiceId === undefined || request.invoice_id === invoiceId,
    );

    const results: ReconciliationResult[] = [];

    for (const request of requests) {
        const invoiceId = request.invoice_id;
        const onchainInvoiceId = request.onchain_invoice_id as Hex;
        const transactionHash = request.tx_hash as Hex | null;

        try {
            // 1. Inspect the original request transaction if we have its hash.
            let receiptStatus: "success" | "reverted" | "unknown" = "unknown";

            if (transactionHash) {
                try {
                    const receipt = await publicClient.getTransactionReceipt({
                        hash: transactionHash,
                    });

                    receiptStatus =
                        receipt.status === "success" ? "success" : "reverted";
                } catch {
                    receiptStatus = "unknown";
                }
            }

            // 2. Read the current on-chain approval state.
            const [
                approvalRequest,
                isPaid,
                isRejected,
            ] = await Promise.all([
                publicClient.readContract({
                    address: PAYGUARD_ADDRESS,
                    abi,
                    functionName: "approvalRequests",
                    args: [onchainInvoiceId],
                }) as Promise<readonly [Address, bigint, boolean]>,

                publicClient.readContract({
                    address: PAYGUARD_ADDRESS,
                    abi,
                    functionName: "paidInvoices",
                    args: [onchainInvoiceId],
                }) as Promise<boolean>,

                publicClient.readContract({
                    address: PAYGUARD_ADDRESS,
                    abi,
                    functionName: "rejectedInvoices",
                    args: [onchainInvoiceId],
                }) as Promise<boolean>,
            ]);

            const [onchainRecipient, onchainAmount, exists] = approvalRequest;

            // 3. Check whether the on-chain request matches our invoice.
            const expectedRecipient = getAddress(request.recipient);
            const actualRecipient = getAddress(onchainRecipient);

            const expectedAmount = parseUnits(request.amount, 6);

            // Retrieve historical approval events.
            const history = await getApprovalEventHistory(onchainInvoiceId);

            const requestEvents = history.requestEvents;
            const approvedEvents = history.approvedEvents;
            const rejectedEvents = history.rejectedEvents;

            // Verify the original request event.
            const matchingRequestEvents = requestEvents.filter((event) => {
                const recipient = event.args.recipient;
                const amount = event.args.amount;

                return (
                    recipient !== undefined &&
                    amount !== undefined &&
                    getAddress(recipient) === expectedRecipient &&
                    amount === expectedAmount
                );
            });

            const matchingApprovedEvents = approvedEvents.filter((event) => {
                const recipient = event.args.recipient;
                const amount = event.args.amount;

                return (
                    recipient !== undefined &&
                    amount !== undefined &&
                    getAddress(recipient) === expectedRecipient &&
                    amount === expectedAmount
                );
            });

            const invoiceMatches =
                expectedRecipient === actualRecipient &&
                expectedAmount === onchainAmount;

            let blockchainStatus: ReconciliationResult["blockchainStatus"];
            let details: string;

            // 4. Determine blockchain status using contract state and event history.

            const hasMatchingRequest = matchingRequestEvents.length === 1;
            const hasMatchingApproval = matchingApprovedEvents.length === 1;
            const hasRejection = history.rejectedEvents.length === 1;

            const matchingRequestEvent = matchingRequestEvents[0];

            const requestHashMatches =
                !transactionHash ||
                (
                    matchingRequestEvent !== undefined &&
                    matchingRequestEvent.transactionHash?.toLowerCase() ===
                    transactionHash.toLowerCase()
                );

            if (
                (isPaid && isRejected) ||
                (exists && (isPaid || isRejected)) ||
                requestEvents.length > 1 ||
                approvedEvents.length > 1 ||
                rejectedEvents.length > 1
            ) {
                blockchainStatus = "conflict";
                details = "Conflicting or duplicate on-chain evidence detected.";

            } else if (
                exists &&
                (!invoiceMatches || !hasMatchingRequest || !requestHashMatches)
            ) {
                blockchainStatus = "conflict";
                details = "Active approval request does not match the verified invoice history.";

            } else if (isPaid) {
                if (
                    !hasMatchingRequest ||
                    !hasMatchingApproval ||
                    !requestHashMatches
                ) {
                    blockchainStatus = "unknown";
                    details =
                        "Payment flag exists, but matching historical approval evidence is incomplete.";
                } else {
                    blockchainStatus = "approved";
                    details =
                        "Payment confirmed by contract state and matching historical events.";
                }

            } else if (isRejected) {
                if (!hasMatchingRequest || !hasRejection || !requestHashMatches) {
                    blockchainStatus = "unknown";
                    details = "Rejection flag exists, but matching historical evidence is incomplete.";
                } else {
                    blockchainStatus = "rejected";
                    details = "Rejection confirmed by contract state and matching historical events.";
                }

            } else if (exists) {
                blockchainStatus = "pending";
                details = "Matching approval request exists on-chain and in historical events.";

            } else if (receiptStatus === "reverted") {
                blockchainStatus = "failed";
                details = "Original approval-request transaction reverted.";

            } else {
                blockchainStatus = "unknown";
                details = "No conclusive approval state or historical event evidence found.";
            }

            const decisionEvent = blockchainStatus === "approved"
                ? matchingApprovedEvents[0]
                : blockchainStatus === "rejected"
                    ? rejectedEvents[0]
                    : undefined;
            let decisionTimestamp: string | null = null;
            if (decisionEvent?.blockNumber !== undefined) {
                try {
                    const block = await publicClient.getBlock({
                        blockNumber: decisionEvent.blockNumber,
                    });
                    decisionTimestamp = new Date(Number(block.timestamp) * 1000).toISOString();
                } catch {
                    // Keep the verified state while allowing the UI to show its stored timestamp.
                }
            }

            results.push({
                invoiceId,
                onchainInvoiceId,
                localStatus: request.status,
                transactionHash,
                decisionTransactionHash:
                    decisionEvent?.transactionHash ?? null,
                decisionTimestamp,
                blockchainStatus,
                details,
            });
        } catch (error) {
            results.push({
                invoiceId,
                onchainInvoiceId,
                localStatus: request.status,
                transactionHash,
                decisionTransactionHash: null,
                decisionTimestamp: null,
                blockchainStatus: "unknown",
                details:
                    error instanceof Error
                        ? error.message
                        : "Unable to inspect blockchain state.",
            });
        }
    }

    return results;
}
