import { safeDecimal, toDecimalOrZero, type toEngine } from "common";
import { adjustBalance, getBalance } from "../state/balances";
import { publishUserSnapshot } from "../state/userSnapshot";
import { flushDbEvents } from "../streams/publisher";
import { rejectAndAck, replyAndAck } from "../streams/replies";
import type { DbEventEntry, EngineAckClient } from "../types";

export async function handleOnRamp(
  command: Extract<toEngine, { messageType: "ON_RAMP" }>,
  loopbackId: string,
  streamEntryId: string,
  clientRead: EngineAckClient,
): Promise<void> {
  const { userId, amount } = command;
  const dAmount = safeDecimal(amount);

  if (!dAmount || dAmount.lte(0)) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      "AMOUNT_IS_TOO_LOW",
    );
    return;
  }

  const dbEvents: DbEventEntry[] = [];
  const updated = adjustBalance(userId, { availDelta: dAmount }, dbEvents);

  await flushDbEvents(dbEvents);
  publishUserSnapshot(userId);

  await replyAndAck(clientRead, streamEntryId, loopbackId, "SUCCESS", {
    userId,
    available_bal: updated.available_bal,
    locked_bal: updated.locked_bal,
  });
}

export async function handleOffRamp(
  command: Extract<toEngine, { messageType: "OFF_RAMP" }>,
  loopbackId: string,
  streamEntryId: string,
  clientRead: EngineAckClient,
): Promise<void> {
  const { userId, amount } = command;
  const dAmountToDeduct = safeDecimal(amount);

  if (!dAmountToDeduct || dAmountToDeduct.lte(0)) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      "INVALID_WITHDRAW_AMOUNT",
    );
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
}
