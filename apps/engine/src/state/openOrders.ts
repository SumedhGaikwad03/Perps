import { redisHashKeys, safeDecimal } from "common";
import { publisher } from "../streams/publisher";
import type { MirroredOpenOrder, MirroredOpenOrderInput } from "../types";
import { isEngineReplayMode } from "../utils/engineMode";
import { getOrderBook } from "./orderbooks";

// in-memory index of resting open orders per userId so USER_SNAPSHOT builds in O(1) from RAM
const userOpenOrders = new Map<string, Map<string, MirroredOpenOrder>>();

// Tracks open orders touched during replay so Redis mirrors catch up in one pass at the end
const dirtyOpenOrders = new Map<string, { userId: string; orderId: string }>();

export function getUserOpenOrdersSnapshot(userId: string): MirroredOpenOrder[] {
  const userOrders = userOpenOrders.get(userId);
  return userOrders ? Array.from(userOrders.values()) : [];
}

export function getUserOpenOrder(
  userId: string,
  orderId: string,
): MirroredOpenOrder | undefined {
  return userOpenOrders.get(userId)?.get(orderId);
}

export function getUserOpenOrdersMap(
  userId: string,
): ReadonlyMap<string, MirroredOpenOrder> | undefined {
  return userOpenOrders.get(userId);
}

export function MirrorOpenOrder(order: MirroredOpenOrderInput): void {
  const book = getOrderBook(order.marketId);
  const filledQty = order.filledQty || "0";
  const filledQtyDecimal = safeDecimal(filledQty);
  const payloadToStore: MirroredOpenOrder = {
    ...order,
    symbol: order.symbol || book?.symbol || "",
    filledQty,
    status:
      order.status || (filledQtyDecimal?.gt(0) ? "PARTIALLY_FILLED" : "OPEN"),
  };

  // keep RAM open_orders index in sync even before async redis hSet finishes
  let ordersMap = userOpenOrders.get(order.userId);
  if (!ordersMap) {
    ordersMap = new Map<string, MirroredOpenOrder>();
    userOpenOrders.set(order.userId, ordersMap);
  }
  ordersMap.set(order.orderId, payloadToStore);

  if (isEngineReplayMode()) {
    dirtyOpenOrders.set(`${order.userId}:${order.orderId}`, {
      userId: order.userId,
      orderId: order.orderId,
    });
    return;
  }

  if (!publisher.isOpen) {
    return;
  }

  publisher
    .hSet(
      redisHashKeys.userOpenOrders(order.userId),
      order.orderId,
      JSON.stringify(payloadToStore),
    )
    .catch((err) => console.error("Error mirroring open order to Redis:", err));
}

export function deleteMirroredOpenOrder(userId: string, orderId: string): void {
  const ordersMap = userOpenOrders.get(userId);
  if (ordersMap) {
    ordersMap.delete(orderId);
    if (ordersMap.size === 0) {
      userOpenOrders.delete(userId);
    }
  }

  if (isEngineReplayMode()) {
    dirtyOpenOrders.set(`${userId}:${orderId}`, { userId, orderId });
    return;
  }

  if (!publisher.isOpen) {
    return;
  }

  publisher
    .hDel(redisHashKeys.userOpenOrders(userId), orderId)
    .catch((err) =>
      console.error("Error deleting mirrored open order in Redis:", err),
    );
}

// Flush open order inserts, updates, and cancellations accumulated during replay to Redis hashes
export function flushDirtyOpenOrders(): void {
  if (isEngineReplayMode() || !publisher.isOpen || dirtyOpenOrders.size === 0) {
    return;
  }

  const entries = Array.from(dirtyOpenOrders.values());
  dirtyOpenOrders.clear();

  for (const { userId, orderId } of entries) {
    const current = userOpenOrders.get(userId)?.get(orderId);
    if (current) {
      publisher
        .hSet(
          redisHashKeys.userOpenOrders(userId),
          orderId,
          JSON.stringify(current),
        )
        .catch((err) =>
          console.error("Error flushing mirrored open order to Redis:", err),
        );
    } else {
      publisher
        .hDel(redisHashKeys.userOpenOrders(userId), orderId)
        .catch((err) =>
          console.error("Error flushing deleted open order in Redis:", err),
        );
    }
  }
}

export function clearOpenOrders(): void {
  userOpenOrders.clear();
  dirtyOpenOrders.clear();
}
