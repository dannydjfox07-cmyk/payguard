export function isKnownPreBroadcastExecutorRejection(errorMessage: string | null): boolean {
  return errorMessage !== null
    && /the method is currently not implemented:\s*eth_sendTransaction/i.test(errorMessage);
}

export function canRecoverPreBroadcastAttempt(input: {
  invoiceStatus: string;
  policyDecision: string | null;
  executionStatus: string;
  attemptStatus: string | null;
  transactionHash: string | null;
  errorMessage: string | null;
  paidOnChain: boolean;
  matchingPaymentEvent: boolean;
  executorPendingNonce: number;
  executorLatestNonce: number;
}): boolean {
  return input.invoiceStatus === "approved"
    && input.policyDecision === "AUTO_APPROVED"
    && input.executionStatus === "unknown"
    && input.attemptStatus === "unknown"
    && input.transactionHash === null
    && isKnownPreBroadcastExecutorRejection(input.errorMessage)
    && !input.paidOnChain
    && !input.matchingPaymentEvent
    && input.executorPendingNonce === input.executorLatestNonce;
}
