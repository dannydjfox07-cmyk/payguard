import { getInvoiceById } from "../invoice/invoice-records";
import { generateInvoiceId } from "../blockchain/invoice-id";
import { assertExecutorConfiguration } from "../blockchain/executor-configuration";
import { createPublicClient, getAddress, http, keccak256, parseAbi, parseUnits, stringToHex, type Address } from "viem";
import { EXECUTOR_ADDRESS, PAYGUARD_ADDRESS, executorWalletClient, qdayChain } from "../blockchain/client";
import payguardAbi from "../blockchain/payguard-abi.json" with { type: "json" };
import { getPaymentAttemptByInvoiceId, consumeRetryAuthorization, retryAuthorizationDigest } from "./payment-attempts";
import { persistPreBroadcastRecovery } from "./attempt-recovery-store";
import { canRecoverPreBroadcastAttempt } from "./attempt-recovery-state";
import { attemptRecoveryAuthorizationMessage, verifyAttemptRecoveryAuthorization, type AttemptRecoveryAuthorizationFields } from "./attempt-recovery-authorization";
import { scanRecoveryPaymentEvents } from "./recovery-event-scan";
import { createConservativeRecoveryWindow } from "./recovery-block-window";
import { runKeyedRecoveryFlight, withRecoveryDeadline } from "./recovery-single-flight";

const abi = payguardAbi as never;
const paymentEvent = parseAbi(["event AutonomousPaymentExecuted(bytes32 indexed invoiceId, address indexed recipient, uint256 amount)"])[0]!;
const CONTRACT_DEPLOYMENT_BLOCK = 4440932n;
const MAX_RECOVERY_EVENT_SCAN_BLOCKS = 25_000n;
const RECOVERY_HTTP_TIMEOUT_MS = 2_500;
const RECOVERY_REQUEST_DEADLINE_MS = 8_000;
const RECOVERY_CODE = "RPC_METHOD_NOT_IMPLEMENTED_BEFORE_BROADCAST";
const recoveryRpcUrl = qdayChain.rpcUrls.default.http[0];
if (!recoveryRpcUrl) throw new Error("QDay RPC URL is not configured.");
const recoveryFlights = new Map<number, Promise<RecoveryChallenge>>();

interface RecoveryChallenge {
  fields: AttemptRecoveryAuthorizationFields;
  message: string;
  owner: Address;
  evidence: {
    chainId: number;
    contractAddress: Address;
    executorAddress: Address;
    paidOnChain: boolean;
    eventScanComplete: boolean;
    matchingPaymentEvents: number;
    conflictingInvoiceEvents: number;
    executorNonce: number;
    headBlock: string;
    eventSearchFromBlock: string;
    eventSearchToBlock: string;
  };
}

function makeRecoveryClient(signal: AbortSignal) {
  return createPublicClient({
    chain: qdayChain,
    // Disable Viem retries here: the recovery request has its own fixed deadline,
    // and hidden per-call retries can outlive it before the scan is complete.
    transport: http(recoveryRpcUrl, {
      timeout: RECOVERY_HTTP_TIMEOUT_MS,
      retryCount: 0,
      fetchOptions: { signal },
    }),
  });
}

function recoveryLog(invoiceId: number, stage: string, startedAt: number, outcome: "ok" | "error" | "timeout", error?: unknown) {
  const details: Record<string, string> = {};
  if (error instanceof RecoveryCheckError) {
    details.code = error.code;
    details.errorType = error.name;
  } else if (error instanceof Error) {
    details.errorType = error.name;
    details.error = error.message.replace(/https?:\/\/[^\s]+/gi, "[rpc-url]").replace(/0x[0-9a-fA-F]{64,}/g, "[redacted]").slice(0, 240);
  }
  const entry = { event: "payguard_recovery_stage", invoiceId, stage, durationMs: Math.round(performance.now() - startedAt), outcome, ...details };
  if (outcome === "ok") console.info(JSON.stringify(entry));
  else console.warn(JSON.stringify(entry));
}

async function timedRecoveryStage<T>(invoiceId: number, stage: string, operation: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  try {
    const result = await operation();
    recoveryLog(invoiceId, stage, startedAt, "ok");
    return result;
  } catch (error) {
    recoveryLog(invoiceId, stage, startedAt, "error", error);
    throw error;
  }
}

async function settleAll<T extends readonly unknown[]>(operations: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const results = await Promise.allSettled(operations);
  const failure = results.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
  return results.map((result) => (result as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

type RecoveryContext = {
  invoiceId: number;
  attemptId: number;
  attemptUpdatedAt: string;
  onchainInvoiceId: `0x${string}`;
  recipient: Address;
  amountRaw: string;
  errorHash: `0x${string}`;
  executorNonce: number;
  headBlock: bigint;
  eventFromBlock: bigint;
  eventToBlock: bigint;
  owner: Address;
};

export class RecoveryCheckError extends Error {
  constructor(
    readonly eligibility: "ineligible" | "unresolved",
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RecoveryCheckError";
  }
}

function recoveryError(code = "attempt_not_recoverable", message = "This attempt does not meet the strict pre-broadcast recovery requirements."): RecoveryCheckError {
  return new RecoveryCheckError("ineligible", code, message);
}

function unresolvedError(code: string, message = "QDay recovery evidence could not be completely verified; payment status remains unresolved."): RecoveryCheckError {
  return new RecoveryCheckError("unresolved", code, message);
}

async function scanAttemptEvents(input: {
  client: ReturnType<typeof makeRecoveryClient>;
  attemptUpdatedAt: string;
  invoiceId: `0x${string}`;
  recipient: Address;
  amount: bigint;
  headBlock: bigint;
  invoiceDatabaseId: number;
}) {
  const parsedTimestamp = new Date(`${input.attemptUpdatedAt.replace(" ", "T")}Z`).getTime();
  if (!Number.isFinite(parsedTimestamp) || parsedTimestamp <= 0) {
    throw unresolvedError("invalid_attempt_timestamp");
  }
  const targetTimestamp = BigInt(Math.floor(parsedTimestamp / 1000));
  const coverage = await timedRecoveryStage(input.invoiceDatabaseId, "block_coverage", async () => {
    const candidateFrom = input.headBlock - MAX_RECOVERY_EVENT_SCAN_BLOCKS + 1n > CONTRACT_DEPLOYMENT_BLOCK
      ? input.headBlock - MAX_RECOVERY_EVENT_SCAN_BLOCKS + 1n
      : CONTRACT_DEPLOYMENT_BLOCK;
    const [earliest, observedHead] = await settleAll([
      input.client.getBlock({ blockNumber: candidateFrom }),
      input.client.getBlock({ blockNumber: input.headBlock }),
    ]);
    const result = createConservativeRecoveryWindow({
      headBlock: input.headBlock,
      deploymentBlock: CONTRACT_DEPLOYMENT_BLOCK,
      maxBlocks: MAX_RECOVERY_EVENT_SCAN_BLOCKS,
      attemptTimestamp: targetTimestamp,
      earliestBlockTimestamp: earliest.timestamp,
      observedHeadTimestamp: observedHead.timestamp,
    });
    if (!result.complete) {
      const code = result.reason === "window_exceeds_cap" ? "event_scan_range_exceeded" : "event_scan_coverage_incomplete";
      throw unresolvedError(code, "The bounded block window cannot prove complete coverage from the attempt through the observed chain head.");
    }
    return result.window;
  });

  const scan = await timedRecoveryStage(input.invoiceDatabaseId, "event_scanning", async () => {
    const result = await scanRecoveryPaymentEvents({
      fromBlock: coverage.fromBlock,
      toBlock: coverage.toBlock,
      invoiceId: input.invoiceId,
      recipient: input.recipient,
      amount: input.amount,
      maxBlockDifference: 1000n,
      concurrency: 8,
      // The per-request abortable transport and overall deadline bound this scan.
      timeoutMs: 0,
      query: async (fromBlock, toBlock) => {
        const pageStartedAt = performance.now();
        try {
          const logs = await input.client.getContractEvents({
            address: PAYGUARD_ADDRESS,
            abi: [paymentEvent],
            eventName: "AutonomousPaymentExecuted",
            args: { invoiceId: input.invoiceId },
            fromBlock,
            toBlock,
          }) as unknown as Array<{ args?: { invoiceId?: `0x${string}`; recipient?: Address; amount?: bigint } }>;
          const decoded = logs.map((log) => {
            const args = log.args;
            if (!args?.invoiceId || !args.recipient || typeof args.amount !== "bigint") {
              throw new Error("A payment event did not decode all required fields.");
            }
            return { invoiceId: args.invoiceId, recipient: args.recipient, amount: args.amount };
          });
          recoveryLog(input.invoiceDatabaseId, "event_scan_rpc_page", pageStartedAt, "ok");
          return decoded;
        } catch (error) {
          recoveryLog(input.invoiceDatabaseId, "event_scan_rpc_page", pageStartedAt, "error", error);
          throw error;
        }
      },
    });
    if (!result.complete) {
      throw unresolvedError(`event_scan_${result.reason}`, "The indexed payment-event scan was incomplete; recovery remains unresolved.");
    }
    return result;
  });
  return scan;
}

async function loadProvenRecoveryContext(invoiceId: number, client: ReturnType<typeof makeRecoveryClient>): Promise<RecoveryContext> {
  const invoice = getInvoiceById(invoiceId);
  const attempt = getPaymentAttemptByInvoiceId(invoiceId);
  if (!invoice || !attempt || attempt.id === undefined || !attempt.error_message) throw recoveryError();
  const onchainInvoiceId = generateInvoiceId(invoice.supplier, invoice.invoice_number);
  if (attempt.onchain_invoice_id.toLowerCase() !== onchainInvoiceId.toLowerCase()) throw recoveryError();
  const amountRaw = parseUnits(invoice.amount, 6).toString();
  if (!canRecoverPreBroadcastAttempt({
    invoiceStatus: invoice.status,
    policyDecision: invoice.policy_decision,
    executionStatus: invoice.execution_status,
    attemptStatus: attempt.status,
    transactionHash: attempt.tx_hash,
    errorMessage: attempt.error_message,
    paidOnChain: false,
    matchingPaymentEvent: false,
    executorPendingNonce: 0,
    executorLatestNonce: 0,
  })) throw recoveryError();

  let chainId: number;
  let contractOwner: Address;
  let contractExecutor: Address;
  let headBlock: bigint;
  let latestNonce: number;
  let pendingNonce: number;
  let paid: boolean;
  try {
    [chainId, [contractOwner, contractExecutor], headBlock, [latestNonce, pendingNonce], paid] = await settleAll([
      timedRecoveryStage(invoiceId, "chain_id_read", () => client.getChainId()),
      timedRecoveryStage(invoiceId, "owner_executor_checks", async () => settleAll([
        client.readContract({ address: PAYGUARD_ADDRESS, abi, functionName: "owner" }) as Promise<Address>,
        client.readContract({ address: PAYGUARD_ADDRESS, abi, functionName: "executor" }) as Promise<Address>,
      ])),
      timedRecoveryStage(invoiceId, "block_coverage_head", () => client.getBlockNumber()),
      timedRecoveryStage(invoiceId, "nonce_reads", async () => settleAll([
        client.getTransactionCount({ address: EXECUTOR_ADDRESS, blockTag: "latest" }),
        client.getTransactionCount({ address: EXECUTOR_ADDRESS, blockTag: "pending" }),
      ])),
      timedRecoveryStage(invoiceId, "paid_status", () => client.readContract({ address: PAYGUARD_ADDRESS, abi, functionName: "paidInvoices", args: [onchainInvoiceId] }) as Promise<boolean>),
    ] as const);
  } catch {
    throw unresolvedError("chain_read_failed", "Could not completely read current QDay owner, executor, paid flag, and nonce evidence.");
  }
  await timedRecoveryStage(invoiceId, "chain_validation", async () => {
    if (chainId !== qdayChain.id) throw unresolvedError("chain_id_mismatch", "The recovery RPC is connected to a different chain.");
    return true;
  });
  const signer = executorWalletClient.account;
  if (!signer || typeof signer === "string") throw unresolvedError("executor_signer_unavailable", "The configured executor signer could not be verified.");
  try {
    await timedRecoveryStage(invoiceId, "owner_executor_validation", async () => {
      assertExecutorConfiguration({
        chainId,
        expectedChainId: qdayChain.id,
        accountType: signer.type,
        accountAddress: signer.address,
        configuredAddress: EXECUTOR_ADDRESS,
        contractExecutor,
      });
      return true;
    });
  } catch {
    throw unresolvedError("executor_configuration_mismatch", "The configured network or executor does not match the deployed PayGuard contract.");
  }
  if (paid) throw recoveryError("payment_already_recorded", "The contract reports this invoice as paid; recovery is unavailable.");
  await timedRecoveryStage(invoiceId, "nonce_validation", async () => {
    if (pendingNonce !== latestNonce) throw unresolvedError("executor_nonce_pending", "The executor has pending nonce activity; transaction outcome remains unresolved.");
    return true;
  });

  const eventScan = await scanAttemptEvents({
    client,
    attemptUpdatedAt: attempt.updated_at,
    invoiceId: onchainInvoiceId,
    recipient: getAddress(invoice.recipient),
    amount: BigInt(amountRaw),
    headBlock,
    invoiceDatabaseId: invoiceId,
  });
  if (eventScan.exactMatches.length > 0) {
    throw recoveryError("matching_payment_event", "A matching on-chain payment event exists; recovery is unavailable.");
  }
  if (eventScan.conflictingEvents.length > 0) {
    throw recoveryError("conflicting_payment_event", "An event for this on-chain invoice ID has different payment details; manual reconciliation is required.");
  }
  if (!canRecoverPreBroadcastAttempt({
    invoiceStatus: invoice.status,
    policyDecision: invoice.policy_decision,
    executionStatus: invoice.execution_status,
    attemptStatus: attempt.status,
    transactionHash: attempt.tx_hash,
    errorMessage: attempt.error_message,
    paidOnChain: paid,
    matchingPaymentEvent: eventScan.events.length > 0,
    executorPendingNonce: pendingNonce,
    executorLatestNonce: latestNonce,
  })) throw recoveryError();
  return {
    invoiceId,
    attemptId: attempt.id,
    attemptUpdatedAt: attempt.updated_at,
    onchainInvoiceId,
    recipient: getAddress(invoice.recipient),
    amountRaw,
    errorHash: keccak256(stringToHex(attempt.error_message)),
    executorNonce: latestNonce,
    headBlock,
    eventFromBlock: eventScan.fromBlock,
    eventToBlock: eventScan.toBlock,
    owner: contractOwner,
  };
}

function expectedFields(context: RecoveryContext) {
  return {
    chainId: qdayChain.id,
    contractAddress: PAYGUARD_ADDRESS,
    invoiceId: context.invoiceId,
    attemptId: context.attemptId,
    onchainInvoiceId: context.onchainInvoiceId,
    recipient: context.recipient,
    amountRaw: context.amountRaw,
    attemptUpdatedAt: context.attemptUpdatedAt,
    errorHash: context.errorHash,
  };
}

export function createPreBroadcastRecoveryChallenge(invoiceId: number): Promise<RecoveryChallenge> {
  if (recoveryFlights.has(invoiceId)) console.info(JSON.stringify({ event: "payguard_recovery_stage", invoiceId, stage: "single_flight_join", outcome: "ok" }));
  return runKeyedRecoveryFlight(recoveryFlights, invoiceId, () => {
    const startedAt = performance.now();
    const controller = new AbortController();
    const client = makeRecoveryClient(controller.signal);
    const contextWork = loadProvenRecoveryContext(invoiceId, client);
    const response = withRecoveryDeadline(contextWork, RECOVERY_REQUEST_DEADLINE_MS, () => {
      controller.abort();
      recoveryLog(invoiceId, "overall_deadline", startedAt, "timeout", new RecoveryCheckError("unresolved", "recovery_check_timeout", "QDay recovery checks did not finish in time; payment status remains unresolved."));
    }, () => new RecoveryCheckError("unresolved", "recovery_check_timeout", "QDay recovery checks did not finish in time; payment status remains unresolved.")).then((context) => {
  const nonceBytes = crypto.getRandomValues(new Uint8Array(32));
  const nonce = `0x${Array.from(nonceBytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const fields: AttemptRecoveryAuthorizationFields = {
    ...expectedFields(context),
    expiresAt: Date.now() + 5 * 60 * 1000,
    nonce,
  };
    return {
    fields,
    message: attemptRecoveryAuthorizationMessage(fields),
    owner: context.owner,
    evidence: {
      chainId: qdayChain.id,
      contractAddress: PAYGUARD_ADDRESS,
      executorAddress: EXECUTOR_ADDRESS,
      paidOnChain: false,
      eventScanComplete: true,
      matchingPaymentEvents: 0,
      conflictingInvoiceEvents: 0,
      executorNonce: context.executorNonce,
      headBlock: context.headBlock.toString(),
      eventSearchFromBlock: context.eventFromBlock.toString(),
      eventSearchToBlock: context.eventToBlock.toString(),
    },
    } satisfies RecoveryChallenge;
    });
    const loggedResponse = response.then((challenge) => {
      recoveryLog(invoiceId, "total_recovery_duration", startedAt, "ok");
      return challenge;
    }, (error: unknown) => {
      recoveryLog(invoiceId, "total_recovery_duration", startedAt, error instanceof RecoveryCheckError && error.code === "recovery_check_timeout" ? "timeout" : "error", error);
      throw error;
    });
    return { response: loggedResponse, settled: contextWork };
  });
}

export async function authorizePreBroadcastRecovery(input: {
  invoiceId: number;
  address: string;
  signature: string;
  fields: AttemptRecoveryAuthorizationFields;
  verify: (address: Address, message: string, signature: `0x${string}`) => Promise<boolean>;
}) {
  const startedAt = performance.now();
  const controller = new AbortController();
  const context = await withRecoveryDeadline(
    loadProvenRecoveryContext(input.invoiceId, makeRecoveryClient(controller.signal)),
    RECOVERY_REQUEST_DEADLINE_MS,
    () => {
      controller.abort();
      recoveryLog(input.invoiceId, "overall_deadline", startedAt, "timeout", new RecoveryCheckError("unresolved", "recovery_check_timeout", "Recovery verification exceeded its deadline."));
    },
    () => new RecoveryCheckError("unresolved", "recovery_check_timeout", "Recovery verification exceeded its deadline."),
  );
  const expected = expectedFields(context);
  if (!(await verifyAttemptRecoveryAuthorization({
    fields: input.fields,
    expected,
    address: input.address,
    owner: context.owner,
    signature: input.signature,
    verify: input.verify,
  }))) throw new Error("Only the current PayGuard owner can authorize this recovery.");
  if (!(await consumeRetryAuthorization(input.signature, input.fields.nonce))) {
    throw new Error("This recovery authorization has already been used.");
  }
  const signatureHash = await retryAuthorizationDigest(input.signature);
  const audit = persistPreBroadcastRecovery({
    invoiceId: input.invoiceId,
    paymentAttemptId: context.attemptId,
    attemptUpdatedAt: context.attemptUpdatedAt,
    errorHash: context.errorHash,
    recoveryCode: RECOVERY_CODE,
    authorizedBy: input.address,
    authorizationSignatureHash: signatureHash,
    nonce: input.fields.nonce,
    chainId: qdayChain.id,
    contractAddress: PAYGUARD_ADDRESS,
    onchainInvoiceId: context.onchainInvoiceId,
    recipient: context.recipient,
    amountRaw: context.amountRaw,
    executorNonce: context.executorNonce,
    headBlock: context.headBlock.toString(),
    eventFromBlock: context.eventFromBlock.toString(),
    eventToBlock: context.eventToBlock.toString(),
    evidenceSummary: "Contract paid flag false; no matching invoice payment event in the attempt-time window; executor pending nonce equals latest nonce.",
  });
  return { recovered: true, auditId: Number((audit as { id: number }).id), status: "awaiting_funds", retryStarted: false };
}
