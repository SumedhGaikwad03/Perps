
import { Router } from "express";
import { isLoopbackRejected, loopback } from "../loopback";
import { authmiddleware } from "../middleWare/authMiddleware";
import {
  sendError,
  validateCancelOrderInput,
  validateCreateOrderBody,
  validateExitPositionBody,
} from "../validation";

export const orderRouter = Router();

orderRouter.post(`/order`, authmiddleware, async (req, res) => {
  try {
    const userId = req.userId;
    if (!userId) {
      return sendError(res, 401, "Unauthorized");
    }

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

    // generate an order id that propagates through engine matching and DB persistence
    const orderId = Bun.randomUUIDv7();

    const queuedLoopBackResponse = await loopback({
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
    });

    if (isLoopbackRejected(queuedLoopBackResponse)) {
      const isMarketMissing =
        queuedLoopBackResponse.error === "MARKET_NOT_FOUND_BRO";
      return sendError(
        res,
        isMarketMissing ? 404 : 400,
        queuedLoopBackResponse.error,
      );
    }

    return res.status(200).json({
      orderId,
      message: "The engine has replayed with this",
      result: queuedLoopBackResponse,
    });
  } catch (error) {
    console.log(`There was a error creating the order as ${error}`);
    return sendError(res, 500, "Internal Server Error", String(error));
  }
});

orderRouter.delete(`/order/:orderId`, authmiddleware, async (req, res) => {
  try {
    const userId = req.userId;
    if (!userId) {
      return sendError(res, 401, "Unauthorized");
    }

    const validation = validateCancelOrderInput(req.params, req.body);
    if (!validation.ok) {
      return sendError(res, validation.status, validation.message);
    }

    const { orderId, marketId, side } = validation.data;

    const engineReply = await loopback({
      messageType: "CANCEL_ORDER",
      userId,
      orderId,
      marketId,
      side,
    });

    if (isLoopbackRejected(engineReply)) {
      return sendError(res, 404, engineReply.error);
    }

    return res.status(200).json({
      succes: true,
      message: "Order cancelled succesfully",
      result: engineReply,
    });
  } catch (error) {
    console.error("cancelled api order ", error);
    return sendError(res, 500, "Internal Server Error");
  }
});

// exitPosition submits an aggressive reduceOnly order for the user's position
orderRouter.post(`/exitPosition`, authmiddleware, async (req, res) => {
  try {
    const userId = req.userId;
    if (!userId) {
      return sendError(res, 401, "Unauthorized");
    }

    const validation = validateExitPositionBody(req.body);
    if (!validation.ok) {
      return sendError(res, validation.status, validation.message);
    }

    const { marketId, qty } = validation.data;
    const orderId = Bun.randomUUIDv7();

    const engineReply = await loopback({
      messageType: "EXIT_POSITION",
      userId,
      marketId,
      orderId,
      qty,
    });

    if (isLoopbackRejected(engineReply)) {
      return sendError(
        res,
        400,
        engineReply.error || "Exit position rejected",
      );
    }

    return res.status(200).json({
      orderId,
      message: "Exit position requested",
      result: engineReply,
    });
  } catch (error) {
    console.error("exit position error:", error);
    return sendError(res, 500, "Internal Server Error", String(error));
  }
});