import { prisma } from "db";
import { Router } from "express";
import jwt from "jsonwebtoken";
import { getJwtSecret } from "../config";
import { authMiddleware } from "../middleware/auth";
import {
  isPrismaUniqueError,
  resolveMeSession,
  sendError,
  validateAuthBody,
} from "../validation";

export const authRouter = Router();

authRouter.post("/signup", async (req, res) => {
  const parsed = validateAuthBody(req.body);
  if (!parsed.ok) {
    return sendError(res, parsed.status, parsed.message);
  }
  const { username, password } = parsed.data;

  // fast duplicate check before paying the password hash cost
  const userExist = await prisma.user.findUnique({
    where: { username },
    select: { id: true },
  });

  if (userExist) {
    return sendError(res, 409, "Username already exists");
  }

  const hashPassword = await Bun.password.hash(password);

  try {
    const response = await prisma.user.create({
      data: {
        username,
        password: hashPassword,
        wallet: {
          create: {
            amountAvail: "0",
            amountLocked: "0",
          },
        },
      },
    });

    return res.status(201).json({
      id: response.id,
      message: "Account created successfully",
    });
  } catch (err: unknown) {
    // handle concurrent duplicate signup cleanly instead of throwing 500
    if (isPrismaUniqueError(err)) {
      return sendError(res, 409, "Username already exists");
    }
    throw err;
  }
});

authRouter.post("/signin", async (req, res) => {
  const parsed = validateAuthBody(req.body);
  if (!parsed.ok) {
    return sendError(res, parsed.status, parsed.message);
  }
  const { username, password } = parsed.data;

  const user = await prisma.user.findUnique({
    where: { username },
  });

  if (!user) {
    return sendError(res, 401, "Invalid username or password");
  }

  const isPasswordValid = await Bun.password.verify(password, user.password);
  if (!isPasswordValid) {
    return sendError(res, 401, "Invalid username or password");
  }

  // issue an 8h jwt so protected trading requests stay scoped to user.id
  const token = jwt.sign({ userId: user.id }, getJwtSecret(), {
    expiresIn: "8h",
  });

  return res.status(200).json({
    id: user.id,
    token,
  });
});

// verifies JWT session against Postgres so client auto-logs out after DB resets or deleted users
authRouter.get("/me", authMiddleware, async (req, res) => {
  return resolveMeSession(req.userId, res, (id) =>
    prisma.user.findUnique({
      where: { id },
      select: { id: true, username: true },
    }),
  );
});
