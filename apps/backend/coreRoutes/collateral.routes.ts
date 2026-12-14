import { Router } from "express";
import { isLoopbackRejected, loopback } from "../loopback";
import { authmiddleware } from "../middleWare/authMiddleware";
import { sendError, validateCollateralBody } from "../validation";

export const collateralRouter = Router();

collateralRouter.post("/onRamp", authmiddleware, async (req, res) => {
  try {
    const userId = req.userId;
    if (!userId) {
      return sendError(res, 401, "Unauthorized");
    }

    const validation = validateCollateralBody(req.body, "Invalid amount");
    if (!validation.ok) {
      return sendError(res, validation.status, validation.message);
    }

    const queuedLoopbackResponse = await loopback({
      messageType: "ON_RAMP",
      amount: validation.data.amount,
      userId,
    });

    if (isLoopbackRejected(queuedLoopbackResponse)) {
      return sendError(
        res,
        400,
        queuedLoopbackResponse.error || "Deposit rejected by engine",
      );
    }

    return res.status(200).json({
      message: "onramp is done ",
      result: queuedLoopbackResponse,
    });
  } catch (error) {
    console.log("There has been an Onramp error as  : ", error);
    return sendError(res, 500, "Internal Server Error", String(error));
  }
});

collateralRouter.post("/offRamp", authmiddleware, async (req, res) => {
  try {
    const userId = req.userId;
    if (!userId) {
      return sendError(res, 401, "Unauthorized");
    }

    const validation = validateCollateralBody(
      req.body,
      "Invalid withdrawal amount",
    );
    if (!validation.ok) {
      return sendError(res, validation.status, validation.message);
    }

    const queuedLoopBackResponse = await loopback({
      messageType: "OFF_RAMP",
      userId,
      amount: validation.data.amount,
    });

    if (isLoopbackRejected(queuedLoopBackResponse)) {
      return res.status(400).json({
        message: queuedLoopBackResponse.error || "Withdrawal rejected by engine",
        result: queuedLoopBackResponse,
      });
    }

    return res.status(200).json({
      message: "The money is withdrawn successfully",
      result: queuedLoopBackResponse,
    });
  } catch (error) {
    console.log("Error in offRamp:", error);
    return sendError(
      res,
      500,
      "Internal server error during withdrawal",
      String(error),
    );
  }
});
