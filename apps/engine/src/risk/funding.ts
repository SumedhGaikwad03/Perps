import { purgeUserOrderFromBook, executeReverseCloseOrder } from "../orders";
import {
  getOrderBooksCount,
  getAllOrderBooks,
  getMarkPrice,
  getAllPositions,
  getPosition,
  getBalance,
  setPosition,
  setBalance,
  setPredictedFundingRate,
  mirrorOrderBookDepth,
  publishUserSnapshot,
} from "../state";
import { computeLiquidationPrice } from "../positions";
import { publisher } from "../streams/publisher";
import { adlPosition } from "./adl";
import { withEngineLock } from "../utils/engineLock";
import { drawFromInsuranceFund } from "./insurance";

// stores periodic (perp - mark) / mark samples per market so one last-minute trade cant swing the whole hour bro
const premiumSamples = new Map<string, number[]>();

function recordFundingSample() {
  // this section gets pooled every 10 sec 
  if (getOrderBooksCount() === 0) return;

  for (const [marketKey, orderbook] of getAllOrderBooks()) {
    const perpPrice = orderbook.lastTradedPrice;
    const rawPrice = getMarkPrice(orderbook.baseToken);
    if (!rawPrice) continue;

    const markPrice = parseFloat(rawPrice);
    if (
      !Number.isFinite(perpPrice) ||
      perpPrice <= 0 ||
      !Number.isFinite(markPrice) ||
      markPrice <= 0
    ) {
      continue;
    }

    const spotPremium = (perpPrice - markPrice) / markPrice;
    const list = premiumSamples.get(marketKey) || [];
    list.push(spotPremium);
    // cap samples per market at 360 (1 hour at 10s intervals)
    if (list.length > 360) list.shift();
    // here the list an array of the samples in the list 
    premiumSamples.set(marketKey, list);

    // compute running twap and mirror into depth snapshot so ui displays the exact engine rate bro
    const avg = list.reduce((acc, v) => acc + v, 0) / list.length;
    const clamped = Math.min(Math.max(avg, -0.0005), 0.0005);
    // this is the place where we actully set the funding rate here 
    setPredictedFundingRate(marketKey, clamped.toFixed(6));
    mirrorOrderBookDepth(marketKey);
  }
} 



// this is the funtion is used for funding rate
// uses twap premium samples + 3-pass zero-sum collection, payout, and adl cleanup under the engine lock
export async function fundingRate() {
  // iterata over all the insalised prices in the market

  if (getOrderBooksCount() == 0) {
    return;
  }

  await withEngineLock(async () => {
    if (getOrderBooksCount() == 0) return;

    for (const [marketKey, orderbook] of getAllOrderBooks()) {
      // now we have to ierate over the entrire market one by one

      const perpPrice = orderbook.lastTradedPrice;

      const rawPrice = getMarkPrice(orderbook.baseToken);

      if (!rawPrice) continue;

      const markPrice = parseFloat(rawPrice);

      if (
        !Number.isFinite(perpPrice) ||
        perpPrice <= 0 ||
        !Number.isFinite(markPrice) ||
        markPrice <= 0
      ) {
        continue;
      }

      // use twap over the past hour if we collected samples, otherwise fall back to current spot premium bro
      const samples = premiumSamples.get(marketKey);
      let premiumRate = 0;
      if (samples && samples.length > 0) {
        const sum = samples.reduce((acc, v) => acc + v, 0);
        premiumRate = sum / samples.length;
        premiumSamples.set(marketKey, []);
        setPredictedFundingRate(marketKey, "0");
        mirrorOrderBookDepth(marketKey);
      } else {
        premiumRate = markPrice > 0 ? (perpPrice - markPrice) / markPrice : 0;
      }

      //now we have to find who pays who

      premiumRate = Math.min(Math.max(premiumRate, -0.0005), 0.0005);

      if (premiumRate === 0) {
        continue;
      }

      let totalCollected = 0;

      // these two sections here is the same as the two maps as one of the map is defined as the users who will receive the payment for 
      // funding rate and the other will be the one that are already bankrupt 
      const recievers: Array<{ userId: string; paymentValue: number }> = [];
      const bankruptQueue: Array<{
        posKey: string;
        userId: string;
        marketId: string;
        side: "LONG" | "SHORT";
        qty: string;
        badDebt: number;
      }> = [];

      const affectedFundingUsers = new Set<string>();

      // now as we have the preminum rate we now have to iterate
      for (const [postionKey, pos] of Array.from(getAllPositions())) {
        if (pos.marketId != marketKey) {
          continue;
        }

        const qty = parseFloat(pos.qty);

        if (qty <= 0) {
          continue;
        }

        const notinalValue = qty * markPrice;
        const paymentValue = notinalValue * Math.abs(premiumRate);

        // this line of code determines is the curret user is payable
        const isPayer =
          premiumRate > 0 ? pos.side === "LONG" : pos.side === "SHORT";

        if (!isPayer) {
          recievers.push({ userId: pos.userId, paymentValue });
          continue;
        }

        const userBal = getBalance(pos.userId);

        if (!userBal) {
          continue;
        }

        let currentAvail = parseFloat(userBal.available_bal);
        let currentLocked = parseFloat(userBal.locked_bal);

        // simple claculation for the user as we just deduct the balance from the user 
        if (currentAvail >= paymentValue) {
          currentAvail -= paymentValue;
          totalCollected += paymentValue;
        }
        // the payee does not have enough to pay the other peer
        else {
          const shortfall = paymentValue - currentAvail;

          // to recover this shortfall form the paymets margin we have to do this

          // exhaust his current available
          currentAvail = 0;

          const currentMargin = parseFloat(pos.margin);

          // scoop the req from the margin now 
          if (currentMargin > shortfall) {
            totalCollected += paymentValue;
            const newMargin = currentMargin - shortfall;
            pos.margin = newMargin.toString();
            // by reducing the margin we are actually increasing the users leverage and makeing the position more vulnerable to
            // the risk for liquation as  leverage = notional/margin
            // we updated the position here

            // we should not remove the balance from the locked bal as that  balance is supposed to be deduted from 
            // the postion margin ; technically not deducted but assumed that it was deducted on a monitary bases 
            //currentLocked = Math.max(0, currentLocked);
   
            const newLeverage = (notinalValue / newMargin).toFixed(2);
            const newLiqPrice = computeLiquidationPrice(
              pos.side,
              pos.entryPrice,
              newLeverage,
            );
            pos.leverage = newLeverage;
            pos.liquidationPrice = newLiqPrice;
            setPosition(postionKey, pos);

            await publisher.xAdd("db-events", "*", {
              eventType: "POSITION_UPDATED",
              payload: JSON.stringify({
                userId: pos.userId,
                marketId: pos.marketId,
                size: pos.side === "LONG" ? pos.qty : `-${pos.qty}`,
                entryPrice: pos.entryPrice,
                leverage: Number(newLeverage),
                liquidationPrice: newLiqPrice,
              }),
            });
          } else {
            // if even the marigin is not enough then its bad debt wee have to cover it form our side , or we just 
            // remove the users orders from the order book and then see if the locked balced that the user had is enough or not 
            // this function clears the order book for the resting orders and then gives us the total colleted amout 
            const collectedAmount = await purgeUserOrderFromBook(pos.userId, pos.marketId, orderbook);

            currentLocked = Math.max(0, currentLocked - collectedAmount);

            // this is how money uses still owes 
            const unpaidAfterMargin = shortfall - currentMargin;

            const recovered = Math.min(collectedAmount, unpaidAfterMargin);

            // this is the money that the user did not had 
            const badDebt = unpaidAfterMargin - recovered;

            // we also set the colleted amount here 
            currentAvail = collectedAmount - recovered;

            // this is the total value colleted form the user 
            totalCollected += Math.max(0, paymentValue - badDebt);

            pos.margin = "0";
            setPosition(postionKey, pos);
            // defer closing & POSITION_BANKRUPT to Pass 3 as this is hte user that is bankrupt 
            bankruptQueue.push({
              posKey: postionKey,
              userId: pos.userId,
              marketId: pos.marketId,
              side: pos.side,
              qty: pos.qty,
              badDebt,
            });
          }
        }

        setBalance(pos.userId, {
          available_bal: currentAvail.toString(),
          locked_bal: currentLocked.toString(),
        });
        affectedFundingUsers.add(pos.userId);

        // time to persisit this data to the db
        await publisher.xAdd("db-events", "*", {
          eventType: "WALLET_UPDATE",
          payload: JSON.stringify({
            userId: pos.userId,
            amountAvail: currentAvail.toString(),
            amountLocked: currentLocked.toString(),
          }),
        });
      }

      // this is the  loop to count how much payement we have to pay 
      const totalOwed = recievers.reduce((sum, r) => sum + r.paymentValue, 0);

      // if bankrupt payers left a funding hole, pull from our exchange reserve first so winners dont get haircut bro
      const fundingShortfall = Math.max(0, totalOwed - totalCollected);
      if (fundingShortfall > 0) {
        const coveredByReserve = await drawFromInsuranceFund(fundingShortfall);
        totalCollected += coveredByReserve;
        if (coveredByReserve > 0) {
          console.warn(
            `[INSURANCE_FUND] covered $${coveredByReserve.toFixed(4)} funding bad debt in ${marketKey}`,
          );
        }
      }

      const payoutScale =
        totalOwed > 0 && totalCollected > 0
          ? Math.min(1, totalCollected / totalOwed)
          : 0;

      if (payoutScale > 0) {
        for (const r of recievers) {
          const receverBal = getBalance(r.userId);
          if (!receverBal) continue;

          const actualCredit = r.paymentValue * payoutScale;
          const newAvail = parseFloat(receverBal.available_bal) + actualCredit;

          setBalance(r.userId, {
            available_bal: newAvail.toString(),
            locked_bal: receverBal.locked_bal,
          });
          affectedFundingUsers.add(r.userId);

          await publisher.xAdd("db-events", "*", {
            eventType: "WALLET_UPDATE",
            payload: JSON.stringify({
              userId: r.userId,
              amountAvail: newAvail.toString(),
              amountLocked: receverBal.locked_bal,
            }),
          });
        }
      }

      // PASS 3: close bankrupt positions (Reverse Order -> ADL fallback)
      for (const item of bankruptQueue) {
        // this the adl fall back now 
        await executeReverseCloseOrder({
          userId: item.userId,
          marketId: item.marketId,
          qty: item.qty,
          limitPrice: rawPrice,
        });

        const remaining = getPosition(item.posKey);
        if (remaining && parseFloat(remaining.qty) > 0) {
          await adlPosition(remaining, markPrice);
        }

        await publisher.xAdd("db-events", "*", {
          eventType: "POSITION_BANKRUPT",
          payload: JSON.stringify({
            userId: item.userId,
            marketId: item.marketId,
            side: item.side,
            qty: item.qty,
            badDebt: item.badDebt,
            reason: "FUNDING_INSOLVANCY",
          }),
        });

        console.warn(
          `[FUNDING_INSOLVANCY] has happend for this ${item.userId} in the market ${item.marketId} for ${item.badDebt}`,
        );
      }

      // push fresh wallet/position snapshots for all non-bot users touched by this funding tick bro
      for (const uid of affectedFundingUsers) {
        publishUserSnapshot(uid);
      }
    }
  });
}

// thisi is used to start the funding rate poller aligned to the top of every utc hour (matching the ui countdown)
export function startFundingRatePoller() {
  // sample perp vs mark spread every 10s for twap calculation
  setInterval(() => {
    recordFundingSample();
  }, 10_000);

  const scheduleNextHour = () => {
    const msPerHour = 60 * 60 * 1000;
    const msUntilNextHour = msPerHour - (Date.now() % msPerHour);

    setTimeout(async () => {
      try {
        await fundingRate();
      } catch (err) {
        console.log("funding rate poller erroe", err);
      } finally {
        scheduleNextHour();
      }
    }, msUntilNextHour);
  };

  scheduleNextHour();
}