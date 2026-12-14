import { redisPubChannels, type UserSnapshotPayload } from "common";
import { INSURANCE_FUND_USER_ID } from "../config";
import { publisher } from "../streams/publisher";
import { getOrCreateBalance } from "./balances";
import { getOrderBook, getUserOpenOrdersSnapshot } from "./orderbooks";
import { getUserPositionsSnapshot } from "./positions";

// push full user state from engine RAM straight to the user's ws channel so frontend doesnt need to poll /user/live bro
export function publishUserSnapshot(userId: string): void {
  if (!publisher.isOpen || !userId) return;

  // bots and the exchange reserve have no frontend dashboard listening on ws, skip them to save work
  if (userId.startsWith("bot_") || userId === INSURANCE_FUND_USER_ID) return;

  const balances = getOrCreateBalance(userId);
  const positions = getUserPositionsSnapshot(userId).map((p) => ({
    ...p,
    symbol: getOrderBook(p.marketId)?.symbol || `${p.baseToken}_USDC`,
  }));
  
  const openOrders = getUserOpenOrdersSnapshot(userId);

  const snapshotPayload: UserSnapshotPayload = {
    eventType: "USER_SNAPSHOT",
    balances,
    positions,
    openOrders,
  };

  publisher
    .publish(
      // the reason we publish this here is we dont want to over burden the ram while doing this 
      redisPubChannels.user(userId),
      JSON.stringify(snapshotPayload),
    )
    .catch((err) => console.error(`Error publishing USER_SNAPSHOT for ${userId}:`, err));
}
