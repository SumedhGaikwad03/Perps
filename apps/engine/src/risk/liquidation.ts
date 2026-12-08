import { DefaultMrr, liquadation_intervals } from "../config";
import { purgeUserOrderFromBook, executeReverseCloseOrder } from "../orders";
import {
  getPositionsCount,
  getMarkPricesCount,
  getAllPositions,
  getPosition,
  getOrderBook,
  getMarkPrice,
  getOrCreateBalance,
  setBalance,
  publishUserSnapshot,
} from "../state";
import { type DbEventEntry } from "../types";
import { publisher , flushDbEvents } from "../streams/publisher";
import { calculateUnrealizedPnl } from "../positions/pnl";
import { calculateMaintenanceMargin, calculateEquity } from "./margin";
import { adlPosition } from "./adl";
import { withEngineLock } from "../utils/engineLock";
import { creditInsuranceFund } from "./insurance";

// this is the function that is used for liqautating the positions
// instead of blindly deleting positions out of thin air we purge resting orders first,
// then submit an opposite order capped at bankruptcy price and fall back to adl if the book is empty
export async function sweepLiquadations() {
  if (getPositionsCount() === 0 || getMarkPricesCount() === 0) return;

  // this engine lock function doesnt let anyone interfear with the engine while it is process and chagine some thing in the 
  // engine itself 
  
  await withEngineLock(async () => {

    const dbEvents : DbEventEntry[] = []; 

    if (getPositionsCount() === 0 || getMarkPricesCount() === 0) return;

    // take a snapshot of keys first so adl mutating other positions in memory doesnt mess up the loop bro
    const positionEntries = Array.from(getAllPositions());

    for (const [posKey] of positionEntries) {
      // always re-read the live position in case an earlier adl in this same sweep already reduced or closed it
      const pos = getPosition(posKey);
      if (!pos) continue;

      const entryPrice = parseFloat(pos.entryPrice);
      const initialMargin = parseFloat(pos.margin);
      const book = getOrderBook(pos.marketId);

      if (!book) continue;
      const rawPrice = getMarkPrice(book.baseToken);

      if (!rawPrice) continue;

      const markPrice = parseFloat(rawPrice);

      if (!markPrice || markPrice <= 0) {
        continue;
      }

      const qty = parseFloat(pos.qty);

      if (qty <= 0) {
        continue;
      }

      const unRealaisedPnl = calculateUnrealizedPnl(
        pos.side,
        entryPrice,
        markPrice,
        qty,
      );

      // this is a cusion for the user as this much amount can be backed by the user here
      // as this is the total amount the user can handel
      const equity = calculateEquity(initialMargin, unRealaisedPnl);

      const maintainenceMargin = calculateMaintenanceMargin(
        qty,
        markPrice,
        DefaultMrr,
      );

      if (equity <= maintainenceMargin) {
        // 1. first remove all resting orders for this user from the book so he cant match with himself
        // and only unlock those resting orders from locked_bal (never subtract pos.margin from locked_bal bro)
        const cancelledOrderMargin = await purgeUserOrderFromBook(
          pos.userId,
          pos.marketId,
          book,
        );

        if (cancelledOrderMargin > 0) {
          const userBal = getOrCreateBalance(pos.userId);
          const currentAvail = parseFloat(userBal.available_bal);
          const currentLocked = parseFloat(userBal.locked_bal);

          const newAvail = currentAvail + cancelledOrderMargin;
          const newLocked = Math.max(0, currentLocked - cancelledOrderMargin);

          setBalance(pos.userId, {
            available_bal: newAvail.toString(),
            locked_bal: newLocked.toString(),
          });

          // push cancelled order margin unlock into the liquidation batch bro
          dbEvents.push({
            eventType: "WALLET_UPDATE",
            payload: {
              userId: pos.userId,
              amountAvail: newAvail.toString(),
              amountLocked: newLocked.toString(),
            },
          });
        }

        // snapshot free available balance before closing so we only scoop the position's leftover margin surplus, not unrelated wallet cash bro
        const availBeforeClose = parseFloat(
          getOrCreateBalance(pos.userId).available_bal,
        );

        // 2. compute bankruptcy price where position equity hits zero so we dont create bad debt on a thin book
        const bankruptcyPrice =
          pos.side === "LONG"
            ? Math.max(0.01, entryPrice - initialMargin / qty)
            : entryPrice + initialMargin / qty;

        // 3. try closing the position against the orderbook with a reverse limit ioc order at bankruptcy price
        await executeReverseCloseOrder({
          userId: pos.userId,
          marketId: pos.marketId,
          qty: pos.qty,
          limitPrice: bankruptcyPrice.toString(),
        });

        // if the book could not absorb all the qty then run adl against the winning opposite side
        // rem is the qty of the position here 
        const remainingPostion = getPosition(posKey);
        if (remainingPostion && parseFloat(remainingPostion.qty) > 0) {
          await adlPosition(remainingPostion, bankruptcyPrice);
        }

        // 4. if the book filled better than bankruptcy price, route that leftover maintenance margin surplus to the reserve fund
        const postCloseBal = getOrCreateBalance(pos.userId);
        const postCloseAvail = parseFloat(postCloseBal.available_bal);
        const liquidationSurplus = Math.max(0, postCloseAvail - availBeforeClose);

        if (liquidationSurplus > 0) {
          setBalance(pos.userId, {
            available_bal: availBeforeClose.toString(),
            locked_bal: postCloseBal.locked_bal,
          });

               dbEvents.push({
    eventType: "WALLET_UPDATE",
    payload: {
      userId: pos.userId,
      amountAvail: availBeforeClose.toString(),
      amountLocked: postCloseBal.locked_bal,
    },
  });

          dbEvents.push(...creditInsuranceFund(liquidationSurplus));
        }

        // 5. notify db-events so postgres marks any leftover orders cancelled and closes the position row
        dbEvents.push({
          eventType: "POSITION_LIQUIDATED",
          payload: {
            status: "SUCESSS",
            userId: pos.userId,
            marketId: pos.marketId,
            equity,
            mrr: maintainenceMargin,
            markPrice: getMarkPrice(book.baseToken),
          },
        });

        console.warn(
          `[LIQUIDATION] closed ${pos.userId} ${pos.side} ${pos.qty} in ${pos.marketId} (mark: ${rawPrice}, bankruptcy: ${bankruptcyPrice.toFixed(2)})`,
        );

        publishUserSnapshot(pos.userId);
      }
    }

    // flush all liquidation db-events once after scanning all positions bro
    await flushDbEvents(dbEvents);
  });
}

let isLiquidationSweeping = false;

// used to start the liquadation poller with overlap protection so slow ticks dont stack up bro
export function startLiquidationPoller() {
  setInterval(async () => {
    if (isLiquidationSweeping) return;
    isLiquidationSweeping = true;
    try {
      await sweepLiquadations();
    } catch (err) {
      console.log("There is a big error in liquadation  broo", err);
    } finally {
      isLiquidationSweeping = false;
    }
  }, liquadation_intervals);
}
