// this lock makes sure stream orders, liqudation sweeps, and funding rate never clash mid-await bro
// only one operation touches positions and balances in memory at a time


// this life is confusing to me 
// the starting point for this lock is the fact that this is already resolved 
let engineQueue: Promise<void> = Promise.resolve();


export async function withEngineLock<T>(fn: () => Promise<T>): Promise<T> {
  // we are defining that the relese keyword will hold an function not now but soon 

  let release!: () => void;


// creating a new pending promise here  
  const next = new Promise<void>((res) => {
   
    // we assin an function that resloves this promise 
    release = res;

  });

  // this is taking the snapshot of the current queue
  // a sub sequent request has an promise embbed in itself 
    
  const prev = engineQueue;

  // the code below engine queue is wating for the next promise to resolve 
  // the prev is already completed the next get called here 
  engineQueue = prev.then(
    () => next, // this is for on successsss
    () => next, // this is for in failure of the previous 
  );

  // this says pause the current execution until his prev key word is 
  // resolved here 
  // initally this is already empty 
  await prev;

  // this is the block in which we passed that function for execution 
  // as in this waits for the execution of the function here 
  try {
    return await fn();
  } finally {
    release(); // call the pending fuction here 
  }
}
