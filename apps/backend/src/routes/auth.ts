// [DEMO - ISOLATED] Helpers to reserve demo_ prefix & expire demo sessions
import { isDemoUsername } from "common/demo";
import { isPrismaUniqueError, prisma } from "db";
import { Router, type Response } from "express";
import jwt from "jsonwebtoken";
import { getJwtSecret } from "../config";
import { isDemoExpired } from "../demo/config";
// [/DEMO]
import { sendError } from "../http";
import { authMiddleware, getAuthenticatedUserId } from "../middleware/auth";
import { signinRateLimit, signupRateLimit } from "../middleware/rateLimit";
import { validateAuthBody } from "../validation";

export async function resolveMeSession(
  userId: string | undefined,
  res: Response,
  findUserById: (id: string) => Promise<{ id: string; username: string } | null>,
) {
  if (!userId) {
    return sendError(res, 401, "Unauthorized");
  }
  const user = await findUserById(userId);
  if (!user) {
    return sendError(res, 401, "Session is no longer valid");
  }
  return res.status(200).json({
    id: user.id,
    username: user.username,
  });
}

export const authRouter = Router();

authRouter.post("/signup", signupRateLimit, async (req, res) => {
  const parsed = validateAuthBody(req.body);
  if (!parsed.ok) {
    return sendError(res, parsed.status, parsed.message);
  }
  const { username, password } = parsed.data;

  // [DEMO - ISOLATED] Reserve demo_ prefix so real users cannot collide with demo cleanup
  if (isDemoUsername(username)) {
    return sendError(res, 400, "Username prefix 'demo_' is reserved");
  }
  // [/DEMO]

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

authRouter.post("/signin", signinRateLimit, async (req, res) => {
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
  return resolveMeSession(
    getAuthenticatedUserId(req) ?? undefined,
    res,
    async (id) => {
    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        username: true,
        createdAt: true,
        wallet: { select: { id: true } },
      },
    });
    if (!user) return null;
    // [DEMO - ISOLATED] Invalidate expired or purged demo_* sessions with 401
    if (
      isDemoUsername(user.username) &&
      (!user.wallet || isDemoExpired(user.username, user.createdAt))
    ) {
      return null;
    }
    // [/DEMO]
    return { id: user.id, username: user.username };
  });
});
