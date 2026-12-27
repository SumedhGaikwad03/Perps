import { Router } from "express";
import { sendError } from "../http";
import { authMiddleware, requireUserId } from "../middleware/auth";
import { collateralRateLimit } from "../middleware/rateLimit";
import { dispatchLoopback } from "../services/loopback";
import { validateCollateralBody } from "../validation";

export const collateralRouter = Router();

collateralRouter.post(
  "/onRamp",
  authMiddleware,
  collateralRateLimit,
  async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const validation = validateCollateralBody(req.body, "Invalid amount");
  if (!validation.ok) {
    return sendError(res, validation.status, validation.message);
  }

  const rpc = await dispatchLoopback(
    res,
    {
      messageType: "ON_RAMP",
      amount: validation.data.amount,
      userId,
    },
    {
      defaultRejectionMessage: "Deposit rejected by engine",
    },
  );
  if (!rpc.ok) return;

  return res.status(200).json({
    // keep trailing space for existing integration test check
    message: "onramp is done ",
    result: rpc.data,
  });
});

collateralRouter.post(
  "/offRamp",
  authMiddleware,
  collateralRateLimit,
  async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const validation = validateCollateralBody(
    req.body,
    "Invalid withdrawal amount",
  );
  if (!validation.ok) {
    return sendError(res, validation.status, validation.message);
  }

  const rpc = await dispatchLoopback(
    res,
    {
      messageType: "OFF_RAMP",
      userId,
      amount: validation.data.amount,
    },
    {
      defaultRejectionMessage: "Withdrawal rejected by engine",
      includeResultOnReject: true,
    },
  );
  if (!rpc.ok) return;

  return res.status(200).json({
    message: "The money is withdrawn successfully",
    result: rpc.data,
  });
});
