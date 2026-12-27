import { isDemoUsername, type DemoUserPurgedPayload } from "common/demo";
import type * as Payloads from "common/db-events";
import type { Prisma } from "db";
import type { CoalescedEntry } from "../types";

/**
 * Isolated optional portfolio demo-account DB cleanup helpers.
 * Never touches non-demo accounts (bots, real users, or insurance fund).
 */

export function clearStaleDemoSnapshots(
	userId: string,
	walletLatest: Map<string, CoalescedEntry<Payloads.WalletTransactionPayload>>,
	positionLatest: Map<string, CoalescedEntry<Payloads.PositionUpdatePayload>>,
): string[] {
	const staleIds: string[] = [];

	const staleWallet = walletLatest.get(userId);
	if (staleWallet) {
		staleIds.push(...staleWallet.supersededIds, staleWallet.id);
		walletLatest.delete(userId);
	}

	const posPrefix = `${userId}:`;
	for (const [posKey, stalePos] of positionLatest.entries()) {
		if (posKey.startsWith(posPrefix)) {
			staleIds.push(...stalePos.supersededIds, stalePos.id);
			positionLatest.delete(posKey);
		}
	}

	return staleIds;
}

export async function handleDemoUserPurged(
	tx: Prisma.TransactionClient,
	payload: DemoUserPurgedPayload,
): Promise<void> {
	const user = await tx.user.findUnique({
		where: { id: payload.userId },
		select: { id: true, username: true },
	});

	// Strict prefix guard so non-demo users, bots, and insurance fund are never touched.
	if (!user || !isDemoUsername(user.username)) {
		return;
	}

	await tx.position.deleteMany({ where: { userId: user.id } });
	await tx.wallet.deleteMany({ where: { userId: user.id } });
	await tx.order.deleteMany({
		where: {
			userId: user.id,
			maker_fills: { none: {} },
			taker_fills: { none: {} },
		},
	});

	const fillCount = await tx.fill.count({
		where: {
			OR: [{ maker_id: user.id }, { taker_id: user.id }],
		},
	});

	// Only delete the User row when zero fills reference it so Fill FKs and candles stay intact without schema changes.
	if (fillCount === 0) {
		await tx.user.deleteMany({ where: { id: user.id } });
	}
}
