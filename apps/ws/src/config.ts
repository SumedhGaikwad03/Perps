// central place for ws gateway port and jwt secret so nothing is hardcoded across files
export const PORT = process.env.WS_PORT || 3001;

const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  throw new Error("JWT_SECRET environment variable is required");
}

export const JWT_SECRET = jwtSecret;
