export function assertExecutorConfiguration(input: {
  chainId: number;
  expectedChainId: number;
  accountType: string;
  accountAddress: string;
  configuredAddress: string;
  contractExecutor: string;
}) {
  if (input.chainId !== input.expectedChainId) {
    throw new Error(`Executor RPC chain mismatch: expected ${input.expectedChainId}, received ${input.chainId}.`);
  }
  if (input.accountType !== "local") {
    throw new Error("Executor wallet must use a locally derived signing account.");
  }
  const expected = input.accountAddress.toLowerCase();
  if (expected !== input.configuredAddress.toLowerCase()) {
    throw new Error("Executor wallet client account does not match the configured executor address.");
  }
  if (expected !== input.contractExecutor.toLowerCase()) {
    throw new Error("Configured executor account does not match the PayGuard contract executor.");
  }
}

export function requireLocalExecutorAccount<T extends { type: string; address: string }>(account: T | string | undefined): T {
  if (!account || typeof account === "string" || account.type !== "local") {
    throw new Error("Executor wallet must use a locally derived signing account.");
  }
  return account;
}
