// central place for ws gateway port and jwt secret so nothing is hardcoded across files
export const PORT = process.env.WS_PORT || 3001;

export const JWT_SECRET = process.env.JWT_SECRET || "Sumedh123";
