import { redisHashKeys, safeDecimal } from "common";
import { publisher } from "../streams/publisher";
import type { Position } from "../types";

// Master map for all active positions in the engine (key: userId:marketId)
const Positions: Map<string, Position> = new Map();

export function mirrorPositionsToRedis(position: Position): void {
  if (!publisher.isOpen) return;

  publisher
    .hSet(
      redisHashKeys.userPositions(position.userId),
      position.marketId,
      JSON.stringify(position),
    )
    .catch((error) => {
      console.error(
        `Failed to mirror position for user ${position.userId}:`,
        error,
      );
    });
}

export function deleteMirroredPosition(posKey: string): void {
  if (!publisher.isOpen) return;

  const [userId, marketId] = posKey.split(":");
  if (!userId || !marketId) return;

  publisher
    .hDel(redisHashKeys.userPositions(userId), marketId)
    .catch((error) => {
      console.error(
        `Failed to delete mirrored position ${posKey} in Redis:`,
        error,
      );
    });
}

export function getPositionKey(userId: string, marketId: string): string {
  return `${userId}:${marketId}`;
}

export function getPosition(posKey: string): Position | undefined {
  return Positions.get(posKey);
}

export function getPositionByUserMarket(
  userId: string,
  marketId: string,
): Position | undefined {
  return Positions.get(getPositionKey(userId, marketId));
}

export function setPosition(posKey: string, position: Position): void {
  Positions.set(posKey, position);
  mirrorPositionsToRedis(position);
}

export function deletePosition(posKey: string): boolean {
  deleteMirroredPosition(posKey);
  return Positions.delete(posKey);
}

export function hasPosition(posKey: string): boolean {
  return Positions.has(posKey);
}

export function getPositionsCount(): number {
  return Positions.size;
}

export function getAllPositions(): IterableIterator<[string, Position]> {
  return Positions.entries();
}

export function getUserPositionsSnapshot(userId: string): Position[] {
  const result: Position[] = [];
  for (const pos of Positions.values()) {
    if (pos.userId === userId && safeDecimal(pos.qty)?.gt(0)) {
      result.push(pos);
    }
  }
  return result;
}
