import { describe, expect, test } from "bun:test";
import { scanRecoveryPaymentEvents, type RecoveryPaymentEvent } from "./recovery-event-scan";

const invoiceId = `0x${"a".repeat(64)}`;
const recipient = "0x2222222222222222222222222222222222222222";
const amount = 250_000n;
const matchingEvent: RecoveryPaymentEvent = { invoiceId, recipient, amount };

describe("bounded recovery payment event scan", () => {
  test("reports a timeout as incomplete, never as an empty result", async () => {
    const result = await scanRecoveryPaymentEvents({
      fromBlock: 1n,
      toBlock: 2n,
      invoiceId,
      recipient,
      amount,
      timeoutMs: 5,
      query: () => new Promise<readonly RecoveryPaymentEvent[]>(() => {}),
    });
    expect(result).toEqual({ complete: false, fromBlock: 1n, toBlock: 2n, reason: "timeout" });
  });

  test("reports a failed page as incomplete even when another page is empty", async () => {
    const result = await scanRecoveryPaymentEvents({
      fromBlock: 1n,
      toBlock: 2002n,
      invoiceId,
      recipient,
      amount,
      concurrency: 1,
      query: async (from) => {
        if (from > 1n) throw new Error("RPC unavailable");
        return [];
      },
    });
    expect(result).toEqual({ complete: false, fromBlock: 1n, toBlock: 2002n, reason: "query_failed" });
  });

  test("recognizes exact matching events and treats same-invoice mismatches as conflicts", async () => {
    const result = await scanRecoveryPaymentEvents({
      fromBlock: 10n,
      toBlock: 10n,
      invoiceId,
      recipient,
      amount,
      query: async () => [matchingEvent, { ...matchingEvent, amount: amount + 1n }],
    });
    expect(result.complete).toBe(true);
    if (!result.complete) return;
    expect(result.exactMatches).toEqual([matchingEvent]);
    expect(result.conflictingEvents).toEqual([{ ...matchingEvent, amount: amount + 1n }]);
  });

  test("completes every bounded page before allowing a no-event result", async () => {
    const queried: Array<[bigint, bigint]> = [];
    const result = await scanRecoveryPaymentEvents({
      fromBlock: 0n,
      toBlock: 2002n,
      invoiceId,
      recipient,
      amount,
      concurrency: 3,
      query: async (from, to) => { queried.push([from, to]); return []; },
    });
    expect(queried).toEqual([[0n, 1000n], [1001n, 2001n], [2002n, 2002n]]);
    expect(result).toEqual({ complete: true, fromBlock: 0n, toBlock: 2002n, events: [], exactMatches: [], conflictingEvents: [] });
  });
});
