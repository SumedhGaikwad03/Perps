import { Router } from "express";
import { sendError } from "../http";
import { authMiddleware, requireUserId } from "../middleware/auth";
import { tradingOrderRateLimit } from "../middleware/rateLimit";
import { dispatchLoopback } from "../services/loopback";
import {
  validateCancelOrderInput,
  validateCreateOrderBody,
  validateExitPositionBody,
} from "./orders.validation";

export const orderRouter = Router();

const CANCEL_NOT_FOUND_ERRORS = new Set([
  "MARKET_DOES_NOT_EXISTS_BRO",
  "THE_ORDER_WAS_NOT_FOUND_OR_FILLED",
]);

export function mapCancelRejectionStatus(error: string): number {
  return CANCEL_NOT_FOUND_ERRORS.has(error) ? 404 : 400;
}

orderRouter.post(
  "/order",
  authMiddleware,
  tradingOrderRateLimit,
  async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const validation = validateCreateOrderBody(req.body);
  if (!validation.ok) {
    return sendError(res, validation.status, validation.message);
  }

  const {
    marketId,
    qty,
    side,
    leverage,
    orderType,
    timeInForce,
    reduceOnly,
    price,
  } = validation.data;

  // generate orderId up front so engine matching and db persistence share one id
  const orderId = Bun.randomUUIDv7();

  const rpc = await dispatchLoopback(
    res,
    {
      messageType: "CREATE_ORDER",
      side,
      qty,
      leverage,
      orderId,
      orderType,
      price,
      timeInForce,
      reduceOnly,
      marketId,
      userId,
    },
    {
      mapRejectionStatus: (err) =>
        err === "MARKET_NOT_FOUND_BRO" ? 404 : 400,
    },
  );
  if (!rpc.ok) return;

  return res.status(200).json({
    orderId,
    message: "The engine has replayed with this",
    result: rpc.data,
  });
});

orderRouter.delete(
  "/order/:orderId",
  authMiddleware,
  tradingOrderRateLimit,
  async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const validation = validateCancelOrderInput(req.params, req.body);
  if (!validation.ok) {
    return sendError(res, validation.status, validation.message);
  }

  const { orderId, marketId, side } = validation.data;

  const rpc = await dispatchLoopback(
    res,
    {
      messageType: "CANCEL_ORDER",
      userId,
      orderId,
      marketId,
      side,
    },
    {
      mapRejectionStatus: mapCancelRejectionStatus,
    },
  );
  if (!rpc.ok) return;

  return res.status(200).json({
    // keep "succes" wire key for existing test and bot assertions
    succes: true,
    message: "Order cancelled successfully",
    result: rpc.data,
  });
});

// submits an aggressive reduceOnly order for the user's open position
orderRouter.post(
  "/exitPosition",
  authMiddleware,
  tradingOrderRateLimit,
  async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const validation = validateExitPositionBody(req.body);
  if (!validation.ok) {
    return sendError(res, validation.status, validation.message);
  }

  const { marketId, qty } = validation.data;
  const orderId = Bun.randomUUIDv7();

  const rpc = await dispatchLoopback(
    res,
    {
      messageType: "EXIT_POSITION",
      userId,
      marketId,
      orderId,
      qty,
    },
    {
      defaultRejectionMessage: "Exit position rejected",
    },
  );
  if (!rpc.ok) return;

  return res.status(200).json({
    orderId,
    message: "Exit position requested",
    result: rpc.data,
  });
});
