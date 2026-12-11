export interface RecoveryFlight<T> {
  /** Caller-visible result, which may time out before the work settles. */
  response: Promise<T>;
  /** The underlying operation, used to keep the invoice locked until it really settles. */
  settled: Promise<unknown>;
}

export function withRecoveryDeadline<T>(
  work: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
  timeoutError: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(timeoutError());
    }, timeoutMs);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Coalesce same-key work and retain the lock until both timeout response and underlying work settle. */
export function runKeyedRecoveryFlight<K, T>(
  flights: Map<K, Promise<T>>,
  key: K,
  start: () => RecoveryFlight<T>,
): Promise<T> {
  const current = flights.get(key);
  if (current) return current;

  const flight = start();
  flights.set(key, flight.response);
  void Promise.allSettled([flight.response, flight.settled]).then(() => {
    if (flights.get(key) === flight.response) flights.delete(key);
  });
  return flight.response;
}
