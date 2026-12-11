import { describe, expect, test } from "bun:test";
import { createConservativeRecoveryWindow } from "./recovery-block-window";

describe("conservative recovery block window", () => {
  const common = { headBlock: 5_379_758n, deploymentBlock: 4_440_932n, maxBlocks: 25_000n, attemptTimestamp: 1_796_923_734n };

  test("accepts a bounded window with timestamp coverage through the observed head", () => {
    expect(createConservativeRecoveryWindow({ ...common, earliestBlockTimestamp: common.attemptTimestamp - 1n, observedHeadTimestamp: common.attemptTimestamp + 100n })).toEqual({
      complete: true,
      window: { fromBlock: 5_354_759n, toBlock: 5_379_758n },
    });
  });

  test("returns incomplete when the earliest block is after the attempt or the head predates it", () => {
    expect(createConservativeRecoveryWindow({ ...common, earliestBlockTimestamp: common.attemptTimestamp + 1n, observedHeadTimestamp: common.attemptTimestamp + 100n })).toEqual({ complete: false, reason: "window_exceeds_cap" });
    expect(createConservativeRecoveryWindow({ ...common, earliestBlockTimestamp: common.attemptTimestamp - 1n, observedHeadTimestamp: common.attemptTimestamp - 1n })).toEqual({ complete: false, reason: "coverage_incomplete" });
  });

  test("caps the scan window and returns unresolved when the attempt predates that cap", () => {
    expect(createConservativeRecoveryWindow({ ...common, headBlock: 30_000n, deploymentBlock: 0n, maxBlocks: 25_000n, earliestBlockTimestamp: 10n, observedHeadTimestamp: 100n, attemptTimestamp: 1n })).toEqual({ complete: false, reason: "window_exceeds_cap" });
    expect(createConservativeRecoveryWindow({ ...common, headBlock: 30_000n, deploymentBlock: 0n, maxBlocks: 25_000n, earliestBlockTimestamp: 1n, observedHeadTimestamp: 10n, attemptTimestamp: 5n })).toEqual({ complete: true, window: { fromBlock: 5_001n, toBlock: 30_000n } });
    expect(createConservativeRecoveryWindow({ ...common, headBlock: -1n, earliestBlockTimestamp: 0n, observedHeadTimestamp: 0n })).toEqual({ complete: false, reason: "invalid_head" });
  });
});
