import { formatUnits, type Abi } from "viem";

import {
  publicClient,
  PAYGUARD_ADDRESS,
} from "./client";

import payguardAbi from "./payguard-abi.json" with {
  type: "json",
};

const abi = payguardAbi as Abi;

export async function getAutonomousSpending() {
  const spending = await publicClient.readContract({
    address: PAYGUARD_ADDRESS,
    abi,
    functionName: "autonomousSpentRolling",
  }) as bigint;

  return {
    raw: spending,
    formatted: formatUnits(spending, 6),
  };
}
