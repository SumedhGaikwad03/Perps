import { redisHashKeys, safeDecimal } from "common";
import { publisher } from "../streams/publisher";
import type { Position } from "../types";
import { isEngineReplayMode } from "../utils/engineMode";

// Master map for all active positions in the engine (key: userId:marketId)
const Positions: Map<string, Position> = new Map();

// Tracks positions modified or closed during replay so Redis hashes sync once at the end
const dirtyPositions = new Set<string>();

export function mirrorPositionsToRedis(position: Position): void {
  if (isEngineReplayMode() || !publisher.isOpen) return;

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
  if (isEngineReplayMode() || !publisher.isOpen) return;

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
  if (isEngineReplayMode()) {
    dirtyPositions.add(posKey);
    return;
  }
  mirrorPositionsToRedis(position);
}

export function deletePosition(posKey: string): boolean {
  if (isEngineReplayMode()) {
    dirtyPositions.add(posKey);
  } else {
    deleteMirroredPosition(posKey);
  }
  return Positions.delete(posKey);
}

// Push all position creates, updates, and deletions accumulated during replay to Redis hashes
export function flushDirtyPositions(): void {
  if (isEngineReplayMode() || dirtyPositions.size === 0) return;

  const keys = Array.from(dirtyPositions);
  dirtyPositions.clear();

  for (const posKey of keys) {
    const pos = Positions.get(posKey);
    if (pos) {
      mirrorPositionsToRedis(pos);
    } else {
      deleteMirroredPosition(posKey);
    }
  }
}

export function clearPositions(): void {
  Positions.clear();
  dirtyPositions.clear();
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
