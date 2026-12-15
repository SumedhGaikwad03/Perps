import { describe, expect, it } from "bun:test";
import type { Prisma } from "db";
import { coalesceStreamBatch, processStreamBatch } from "../src/batcher";
import { MAX_ENTRY_RETRIES, getRedisUrl } from "../src/config";
import { handleOrderCancelled } from "../src/handlers/orders";
import { handlePositionUpdated } from "../src/handlers/positions";
import {
  buildCandidateFills,
  filterNewTradeFills,
  handleTradeExecuted,
  planOrderFillUpdates,
} from "../src/handlers/trades";
import type { DbTxRunner, StreamMessageEntry } from "../src/types";

function makeEntry(
  id: string,
  eventType: string,
  payload: unknown,
): StreamMessageEntry {
  return {
    id,
    message: {
      eventType,
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    },
  };
}

describe("apps/db-events coalesceStreamBatch", () => {
  it("coalesces repeated wallet/position snapshots and preserves liquidation vs subsequent position update order", () => {
    const entries: StreamMessageEntry[] = [
      makeEntry("1-0", "WALLET_UPDATE", {
        userId: "u1",
        amountAvail: "100",
        amountLocked: "0",
      }),
      makeEntry("2-0", "POSITION_UPDATED", {
        userId: "u1",
        marketId: "m1",
        size: "2",
        entryPrice: "100",
        leverage: 5,
        liquidationPrice: "80",
      }),
      makeEntry("3-0", "POSITION_UPDATED", {
        userId: "u1",
        marketId: "m1",
        size: "4",
        entryPrice: "102",
        leverage: 5,
        liquidationPrice: "82",
      }),
      // wipes 2-0 and 3-0, NOT 5-0 which arrives later
      makeEntry("4-0", "POSITION_LIQUIDATED", {
        status: "SUCESSS",
        userId: "u1",
        marketId: "m1",
        equity: "0",
        mrr: "5",
      }),
      makeEntry("5-0", "POSITION_UPDATED", {
        userId: "u1",
        marketId: "m1",
        size: "1",
        entryPrice: "105",
        leverage: 2,
        liquidationPrice: null,
      }),
      makeEntry("6-0", "WALLET_UPDATE", {
        userId: "u1",
        amountAvail: "250",
        amountLocked: "25",
      }),
    ];

    const plan = coalesceStreamBatch(entries);

    expect(plan.malformedIds).toEqual([]);
    expect(plan.structuralEvents).toHaveLength(1);
    expect(plan.structuralEvents[0]?.id).toBe("4-0");
    expect(plan.structuralEvents[0]?.supersededIds).toEqual(["2-0", "3-0"]);

    const finalPos = plan.positionLatest.get("u1:m1");
    expect(finalPos?.id).toBe("5-0");
    expect(finalPos?.supersededIds).toEqual([]);
    expect(finalPos?.payload.size).toBe("1");

    const finalWallet = plan.walletLatest.get("u1");
    expect(finalWallet?.id).toBe("6-0");
    expect(finalWallet?.supersededIds).toEqual(["1-0"]);
    expect(finalWallet?.payload.amountAvail).toBe("250");
  });

  it("collects malformed JSON, non-object payloads, missing fields, and unsupported events without throwing", () => {
    const entries: StreamMessageEntry[] = [
      { id: "1-0", message: { eventType: "WALLET_UPDATE", payload: "" } },
      makeEntry("2-0", "WALLET_UPDATE", "not-json"),
      makeEntry("3-0", "WALLET_UPDATE", "[]"),
      makeEntry("4-0", "MARKET_CREATED", { marketId: "m1" }),
      makeEntry("5-0", "POSITION_UPDATED", { userId: "u1" }),
      makeEntry("6-0", "ORDER_CANCELLED", { orderId: "ord-1" }),
    ];

    const plan = coalesceStreamBatch(entries);
    expect(plan.malformedIds).toEqual(["1-0", "2-0", "3-0", "4-0", "5-0"]);
    expect(plan.structuralEvents).toHaveLength(1);
    expect(plan.structuralEvents[0]?.id).toBe("6-0");
  });
});

describe("apps/db-events idempotent TRADE_EXECUTED and Decimal math", () => {
  it("generates deterministic fill IDs, filters existing fills, and avoids 0.1 + 0.2 float drift", () => {
    const candidates = buildCandidateFills("m1", "taker-1", "taker-ord", [
      {
        price: "100",
        qty: "0.1",
        makerUserId: "maker-1",
        makerOrderId: "maker-ord-1",
        makerUserLeverage: "5",
      },
      {
        price: "100",
        qty: "0.2",
        makerUserId: "maker-2",
        makerOrderId: "maker-ord-2",
        makerUserLeverage: "5",
      },
    ]);

    expect(candidates.map((c) => c.id)).toEqual([
      "taker-ord:maker-ord-1:0",
      "taker-ord:maker-ord-2:1",
    ]);

    const newFills = filterNewTradeFills(
      candidates,
      new Set(["taker-ord:maker-ord-1:0"]),
    );
    expect(newFills).toHaveLength(1);
    expect(newFills[0]?.id).toBe("taker-ord:maker-ord-2:1");

    const allUpdates = planOrderFillUpdates(
      [
        { id: "taker-ord", qty: "0.3", filledQty: "0" },
        { id: "maker-ord-1", qty: "0.5", filledQty: "0.1" },
        { id: "maker-ord-2", qty: "0.2", filledQty: "0" },
      ],
      candidates,
    );

    expect(allUpdates).toEqual([
      { id: "taker-ord", filledQty: "0.3", status: "FILLED" },
      {
        id: "maker-ord-1",
        filledQty: "0.2",
        status: "PARTIALLY_FILLED",
      },
      { id: "maker-ord-2", filledQty: "0.2", status: "FILLED" },
    ]);
  });

  it("skips duplicate fills on retry inside handleTradeExecuted", async () => {
    let createdCount = 0;
    let updatedCount = 0;

    const mockTx = {
      fill: {
        findMany: async () => [{ id: "t1:m1:0" }],
        createMany: async () => {
          createdCount++;
          return { count: 0 };
        },
      },
      order: {
        findMany: async () => [],
        update: async () => {
          updatedCount++;
          return {};
        },
      },
    } as unknown as Prisma.TransactionClient;

    await handleTradeExecuted(mockTx, {
      takerOrderId: "t1",
      takerUserId: "u-taker",
      marketId: "mkt-1",
      fills: [
        {
          price: "100",
          qty: "1",
          makerUserId: "u-maker",
          makerOrderId: "m1",
          makerUserLeverage: "5",
        },
      ],
    });

    expect(createdCount).toBe(0);
    expect(updatedCount).toBe(0);
  });
});

describe("apps/db-events transactional batcher & handlers", () => {
  it("executes structural events before final coalesced snapshots in one transaction", async () => {
    const callOrder: string[] = [];
    let txCalls = 0;

    const mockTx = {
      order: {
        updateMany: async () => {
          callOrder.push("ORDER_CANCELLED");
          return { count: 1 };
        },
      },
      position: {
        upsert: async () => {
          callOrder.push("POSITION_UPDATED");
          return {};
        },
      },
      wallet: {
        upsert: async () => {
          callOrder.push("WALLET_UPDATE");
          return {};
        },
      },
    } as unknown as Prisma.TransactionClient;

    const mockDb: DbTxRunner = {
      async $transaction(fn) {
        txCalls++;
        return fn(mockTx);
      },
    };

    const result = await processStreamBatch(mockDb, [
      makeEntry("1-0", "WALLET_UPDATE", {
        userId: "u1",
        amountAvail: "10",
        amountLocked: "0",
      }),
      makeEntry("2-0", "POSITION_UPDATED", {
        userId: "u1",
        marketId: "m1",
        size: "2",
        entryPrice: "50",
        leverage: 2,
        liquidationPrice: null,
      }),
      makeEntry("3-0", "ORDER_CANCELLED", {
        orderId: "ord-1",
        userId: "u1",
        marketId: "m1",
        status: "CANCELLED",
      }),
      makeEntry("4-0", "WALLET_UPDATE", {
        userId: "u1",
        amountAvail: "20",
        amountLocked: "0",
      }),
    ]);

    expect(txCalls).toBe(1);
    expect(callOrder).toEqual([
      "ORDER_CANCELLED",
      "POSITION_UPDATED",
      "WALLET_UPDATE",
    ]);
    expect(result.hadFailure).toBe(false);
    expect(result.ackIds.sort()).toEqual(["1-0", "2-0", "3-0", "4-0"]);
  });

  it("isolates poison-pill entries after MAX_ENTRY_RETRIES without stalling valid entries", async () => {
    const retryCounts = new Map<string, number>();

    const mockDb: DbTxRunner = {
      async $transaction(fn) {
        const mockTx = {
          wallet: {
            upsert: async () => ({}),
          },
          order: {
            updateMany: async () => {
              throw new Error("Simulated poison-pill constraint error");
            },
          },
        } as unknown as Prisma.TransactionClient;
        return fn(mockTx);
      },
    };

    const badEntry = makeEntry("2-0", "ORDER_CANCELLED", {
      orderId: "bad-ord",
      userId: "u1",
      marketId: "m1",
      status: "CANCELLED",
    });

    const batch = [
      makeEntry("1-0", "WALLET_UPDATE", {
        userId: "u1",
        amountAvail: "100",
        amountLocked: "0",
      }),
      badEntry,
    ];

    const first = await processStreamBatch(mockDb, batch, retryCounts);
    expect(first).toEqual({ ackIds: ["1-0"], hadFailure: true });
    expect(retryCounts.get("2-0")).toBe(1);

    // retry the remaining bad entry up to MAX_ENTRY_RETRIES
    for (let attempt = 2; attempt < MAX_ENTRY_RETRIES; attempt++) {
      const res = await processStreamBatch(mockDb, [badEntry], retryCounts);
      expect(res).toEqual({ ackIds: [], hadFailure: true });
    }

    const isolated = await processStreamBatch(mockDb, [badEntry], retryCounts);
    expect(isolated).toEqual({ ackIds: ["2-0"], hadFailure: false });
    expect(retryCounts.size).toBe(0);
  });

  it("does not burn poison-pill retries or ack valid rows on transient DB outages", async () => {
    const retryCounts = new Map<string, number>();
    const mockDb: DbTxRunner = {
      async $transaction() {
        const err = new Error("connect ECONNREFUSED 127.0.0.1:5435") as Error & {
          code?: string;
        };
        err.code = "P1001";
        throw err;
      },
    };

    const res = await processStreamBatch(
      mockDb,
      [
        makeEntry("1-0", "WALLET_UPDATE", {
          userId: "u1",
          amountAvail: "100",
          amountLocked: "0",
        }),
      ],
      retryCounts,
    );

    expect(res).toEqual({ ackIds: [], hadFailure: true });
    expect(retryCounts.size).toBe(0);
  });

  it("updates cancellation lockedMargin safely and sanitizes position leverage", async () => {
    let cancelUpdateArgs: unknown;
    let positionUpsertArgs: unknown;

    const mockTx = {
      order: {
        updateMany: async (args: unknown) => {
          cancelUpdateArgs = args;
          return { count: 0 };
        },
      },
      position: {
        upsert: async (args: unknown) => {
          positionUpsertArgs = args;
          return {};
        },
      },
    } as unknown as Prisma.TransactionClient;

    await handleOrderCancelled(mockTx, {
      orderId: "missing-order",
      userId: "u1",
      marketId: "m1",
      status: "CANCELLED",
    });

    expect(cancelUpdateArgs).toEqual({
      where: { id: "missing-order" },
      data: { status: "CANCELLED", lockedMargin: "0" },
    });

    await handlePositionUpdated(mockTx, {
      userId: "u1",
      marketId: "m1",
      size: "5",
      entryPrice: "100",
      leverage: "invalid",
      liquidationPrice: null,
    });

    expect(
      (positionUpsertArgs as { create: { leverage: string } }).create.leverage,
    ).toBe("0");

    await handlePositionUpdated(mockTx, {
      userId: "u1",
      marketId: "m1",
      size: "5",
      entryPrice: "100",
      leverage: "12.34",
      liquidationPrice: null,
    });

    expect(
      (positionUpsertArgs as { create: { leverage: string } }).create.leverage,
    ).toBe("12.34");
    expect(getRedisUrl()).toBeTruthy();
  });
});
