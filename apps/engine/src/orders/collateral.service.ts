import type { toEngine } from "common";
import type { DbEventEntry, EngineAckClient } from "../types";
import { safeDecimal, toDecimalOrZero } from "../utils/decimal";
import {
  adjustBalance,
  getBalance,
  publishUserSnapshot,
} from "../state";
import { flushDbEvents } from "../streams/publisher";
import { rejectAndAck, replyAndAck } from "../streams/replies";

// we pass four things to the redis client namely the 
//1. command "narrowerd down" 2. loopbackid 3. streamEntry cliend read 
export async function handleOnRamp(
  command: Extract<toEngine, { messageType: "ON_RAMP" }>,
  loopbackId: string,
  streamEntryId: string,
  clientRead: EngineAckClient,
): Promise<void> {
      // extarct the info from the command

      const { userId, amount } = command;

      // parse deposit amount in Decimal so floating point rounding never corrupts collateral bro
      const dAmount = safeDecimal(amount);

      // now we have to move ahead the as we nw have to amount

      if (!dAmount || dAmount.lte(0)) {
        console.log("The amount is too low ");
        await rejectAndAck(clientRead, streamEntryId, loopbackId, "AMOUNT_IS_TOO_LOW");
        return;
      }

      const dbEvents: DbEventEntry[] = [];
      const updated = adjustBalance(
        userId,
        { availDelta: dAmount },
        dbEvents,
      );

      console.log(
        `Engine has onrampeed the balances for this userid : ${userId} by  this amount ${dAmount.toString()}`,
      );

      // flush WALLET_UPDATE and final user balance hash together in one Redis multi() batch
      await flushDbEvents(dbEvents);

      // push full user snapshot so frontend updates wallet immediately without extra http poll bro
      publishUserSnapshot(userId);

      await replyAndAck(clientRead, streamEntryId, loopbackId, "SUCCESS", {
        userId,
        available_bal: updated.available_bal,
        locked_bal: updated.locked_bal,
      });
      return;
}

export async function handleOffRamp(
  command: Extract<toEngine, {messageType: "OFF_RAMP"}>,
  loopbackId: string,
  streamEntryId: string,
  clientRead: EngineAckClient,
): Promise<void> {

      // this is the way that we destructure the command that we just defined 
      const {userId , amount} = command ;

      const dAmountToDeduct = safeDecimal(amount);

      if (!dAmountToDeduct || dAmountToDeduct.lte(0)) {
        await rejectAndAck(clientRead, streamEntryId, loopbackId, "INVALID_WITHDRAW_AMOUNT");
        return;
      }

      const currentBalances = getBalance(userId);

      if (!currentBalances) {
        await rejectAndAck(
          clientRead,
          streamEntryId,
          loopbackId,
          "THE_USER_BALNCES_DOES_NOT_EXIST_BRO",
        );
        return;
      }

      const dAvailBal = toDecimalOrZero(currentBalances.available_bal);
      if (dAvailBal.lt(dAmountToDeduct)) {
        await rejectAndAck(
          clientRead,
          streamEntryId,
          loopbackId,
          "BROO_YOU_DONT_HAVE_ENOUGH_BALANCE_WITHDRAW_BRO",
        );
        return;
      }

      const dbEvents: DbEventEntry[] = [];
      adjustBalance(userId, { availDelta: dAmountToDeduct.neg() }, dbEvents);

      await flushDbEvents(dbEvents);

      publishUserSnapshot(userId);

      await replyAndAck(
        clientRead,
        streamEntryId,
        loopbackId,
        "SUCCESS",
        "THE_AMOUNT_WAS_TRANSFERED_BRO",
      );
      return; 
}

