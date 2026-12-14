import type * as Payloads from "common";

export type EventHandlerMap = {
  [K in Payloads.dbEvent]: (
    payload: Payloads.DbEventPayloadMap[K],
  ) => Promise<void>;
};

export interface StreamMessageEntry {
  id: string;
  message: Record<string, string>;
}

export interface CoalescedEntry<T> {
  id: string;
  supersededIds: string[];
  payload: T;
}
