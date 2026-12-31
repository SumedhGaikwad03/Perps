import { redisPubChannels, type UserSnapshotPayload } from "common";
import { INSURANCE_FUND_USER_ID } from "../config";
import { publisher } from "../streams/publisher";
import { isEngineReplayMode } from "../utils/engineMode";
import { getOrCreateBalance } from "./balances";
import { getUserOpenOrdersSnapshot } from "./openOrders";
import { getOrderBook } from "./orderbooks";
import { getUserPositionsSnapshot } from "./positions";

// push full user state from engine RAM straight to the user's ws channel so frontend doesnt need to poll /user/live
export function publishUserSnapshot(userId: string): void {
  if (isEngineReplayMode() || !publisher.isOpen || !userId) return;

  // bots and exchange reserve have no frontend dashboard listening on ws
  if (userId.startsWith("bot_") || userId === INSURANCE_FUND_USER_ID) return;

  const balances = getOrCreateBalance(userId);
  const positions = getUserPositionsSnapshot(userId).map((position) => ({
    ...position,
    symbol:
      getOrderBook(position.marketId)?.symbol || `${position.baseToken}_USDC`,
  }));

  const openOrders = getUserOpenOrdersSnapshot(userId);

  const snapshotPayload: UserSnapshotPayload = {
    eventType: "USER_SNAPSHOT",
    balances,
    positions,
    openOrders,
  };

  publisher
    .publish(redisPubChannels.user(userId), JSON.stringify(snapshotPayload))
    .catch((err) =>
      console.error(`Error publishing USER_SNAPSHOT for ${userId}:`, err),
    );
}
