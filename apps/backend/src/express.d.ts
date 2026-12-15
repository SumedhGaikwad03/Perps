declare global {
  namespace Express {
    interface Request {
      userId?: string;
    }
  }
}

// attach authenticated userId directly onto Express Request
export {};
