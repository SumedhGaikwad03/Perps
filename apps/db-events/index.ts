// this is the file that is also used for db working events here
// this is batch focus file thats only job is to digest the db queue and make the persistance data pooling
//possible

// rn the order books are in memory so that we cant accyually use these in an aggrigated format to
//do that we have to make sure that we have endpoints that would enable the dashboadrd for the user to user from
import { prisma } from "db";

import { createClient } from "redis";

import type * as Payloads from "common";

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const redis = createClient();

const STREAM_KEY = "db-events";
const CONSUMER_GROUP = "db-consumer-group";
const WORKER_NAME = "db-worker-1";

// all the variables are set here as of now
// tem to create an engine group here

async function startWorker() {
  await redis.connect(); // this is the redis object that is used for interactating with the redis queue
  console.log("The redis client is connected here ");

  try {
    // we should create the group that will have this key and go on

    await redis.xGroupCreate(STREAM_KEY, CONSUMER_GROUP, "0", {
      MKSTREAM: true,
    });

    console.log(
      `db worker is now running with the key as ${STREAM_KEY} and with group ${CONSUMER_GROUP}`,
    );
  } catch (error: unknown) {
    if (!getErrorMessage(error).includes("BUSYGROUP")) {
      throw error;
    }
    console.log("DB consumer group already exists");
  }
  // time to start the redis worker now

  while (true) {
    try {
      const response = await redis.xReadGroup(
        CONSUMER_GROUP,
        WORKER_NAME,
        [
          {
            key: STREAM_KEY,
            id: ">",
          },
        ],
        {
          BLOCK: 2000, // this makes the worker work at every 2 sec so it does not waste cycles 
          COUNT: 100, // pull bigger batches so bot fill bursts dont choke db persistence bro
        },
      );

      if (!response || !response[0]?.messages.length) {
        continue;
      }

      const StreamEntries = response[0].messages;
      const ackIds: string[] = [];

      // coalesce snapshot events in this batch so we only hit postgres once per user/position instead of 20x bro
      // keep supersededIds attached until the winning upsert actually commits so nothing gets acked early if db fails
      const walletLatest = new Map<
        string,
        { id: string; supersededIds: string[]; payload: Payloads.WalletTransactionPayload }
      >();
      const positionLatest = new Map<
        string,
        { id: string; supersededIds: string[]; payload: Payloads.PositionUpdatePayload }
      >();

      for (const entry of StreamEntries) {
        const eventType = entry.message.eventType as string;
        const payloadString = entry.message.payload as string;

        if (!eventType || !payloadString) {
          console.log(`The received payload is not in the correct form `);
          ackIds.push(entry.id);
          continue;
        }

        let parsedRaw: unknown;
        try {
          parsedRaw = JSON.parse(payloadString);
        } catch (parseErr) {
          console.error(`[db-worker] bad json on ${entry.id}:`, parseErr);
          ackIds.push(entry.id);
          continue;
        }

        if (typeof parsedRaw !== "object" || parsedRaw === null) {
          ackIds.push(entry.id);
          continue;
        }

        // keep only the latest wallet snapshot for each user in this batch bro
        if (eventType === "WALLET_UPDATE") {
          const payload = parsedRaw as Payloads.WalletTransactionPayload;
          const prev = walletLatest.get(payload.userId);
          const supersededIds = prev ? [...prev.supersededIds, prev.id] : [];
          walletLatest.set(payload.userId, { id: entry.id, supersededIds, payload });
          continue;
        }

        // keep only the latest position snapshot per user:market in this batch
        if (eventType === "POSITION_UPDATED") {
          const payload = parsedRaw as Payloads.PositionUpdatePayload;
          const posKey = `${payload.userId}:${payload.marketId}`;
          const prev = positionLatest.get(posKey);
          const supersededIds = prev ? [...prev.supersededIds, prev.id] : [];
          positionLatest.set(posKey, { id: entry.id, supersededIds, payload });
          continue;
        }

        if (!isDbEventType(eventType)) {
          console.warn(`[db-worker], this event ${eventType} is not supported`);
          ackIds.push(entry.id);
          continue;
        }

        // if a liquidation or bankruptcy happened later in this same batch, drop any earlier stale POSITION_UPDATED
        // and only ack those stale ids after closeUserPositionsAndOrders succeeds below bro
        let liquidatedStaleIds: string[] = [];
        if (eventType === "POSITION_LIQUIDATED" || eventType === "POSITION_BANKRUPT") {
          const { userId, marketId } = parsedRaw as { userId: string; marketId: string };
          const posKey = `${userId}:${marketId}`;
          const stalePos = positionLatest.get(posKey);
          if (stalePos) {
            liquidatedStaleIds = [...stalePos.supersededIds, stalePos.id];
            positionLatest.delete(posKey);
          }
        }

        try {
          await processEvent(eventType, parsedRaw as Payloads.DbEventPayloadMap[typeof eventType]);
          ackIds.push(entry.id, ...liquidatedStaleIds);
        } catch (dbError) {
          console.error(
            `Db-worker is not working in the event ${eventType} with the id as ${entry.id}
             , the erroe is \n `,
            dbError,
          );
        }
      }

      // flush all unique wallet & position updates concurrently after structural events finish
      // only ack [id, ...supersededIds] once the winning postgres write commits bro
      await Promise.all([
        ...Array.from(walletLatest.values()).map(async ({ id, supersededIds, payload }) => {
          try {
            await handleWalletUpdate(payload);
            ackIds.push(id, ...supersededIds);
          } catch (err) {
            console.error(`[db-worker] WALLET_UPDATE failed (${id}):`, err);
          }
        }),
        ...Array.from(positionLatest.values()).map(async ({ id, supersededIds, payload }) => {
          try {
            await handlePositionUpdated(payload);
            ackIds.push(id, ...supersededIds);
          } catch (err) {
            console.error(`[db-worker] POSITION_UPDATED failed (${id}):`, err);
          }
        }),
      ]);

      // ack the whole processed batch in one redis call instead of looping xAck bro
      if (ackIds.length > 0) {
        await redis.xAck(STREAM_KEY, CONSUMER_GROUP, ackIds);
      }
    } catch (loopError: unknown) {
      console.error(`there was an enexpected steam error as `, loopError);
      if (getErrorMessage(loopError).includes("NOGROUP")) {
        try {
          await redis.xGroupCreate(STREAM_KEY, CONSUMER_GROUP, "0", {
            MKSTREAM: true,
          });
          console.log("Successfully recreated db-consumer-group");
        } catch (groupErr: unknown) {
          if (!getErrorMessage(groupErr).includes("BUSYGROUP")) {
            console.error("Failed to re-create db group:", groupErr);
          }
        }
      }
    }
  }
}

// all the redis setup is now sorted here

// time to implement the event handlers in the the db group

//1. this is the trade executed for the event handler

type EventHandlerMap = {
  [K in Payloads.dbEvent]: (payload: Payloads.DbEventPayloadMap[K]) => Promise<void>;
};

const eventHandlers: EventHandlerMap = {
  TRADE_EXECUTED: handleTradeExecuted,
  ORDER_CANCELLED: handleOrderCancelled,
  POSITION_LIQUIDATED: handlePositionLiquidated,
  POSITION_UPDATED: handlePositionUpdated,
  POSITION_BANKRUPT: handlePositionBankrupt,
  MARKET_CREATED: handleMarketCreated,
  ORDER_ACCEPTED: handleOrderAccepted,
  WALLET_UPDATE: handleWalletUpdate,
};

function isDbEventType(eventType: string): eventType is Payloads.dbEvent {
  return eventType in eventHandlers;
}

async function processEvent<K extends Payloads.dbEvent>(
  eventType: K,
  payload: Payloads.DbEventPayloadMap[K],
): Promise<void> {
  await eventHandlers[eventType](payload);
}
// this is the function that we have defined for the system here

async function handleTradeExecuted(payload: Payloads.TradeExecutedPayload) {
  const { takerOrderId, takerUserId, marketId, fills } = payload;

  if (!fills || fills.length === 0) {
    return;
  }

  // sum filled qty per orderId up front so even multi-fill sweeps update each order cleanly once bro
  const fillIncrements = new Map<string, number>();
  let totalTakerFillQty = 0;

  for (const fill of fills) {
    const fillQtyNum = parseFloat(fill.qty);

    if (!Number.isFinite(fillQtyNum) || fillQtyNum <= 0) {
      throw new Error(`invaild fill quantity :${fill.qty}`);
    }

    totalTakerFillQty += fillQtyNum;
    fillIncrements.set(
      fill.makerOrderId,
      (fillIncrements.get(fill.makerOrderId) ?? 0) + fillQtyNum,
    );
  }
  fillIncrements.set(
    takerOrderId,
    (fillIncrements.get(takerOrderId) ?? 0) + totalTakerFillQty,
  );

  await prisma.$transaction(async (tx) => {
    // bulk insert all fills in one query instead of N separate round-trips bro
    await tx.fill.createMany({
      data: fills.map((fill) => ({
        marketId,
        price: fill.price,
        qty: fill.qty,
        maker_id: fill.makerUserId,
        taker_id: takerUserId,
        maker_order_id: fill.makerOrderId,
        taker_order_id: takerOrderId,
        makerFee: fill.makerFee ?? "0",
        takerFee: fill.takerFee ?? "0",
      })),
    });

    // fetch every touched maker + taker order in a single query
    const orderIds = Array.from(fillIncrements.keys());
    const orders = await tx.order.findMany({
      where: { id: { in: orderIds } },
    });
    const orderMap = new Map(orders.map((o) => [o.id, o]));

    for (const id of orderIds) {
      if (!orderMap.has(id)) {
        throw new Error(`Order ${id} not found for fill update`);
      }
    }

    // update all affected orders in parallel inside this transaction
    await Promise.all(
      orders.map((order) => {
        const addedQty = fillIncrements.get(order.id) ?? 0;
        const updatedFilledQty = Number(order.filledQty) + addedQty;
        const isFullfilled = updatedFilledQty >= Number(order.qty);

        return tx.order.update({
          where: { id: order.id },
          data: {
            filledQty: updatedFilledQty.toString(),
            status: isFullfilled ? "FILLED" : "PARTIALLY_FILLED",
          },
        });
      }),
    );
  });
}

// this is handel the accepted order
async function handleOrderAccepted(payload: Payloads.OrderAcceptedPayload) {
  const {
    userId,
    marketId,
    orderId,
    orderType,
    price,
    qty,
    timeInForce,
    reduceOnly,
    initialMargin,
    lockedMargin,
    orderSide,
    status,
  } = payload;

  // now to actualyy add that order to primsma

  await prisma.order.upsert({
    where: { id: orderId },
    update: {},

    create: {
      id: orderId,
      userId,
      marketId,

      orderType,
      orderSide,

      price,
      qty,

      timeInForce,
      reduceOnly,

      initialMargin,
      lockedMargin,

      status: status ?? "OPEN",
    },
  });

  console.log(`the order is persistaed as ${orderId}`);
}
// this is the endpoint to cancell order here
async function handleOrderCancelled(payload: Payloads.OrderCancelledPayload) {
  const { orderId } = payload;

  await prisma.order.update({
    where: { id: orderId },
    data: {
      status: "CANCELLED",
    },
  });
}

async function closeUserPositionsAndOrders(userId: string, marketId: string) {
  await prisma.$transaction([
    // here we zero out any active positions that the user might have
    prisma.position.updateMany({
      where: { userId, marketId },
      data: {
        size: "0",
        liquidationPrice: null,
      },
    }),

    // now to mark all the orders that the user have and set them to cancelled to the book
    prisma.order.updateMany({
      where: {
        userId,
        marketId,

        status: {
          in: ["OPEN", "PARTIALLY_FILLED"],
        },
      },
      data: {
        status: "CANCELLED",
      },
    }),
  ]);
}

async function handlePositionUpdated(payload: Payloads.PositionUpdatePayload) {
  const { userId, marketId, size, entryPrice, leverage, liquidationPrice } =
    payload;

  await prisma.position.upsert({
    where: {
      userId_marketId: {
        userId,
        marketId,
      },
    },
    update: {
      size: String(size ?? "0"),
      entryPrice: String(entryPrice ?? "0"),
      leverage: Number(leverage) || 0,
      liquidationPrice: liquidationPrice ?? null,
    },
    create: {
      userId,
      marketId,
      size: String(size ?? "0"),
      entryPrice: String(entryPrice ?? "0"),
      leverage: Number(leverage) || 0,
      liquidationPrice: liquidationPrice ?? null,
    },
  });
}
// the code below is used to handel the liquadation of postions

async function handlePositionLiquidated(
  payload: Payloads.PositionLiquidatedPayload,
) {
  const { marketId, userId } = payload;

  // we have an helper function that will assit us to make decisions

  await closeUserPositionsAndOrders(userId, marketId);
  console.log("The users postions and orders are wiped out bro ");
}

async function handlePositionBankrupt(
  payload: Payloads.PositionBankruptPayload,
) {
  const { marketId, userId } = payload;

  // we have the positions that will make decisions for us

  await closeUserPositionsAndOrders(userId, marketId);
  console.log("The users position is liquadated broo ");
}

async function handleMarketCreated(payload: Payloads.MarketCreatedPayload) {
  const { marketId, tickSize, stepSize, symbol, slug, baseToken } = payload;

  // we have destructured all the properties from the market

  await prisma.market.upsert({
    where: { symbol },
    update: { baseToken, tickSize, stepSize },

    create: {
      id: marketId,
      symbol,
      baseToken,
      tickSize,
      stepSize,
      slug: slug.toString(),
    },
  });
}



async function handleWalletUpdate(payload: Payloads.WalletTransactionPayload) {
  //destructing the payload here

  const { userId, amountAvail, amountLocked } = payload;

  // now we have to use these things to make the operation possible

  await prisma.wallet.upsert({
    where: { userId },

    update: {
      amountAvail: String(amountAvail),
      amountLocked: String(amountLocked),
    },

    create: {
      userId: userId,
      amountAvail: String(amountAvail),
      amountLocked: String(amountLocked),
    },
  });

  // this has the ;logic for the wallet incerments
}

startWorker().catch((err) => {
  console.error("fatal startup error broo", err);
  process.exit(1); // exit with failure here
});
