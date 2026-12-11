export interface RecoveryPaymentEvent {
  invoiceId: string;
  recipient: string;
  amount: bigint;
}

export interface PaymentEventScanInput {
  fromBlock: bigint;
  toBlock: bigint;
  invoiceId: string;
  recipient: string;
  amount: bigint;
  maxBlockDifference?: bigint;
  concurrency?: number;
  timeoutMs?: number;
  onTimeout?: () => void;
  query: (fromBlock: bigint, toBlock: bigint) => Promise<readonly RecoveryPaymentEvent[]>;
}

export type PaymentEventScanResult =
  | {
      complete: true;
      fromBlock: bigint;
      toBlock: bigint;
      events: readonly RecoveryPaymentEvent[];
      exactMatches: readonly RecoveryPaymentEvent[];
      conflictingEvents: readonly RecoveryPaymentEvent[];
    }
  | {
      complete: false;
      fromBlock: bigint;
      toBlock: bigint;
      reason: "invalid_range" | "timeout" | "query_failed" | "invalid_event";
    };

const RPC_MAX_BLOCK_DIFFERENCE = 1000n;
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_TIMEOUT_MS = 6_500;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error("event_scan_timeout"));
    }, timeoutMs);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function eventMatches(
  event: RecoveryPaymentEvent,
  expected: { invoiceId: string; recipient: string; amount: bigint },
): boolean {
  return event.invoiceId.toLowerCase() === expected.invoiceId.toLowerCase()
    && event.recipient.toLowerCase() === expected.recipient.toLowerCase()
    && event.amount === expected.amount;
}

export async function scanRecoveryPaymentEvents(input: PaymentEventScanInput): Promise<PaymentEventScanResult> {
  const { fromBlock, toBlock } = input;
  const maxBlockDifference = input.maxBlockDifference ?? RPC_MAX_BLOCK_DIFFERENCE;
  if (fromBlock < 0n || toBlock < fromBlock || maxBlockDifference < 0n) {
    return { complete: false, fromBlock, toBlock, reason: "invalid_range" };
  }

  const ranges: Array<[bigint, bigint]> = [];
  for (let start = fromBlock; start <= toBlock; start += maxBlockDifference + 1n) {
    const end = start + maxBlockDifference < toBlock ? start + maxBlockDifference : toBlock;
    ranges.push([start, end]);
  }

  const pageResults: RecoveryPaymentEvent[][] = [];
  const concurrency = Math.max(1, Math.min(input.concurrency ?? DEFAULT_CONCURRENCY, 32));
  const scan = async () => {
    for (let offset = 0; offset < ranges.length; offset += concurrency) {
      const batch = ranges.slice(offset, offset + concurrency);
      const pages = await Promise.allSettled(batch.map(([from, to]) => input.query(from, to)));
      const failedPage = pages.find((page) => page.status === "rejected");
      if (failedPage?.status === "rejected") throw failedPage.reason;
      pageResults.push(...pages.flatMap((page) => page.status === "fulfilled" ? [[...page.value]] : []));
    }
  };

  try {
    if (input.timeoutMs === 0) await scan();
    else await withTimeout(scan(), input.timeoutMs ?? DEFAULT_TIMEOUT_MS, input.onTimeout);
  } catch (error) {
    return {
      complete: false,
      fromBlock,
      toBlock,
      reason: error instanceof Error && error.message === "event_scan_timeout" ? "timeout" : "query_failed",
    };
  }

  const events = pageResults.flat();
  if (events.some((event) => !event || typeof event.invoiceId !== "string" || typeof event.recipient !== "string" || typeof event.amount !== "bigint")) {
    return { complete: false, fromBlock, toBlock, reason: "invalid_event" };
  }
  if (events.some((event) => event.invoiceId.toLowerCase() !== input.invoiceId.toLowerCase())) {
    return { complete: false, fromBlock, toBlock, reason: "invalid_event" };
  }
  const exactMatches = events.filter((event) => eventMatches(event, input));
  const conflictingEvents = events.filter((event) => !eventMatches(event, input));
  return { complete: true, fromBlock, toBlock, events, exactMatches, conflictingEvents };
}
