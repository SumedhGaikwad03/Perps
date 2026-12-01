// this lock makes sure stream orders, liqudation sweeps, and funding rate never clash mid-await bro
// only one operation touches positions and balances in memory at a time
let engineQueue: Promise<void> = Promise.resolve();

export async function withEngineLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const next = new Promise<void>((res) => {
    release = res;
  });

  const prev = engineQueue;
  engineQueue = prev.then(
    () => next,
    () => next,
  );

  await prev;

  try {
    return await fn();
  } finally {
    release();
  }
}
