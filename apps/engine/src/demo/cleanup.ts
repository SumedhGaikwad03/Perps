import { redisHashKeys, safeDecimal, type toEngine } from "common";
import { executeReverseCloseOrder } from "../orders/exit-position.service";
import { purgeUserOrderFromBook } from "../orders/order-cancellation";
import { adlPosition } from "../risk/adl";
import { deleteBalance } from "../state/balances";
import { getUserOpenOrdersMap } from "../state/openOrders";
import { getOrderBook } from "../state/orderbooks";
import {
	deletePosition,
	getPosition,
	getPositionKey,
	getUserPositionsSnapshot,
} from "../state/positions";
import { getMarkPrice } from "../state/prices";
import { flushDbEvents, publisher } from "../streams/publisher";
import { ackStreamEntry } from "../streams/replies";
import type { DbEventEntry, EngineAckClient } from "../types";
import { isEngineReplayMode } from "../utils/engineMode";

/**
 * @redundant Isolated optional portfolio demo-account cleanup module.
 * Kept strictly separate from core matching, funding, and liquidation logic
 * so demo account purging can be disabled or deleted without impacting core invariants.
 */

function cancelAllDemoRestingOrders(
	userId: string,
	dbEvents: DbEventEntry[],
): void {
	const openOrders = getUserOpenOrdersMap(userId);
	if (!openOrders || openOrders.size === 0) return;

	const snapshot = Array.from(openOrders.values());
	const affectedMarkets = new Set(snapshot.map((order) => order.marketId));

	for (const marketId of affectedMarkets) {
		const book = getOrderBook(marketId);
		if (book) {
			purgeUserOrderFromBook(userId, marketId, book);
		}
	}

	for (const order of snapshot) {
		dbEvents.push({
			eventType: "ORDER_CANCELLED",
			payload: {
				orderId: order.orderId,
				userId,
				marketId: order.marketId,
				status: "CANCELLED",
			},
		});
	}
}

async function closeAllDemoPositions(
	userId: string,
	streamEntryId: string,
	dbEvents: DbEventEntry[],
): Promise<void> {
	const activePositions = getUserPositionsSnapshot(userId);
	for (const pos of activePositions) {
		const posKey = getPositionKey(userId, pos.marketId);
		const book = getOrderBook(pos.marketId);
		const fallbackPrice =
			getMarkPrice(pos.baseToken) ||
			book?.lastTradedPrice ||
			pos.entryPrice ||
			"1";
		const closePriceDecimal = safeDecimal(fallbackPrice);

		if (book && closePriceDecimal?.gt(0)) {
			// Use a MARKET reduce-only close so resting opposing book levels absorb the demo position regardless of spread.
			await executeReverseCloseOrder({
				userId,
				marketId: pos.marketId,
				orderId: `demo-purge:${streamEntryId}:${pos.marketId}`,
				qty: pos.qty,
				dbEvents,
				isInternalRiskClose: true,
			});

			const remaining = getPosition(posKey);
			if (remaining && safeDecimal(remaining.qty)?.gt(0)) {
				adlPosition(remaining, closePriceDecimal, dbEvents);
			}
		}

		// Ensure no stale position remains in RAM or Redis even on an empty/unpriced book.
		deletePosition(posKey);
	}
}

async function clearDemoRedisHashes(userId: string): Promise<void> {
	if (isEngineReplayMode() || !publisher.isOpen) return;

	try {
		await publisher.del([
			redisHashKeys.userBalances(userId),
			redisHashKeys.userPositions(userId),
			redisHashKeys.userOpenOrders(userId),
		]);
	} catch (err) {
		console.warn(`[Demo Cleanup] Failed to clear Redis hashes for ${userId}:`, err);
	}
}

/**
 * @redundant Reverses/closes an expired demo user's orders & positions, clears RAM/Redis,
 * and queues DEMO_USER_PURGED for downstream Postgres cleanup.
 */
export async function purgeDemoUserState(
	userId: string,
	streamEntryId: string,
	dbEvents: DbEventEntry[] = [],
): Promise<DbEventEntry[]> {
	cancelAllDemoRestingOrders(userId, dbEvents);

	await closeAllDemoPositions(userId, streamEntryId, dbEvents);

	// Clear balance and dirty-balance tracking after any close fills so no trailing WALLET_UPDATE is emitted.
	deleteBalance(userId);
	await clearDemoRedisHashes(userId);

	dbEvents.push({
		eventType: "DEMO_USER_PURGED",
		payload: { userId },
	});

	await flushDbEvents(dbEvents);
	return dbEvents;
}

/**
 * @redundant Stream entry handler for PURGE_DEMO_USER commands.
 */
export async function handlePurgeDemoUser(
	command: Extract<toEngine, { messageType: "PURGE_DEMO_USER" }>,
	streamEntryId: string,
	clientRead: EngineAckClient,
): Promise<void> {
	await purgeDemoUserState(command.userId, streamEntryId);
	await ackStreamEntry(clientRead, streamEntryId);
}
