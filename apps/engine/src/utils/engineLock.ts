let engineQueue: Promise<unknown> = Promise.resolve();

// serializes stream commands, liquidations, and funding so only one task mutates RAM state at a time bro
export function withEngineLock<T>(fn: () => Promise<T>): Promise<T> {
  // the queue here currenlty points to an resloved promise 
  const result = engineQueue.then(fn, fn);
  // Keep the queue alive if a task throws so subsequent tasks are never blocked.
  engineQueue = result.catch(() => {});
  return result;
}
