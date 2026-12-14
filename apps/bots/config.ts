import jwt from "jsonwebtoken";

// these are basically values that we will use in our project 
// these are all the connecton url that are needed 
export const API_BASE_URL = process.env.BACKEND_URL || "http://localhost:3000/api/v1";
export const WS_URL = process.env.WS_URL || "ws://localhost:3001";

const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  throw new Error("JWT_SECRET environment variable is required");
}
export const JWT_SECRET = jwtSecret;

// time to define bots that will actually do the trading for the system 

export const MM_USER_ID = "bot_market_maker";
export const TAKER_USER_ID = "bot_retail_taker";

// time to give then jwt token that are pre minted and that are vaild for a long
// time
export const MM_TOKEN = jwt.sign({ userId : MM_USER_ID} , JWT_SECRET , {expiresIn : "3650d"});
export const TAKER_TOKEN = jwt.sign({userId : TAKER_USER_ID}, JWT_SECRET, {expiresIn : "3650d"});

// this is the market maker grid setting as how would the maker behave 
// all the variable names are self explanatory 
export const MM_CONFIG = {
    levels : 7,
    baseSpreadPercent : 0.0008,
    levelSpacing : 0.0004,
    requoteDriftThreshold: 0.0006, // 6 bps drift threshold so tiny micro-wiggles dont churn postgres bro
    requoteIntervalMs: 3000,       // 3s cadence cuts bot engine & db traffic in half while keeping book fresh
    minAvailableBalances : 500_000,
    refillAmount : 5_000_000,
    maxInventoryQty : 75,
};

// this is the taker bot config that works upon here
export const TAKER_CONFIG = {
    minIntervalMs : 900,
    maxIntervalMs : 1800,
    minQty : 0.018,
    maxQty : 0.072,
    burstProbability : 0.15,
};


