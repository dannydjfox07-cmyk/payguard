import { publicClient, EXECUTOR_ADDRESS, PAYGUARD_ADDRESS, TUSD8_ADDRESS } from "./client";

import payguardAbi from "./payguard-abi.json" with {
  type: "json",
};

import type { Abi, Address } from "viem";

const abi = payguardAbi as Abi;

async function main() {
  console.log("\n========== PAYGUARD VIEM CONNECTION TEST ==========\n");

  // 1. Verify network
  const chainId = await publicClient.getChainId();

  console.log("Chain ID:", chainId);

  if (chainId !== 44005) {
    throw new Error("Connected to the wrong network!");
  }

  // 2. Verify executor wallet
  const executorBalance = await publicClient.getBalance({
    address: EXECUTOR_ADDRESS,
  });

  console.log("Executor:", EXECUTOR_ADDRESS);
  console.log("Executor native balance:", executorBalance.toString());

  // 3. Verify deployed contract
  const contractCode = await publicClient.getCode({
    address: PAYGUARD_ADDRESS,
  });

  if (!contractCode || contractCode === "0x") {
    throw new Error("PayGuard contract not found!");
  }

  console.log("PayGuard contract:", PAYGUARD_ADDRESS);
  console.log("Contract deployed:", true);

  // 4. Read contract configuration
  const [owner, executor, paymentToken, vaultBalance, autonomousSpent] =
    await Promise.all([
      publicClient.readContract({
        address: PAYGUARD_ADDRESS,
        abi,
        functionName: "owner",
      }),

      publicClient.readContract({
        address: PAYGUARD_ADDRESS,
        abi,
        functionName: "executor",
      }),

      publicClient.readContract({
        address: PAYGUARD_ADDRESS,
        abi,
        functionName: "paymentToken",
      }),

      publicClient.readContract({
        address: PAYGUARD_ADDRESS,
        abi,
        functionName: "vaultBalance",
      }),

      publicClient.readContract({
        address: PAYGUARD_ADDRESS,
        abi,
        functionName: "autonomousSpentRolling",
      }),
    ]) as [Address, Address, Address, bigint, bigint];

  console.log("\n========== CONTRACT CONFIGURATION ==========\n");

  console.log("Owner:", owner);
  console.log("Configured executor:", executor);
  console.log("Payment token:", paymentToken);

  console.log("Vault balance (raw):", vaultBalance.toString());
  console.log("Autonomous spending (raw):", autonomousSpent.toString());

  // 5. Verify configuration
  if (executor.toLowerCase() !== EXECUTOR_ADDRESS.toLowerCase()) {
    throw new Error("Executor wallet does not match contract configuration!");
  }

  if (paymentToken.toLowerCase() !== TUSD8_ADDRESS.toLowerCase()) {
    throw new Error("Payment token does not match expected tUSD8!");
  }

  console.log("\nAll connection checks passed!");
}

main().catch((error) => {
  console.error("\nConnection test failed:", error);
  process.exitCode = 1;
});
