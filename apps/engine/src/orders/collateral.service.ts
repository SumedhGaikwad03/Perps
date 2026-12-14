import type { toEngine } from "common";
import type { EngineAckClient } from "../types";
import { safeDecimal, toDecimalOrZero } from "../utils/decimal";
import { STREAM_KEY, ENGINE_GROUP } from "../config";
import {
  getOrCreateBalance,
  getBalance,
  setBalance,
  publishUserSnapshot,
} from "../state";
import { flushDbEvents, publisher } from "../streams/publisher";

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

        await publisher.xAdd("to-backend", "*", {
          loopbackId,
          status: "REJECTED",
          data: "",
          error: "AMOUNT_IS_TOO_LOW",
        });

        // every rejected or passed requets must be ack by the engine
        await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
        return;
      }

      const currentBalances = getOrCreateBalance(userId);

      const newBalance = toDecimalOrZero(currentBalances.available_bal)
        .plus(dAmount)
        .toString();

      setBalance(userId, {
        available_bal: newBalance,
        locked_bal: currentBalances.locked_bal,
      });

      console.log(
        `Engine has onrampeed the balances for this userid : ${userId} by  this amount ${dAmount.toString()}`,
      );

      await publisher.xAdd("to-backend", "*", {
        loopbackId: loopbackId,
        status: "SUCCESS",
        data: JSON.stringify({
          userId,
          available_bal: newBalance,
          locked_bal: currentBalances.locked_bal,
        }),
        error: "",
      });

      // flush WALLET_UPDATE and final user balance hash together in one Redis multi() batch
      await flushDbEvents([
        {
          eventType: "WALLET_UPDATE",
          payload: {
            userId,
            amountAvail: newBalance,
            amountLocked: currentBalances.locked_bal,
          },
        },
      ]);

      // push full user snapshot so frontend updates wallet immediately without extra http poll bro
      publishUserSnapshot(userId);

      await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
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
        await publisher.xAdd("to-backend", "*", {
          loopbackId,
          status: "REJECTED",
          data: "",
          error: "INVALID_WITHDRAW_AMOUNT",
        });
        await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
        return;
      }

      const currentBalances = getBalance(userId);

      


      if(!currentBalances){

        await publisher.xAdd("to-backend","*",{
          loopbackId,
          status : "REJECTED",
          data : "",
          error : "THE_USER_BALNCES_DOES_NOT_EXIST_BRO",
        });
        await clientRead.xAck(STREAM_KEY,ENGINE_GROUP,streamEntryId);
     return;
      }

      const dAvailBal = toDecimalOrZero(currentBalances.available_bal);
      if (dAvailBal.lt(dAmountToDeduct)) {
        await publisher.xAdd("to-backend","*",{
          loopbackId,
          status : "REJECTED",
          data : "",
          error : "BROO_YOU_DONT_HAVE_ENOUGH_BALANCE_WITHDRAW_BRO"
        });
        await clientRead.xAck(STREAM_KEY,ENGINE_GROUP,streamEntryId);
     return;

      }

      const newAvailBal = dAvailBal.minus(dAmountToDeduct).toString();

      setBalance(userId, {
        available_bal: newAvailBal,
        locked_bal: currentBalances!.locked_bal,
      });

      await flushDbEvents([
        {
          eventType: "WALLET_UPDATE",
          payload: {
            userId,
            amountAvail: newAvailBal,
            amountLocked: currentBalances!.locked_bal,
          },
        },
      ]);

      await publisher.xAdd("to-backend", "*", {
        loopbackId,
        status: "SUCCESS",
        error: "",
        data: "THE_AMOUNT_WAS_TRANSFERED_BRO",
      });

      publishUserSnapshot(userId);

      await clientRead.xAck(STREAM_KEY,ENGINE_GROUP,streamEntryId);
     return; 
}

