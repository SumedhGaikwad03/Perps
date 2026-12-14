import { prisma } from "db";
import { getErrorMessage } from "common";
import { Router } from "express";
import jwt from "jsonwebtoken";
import { sendError, validateAuthBody } from "../validation";

export const authRouter = Router();

// there are all the auth endpoints in the project

authRouter.post("/signup", async (req, res) => {
  try {
    const parsed = validateAuthBody(req.body);
    if (!parsed.ok) {
      return sendError(res, parsed.status, parsed.message);
    }
    const { username, password } = parsed.data;

    // we check for dupicate username here in the database
    const userExist = await prisma.user.findUnique({
      where: {
        username,
      },
    });

    if (userExist) {
      return sendError(res, 409, "Username already exists");
    }

    //hash the password with bun
    const hashPassword = await Bun.password.hash(password);

    // this is db event that stoes the user object in the schema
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
  } catch (e: unknown) {
    console.error(e);
    return sendError(res, 500, "Internal Server Error", getErrorMessage(e));
  }
});

authRouter.post("/signin", async (req, res) => {
  try {
    const parsed = validateAuthBody(req.body);
    if (!parsed.ok) {
      return sendError(res, parsed.status, parsed.message);
    }
    const { username, password } = parsed.data;

    const User = await prisma.user.findUnique({
      where: {
        username,
      },
    });

    if (!User) {
      return sendError(res, 401, "Invalid username or password");
    }

    // we kinda de-hash the password to verify it with the given password by the user
    const isPasswordVaild = await Bun.password.verify(password, User.password);

    if (!isPasswordVaild) {
      return sendError(res, 401, "Invalid username or password");
    }

    const secret = process.env.JWT_SECRET;

    if (!secret) {
      throw new Error("JWT_SECRET is not configured");
    }

    // give user a signed token that is valid for 8h through which all the requests could be vaildated
    const token = jwt.sign(
      {
        // this is the data we are storing inside the token
        userId: User.id,
      },
      secret,
      { expiresIn: "8h" },
    );

    return res.status(200).json({
      id: User.id,
      token,
    });
  } catch (e: unknown) {
    console.error(e);
    return sendError(res, 500, "Internal Server Error", getErrorMessage(e));
  }
});

