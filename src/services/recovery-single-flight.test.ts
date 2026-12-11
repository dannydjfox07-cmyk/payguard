import { describe, expect, test } from "bun:test";
import { runKeyedRecoveryFlight, withRecoveryDeadline } from "./recovery-single-flight";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("recovery single-flight protection", () => {
  test("concurrent requests for the same invoice share one scan", async () => {
    const flights = new Map<number, Promise<string>>();
    const work = deferred<string>();
    let starts = 0;
    const start = () => { starts++; return { response: work.promise, settled: work.promise }; };
    const a = runKeyedRecoveryFlight(flights, 26, start);
    const b = runKeyedRecoveryFlight(flights, 26, start);
    expect(a).toBe(b);
    expect(starts).toBe(1);
    work.resolve("challenge");
    await expect(a).resolves.toBe("challenge");
    await Promise.resolve();
    expect(flights.has(26)).toBe(false);
  });

  test("failed work clears the invoice flight", async () => {
    const flights = new Map<number, Promise<string>>();
    const failure = Promise.reject(new Error("RPC read failed"));
    const failed = runKeyedRecoveryFlight(flights, 26, () => ({ response: failure, settled: failure }));
    await expect(failed).rejects.toThrow("RPC read failed");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(flights.has(26)).toBe(false);
    const next = Promise.resolve("new scan");
    await expect(runKeyedRecoveryFlight(flights, 26, () => ({ response: next, settled: next }))).resolves.toBe("new scan");
  });

  test("a timed-out request stays single-flight until its underlying work settles, then a new request can run", async () => {
    const flights = new Map<number, Promise<string>>();
    const work = deferred<string>();
    let starts = 0;
    const start = () => {
      starts++;
      const response = new Promise<string>((_resolve, reject) => setTimeout(() => reject(new Error("recovery_check_timeout")), 5));
      return { response, settled: work.promise };
    };
    const first = runKeyedRecoveryFlight(flights, 26, start);
    await expect(first).rejects.toThrow("recovery_check_timeout");
    const duplicate = runKeyedRecoveryFlight(flights, 26, start);
    expect(duplicate).toBe(first);
    expect(starts).toBe(1);
    work.resolve("late read result");
    await Promise.resolve();
    await Promise.resolve();
    const next = runKeyedRecoveryFlight(flights, 26, () => {
      starts++;
      const settled = Promise.resolve("fresh read");
      return { response: settled, settled };
    });
    await expect(next).resolves.toBe("fresh read");
    expect(starts).toBe(2);
  });

  test("late completion after expiry cannot create a challenge", async () => {
    const flights = new Map<number, Promise<string>>();
    const work = deferred<string>();
    let challenges = 0;
    const expired = withRecoveryDeadline(work.promise, 5, () => {}, () => new Error("expired"));
    const result = runKeyedRecoveryFlight(flights, 26, () => ({
      response: expired.then((value) => { challenges++; return value; }),
      settled: work.promise,
    }));
    await expect(result).rejects.toThrow("expired");
    work.resolve("late context");
    await Promise.resolve();
    await Promise.resolve();
    expect(challenges).toBe(0);
  });
});
