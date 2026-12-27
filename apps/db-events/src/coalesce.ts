import type * as Payloads from "common/db-events";
// [DEMO - ISOLATED] Clears superseded snapshots when a demo account is purged
import { clearStaleDemoSnapshots } from "./handlers/demo";
// [/DEMO]
import type {
  CoalescedBatchPlan,
  CoalescedEntry,
  ParsedBatchEntry,
  StreamMessageEntry,
  StructuralBatchItem,
} from "./types";

const SUPPORTED_EVENT_TYPES = new Set<Payloads.dbEvent>([
  "TRADE_EXECUTED",
  "ORDER_CANCELLED",
  "POSITION_LIQUIDATED",
  "POSITION_UPDATED",
  "POSITION_BANKRUPT",
  "ORDER_ACCEPTED",
  "WALLET_UPDATE",
  // [DEMO - ISOLATED]
  "DEMO_USER_PURGED",
  // [/DEMO]
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSupportedEventType(eventType: string): eventType is Payloads.dbEvent {
  return SUPPORTED_EVENT_TYPES.has(eventType as Payloads.dbEvent);
}

function validateParsedEvent(
  eventType: Payloads.dbEvent,
  raw: Record<string, unknown>,
): boolean {
  switch (eventType) {
    case "WALLET_UPDATE":
      return (
        isNonEmptyString(raw.userId) &&
        raw.amountAvail !== undefined &&
        raw.amountLocked !== undefined
      );
    case "POSITION_UPDATED":
    case "POSITION_LIQUIDATED":
    case "POSITION_BANKRUPT":
      return isNonEmptyString(raw.userId) && isNonEmptyString(raw.marketId);
    case "ORDER_ACCEPTED":
      return (
        isNonEmptyString(raw.orderId) &&
        isNonEmptyString(raw.userId) &&
        isNonEmptyString(raw.marketId)
      );
    case "ORDER_CANCELLED":
      return isNonEmptyString(raw.orderId);
    // [DEMO - ISOLATED]
    case "DEMO_USER_PURGED":
      return isNonEmptyString(raw.userId);
    // [/DEMO]
    case "TRADE_EXECUTED":
      return (
        isNonEmptyString(raw.takerOrderId) &&
        isNonEmptyString(raw.takerUserId) &&
        isNonEmptyString(raw.marketId) &&
        Array.isArray(raw.fills)
      );
  }
}

// pure JS batch planner: coalesces repeated wallet/position snapshots while preserving liquidation ordering
export function coalesceStreamBatch(
  entries: ReadonlyArray<StreamMessageEntry>,
): CoalescedBatchPlan {
  const structuralEvents: StructuralBatchItem[] = [];
  const walletLatest = new Map<
    string,
    CoalescedEntry<Payloads.WalletTransactionPayload>
  >();
  const positionLatest = new Map<
    string,
    CoalescedEntry<Payloads.PositionUpdatePayload>
  >();
  const malformedIds: string[] = [];
  const validEntries: ParsedBatchEntry[] = [];

  for (const entry of entries) {
    const eventType = entry.message.eventType;
    const payloadString = entry.message.payload;

    if (!eventType || !payloadString) {
      console.warn(`[db-worker] Missing eventType or payload on ${entry.id}`);
      malformedIds.push(entry.id);
      continue;
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(payloadString);
    } catch (parseErr) {
      console.error(`[db-worker] Bad JSON on ${entry.id}:`, parseErr);
      malformedIds.push(entry.id);
      continue;
    }

    if (!isObjectRecord(parsedRaw)) {
      malformedIds.push(entry.id);
      continue;
    }

    if (!isSupportedEventType(eventType)) {
      console.warn(`[db-worker] Unsupported event ${eventType} on ${entry.id}`);
      malformedIds.push(entry.id);
      continue;
    }

    if (!validateParsedEvent(eventType, parsedRaw)) {
      console.warn(
        `[db-worker] Invalid payload shape for ${eventType} on ${entry.id}`,
      );
      malformedIds.push(entry.id);
      continue;
    }

    if (eventType === "WALLET_UPDATE") {
      const payload = parsedRaw as unknown as Payloads.WalletTransactionPayload;
      const prev = walletLatest.get(payload.userId);
      const supersededIds = prev ? [...prev.supersededIds, prev.id] : [];
      walletLatest.set(payload.userId, { id: entry.id, supersededIds, payload });
      validEntries.push({ id: entry.id, eventType, payload });
      continue;
    }

    if (eventType === "POSITION_UPDATED") {
      const payload = parsedRaw as unknown as Payloads.PositionUpdatePayload;
      const posKey = `${payload.userId}:${payload.marketId}`;
      const prev = positionLatest.get(posKey);
      const supersededIds = prev ? [...prev.supersededIds, prev.id] : [];
      positionLatest.set(posKey, { id: entry.id, supersededIds, payload });
      validEntries.push({ id: entry.id, eventType, payload });
      continue;
    }

    // clear only earlier POSITION_UPDATED entries in this batch; any later POSITION_UPDATED stays alive
    let liquidatedStaleIds: string[] = [];
    if (
      eventType === "POSITION_LIQUIDATED" ||
      eventType === "POSITION_BANKRUPT"
    ) {
      const { userId, marketId } = parsedRaw as {
        userId: string;
        marketId: string;
      };
      const posKey = `${userId}:${marketId}`;
      const stalePos = positionLatest.get(posKey);
      if (stalePos) {
        liquidatedStaleIds = [...stalePos.supersededIds, stalePos.id];
        positionLatest.delete(posKey);
      }
    // [DEMO - ISOLATED] Supersede prior wallet/position snapshots for purged demo user
    } else if (eventType === "DEMO_USER_PURGED") {
      const { userId } = parsedRaw as { userId: string };
      liquidatedStaleIds = clearStaleDemoSnapshots(
        userId,
        walletLatest,
        positionLatest,
      );
    }
    // [/DEMO]

    const typedPayload = parsedRaw as unknown as Payloads.DbEventPayloadMap[typeof eventType];
    const typedEntry = {
      id: entry.id,
      eventType,
      payload: typedPayload,
    } as ParsedBatchEntry;
    validEntries.push(typedEntry);

    structuralEvents.push({
      id: entry.id,
      supersededIds: liquidatedStaleIds,
      eventType,
      payload: typedPayload,
    } as StructuralBatchItem);
  }

  return {
    structuralEvents,
    walletLatest,
    positionLatest,
    malformedIds,
    validEntries,
  };
}
