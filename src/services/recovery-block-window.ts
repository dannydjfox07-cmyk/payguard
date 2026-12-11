export interface RecoveryBlockWindow {
  fromBlock: bigint;
  toBlock: bigint;
}

export type RecoveryBlockWindowResult =
  | { complete: true; window: RecoveryBlockWindow }
  | { complete: false; reason: "invalid_head" | "window_exceeds_cap" | "coverage_incomplete" };

export function planConservativeRecoveryWindow(input: {
  headBlock: bigint;
  deploymentBlock: bigint;
  maxBlocks: bigint;
}): { complete: true; window: RecoveryBlockWindow } | { complete: false; reason: "invalid_head" } {
  const { headBlock, deploymentBlock, maxBlocks } = input;
  if (headBlock < deploymentBlock || maxBlocks <= 0n) return { complete: false, reason: "invalid_head" };
  const candidateStart = headBlock - maxBlocks + 1n;
  const fromBlock = candidateStart > deploymentBlock ? candidateStart : deploymentBlock;
  const window = { fromBlock, toBlock: headBlock };
  if (window.toBlock < window.fromBlock || window.toBlock - window.fromBlock + 1n > maxBlocks) {
    return { complete: false, reason: "invalid_head" };
  }
  return { complete: true, window };
}

/** Build a conservative recent window, then require timestamp proof before scanning it. */
export function createConservativeRecoveryWindow(input: {
  headBlock: bigint;
  deploymentBlock: bigint;
  maxBlocks: bigint;
  attemptTimestamp: bigint;
  earliestBlockTimestamp: bigint;
  observedHeadTimestamp: bigint;
}): RecoveryBlockWindowResult {
  const { headBlock, deploymentBlock, maxBlocks, attemptTimestamp, earliestBlockTimestamp, observedHeadTimestamp } = input;
  if (attemptTimestamp <= 0n) return { complete: false, reason: "invalid_head" };
  const planned = planConservativeRecoveryWindow({ headBlock, deploymentBlock, maxBlocks });
  if (!planned.complete) return planned;
  const { window } = planned;
  const candidateStart = headBlock - maxBlocks + 1n;
  const limitedByCap = candidateStart > deploymentBlock;

  // A complete scan must begin no later than the attempt and reach the exact observed head.
  if (earliestBlockTimestamp > attemptTimestamp && limitedByCap) {
    return { complete: false, reason: "window_exceeds_cap" };
  }
  if (earliestBlockTimestamp > attemptTimestamp || observedHeadTimestamp < attemptTimestamp) {
    return { complete: false, reason: "coverage_incomplete" };
  }
  return { complete: true, window };
}
