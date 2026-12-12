let engineQueue: Promise<unknown> = Promise.resolve();

/**
 * Serializes async engine operations (stream commands, liquidations, funding)
 * so only one task mutates in-memory positions and balances at a time.
 */
export function withEngineLock<T>(fn: () => Promise<T>): Promise<T> {
  // the queue here currenlty points to an resloved promise 
  const result = engineQueue.then(fn, fn);
  // Keep the queue alive if a task throws so subsequent tasks are never blocked.
  engineQueue = result.catch(() => {});
  return result;
}
