// seeds the two trading bot accounts directly into Postgres
import { disconnectDb, Prisma, prisma } from "db";
import { MM_USER_ID, TAKER_USER_ID } from "./config";

async function seedBots() {
	console.log("Seeding bot accounts into Postgres...");

	const bots = [
		{ id: MM_USER_ID, username: "bot_market_maker", balances: "10000000" },
		{ id: TAKER_USER_ID, username: "bot_retail_taker", balances: "500000" },
	];

	for (const bot of bots) {
		const existing = await prisma.user.findUnique({
			where: { id: bot.id },
		});

		if (!existing) {
			const dummyPassword = await Bun.password.hash("BotPassword123!");

			try {
				await prisma.user.create({
					data: {
						id: bot.id,
						username: bot.username,
						password: dummyPassword,
						wallet: {
							create: {
								amountAvail: bot.balances,
								amountLocked: "0",
							},
						},
					},
				});
				console.log(
					`[Seed] Created ${bot.username} with balance ${bot.balances}`,
				);
			} catch (err: unknown) {
				const isUniqueViolation =
					(err instanceof Prisma.PrismaClientKnownRequestError ||
						(typeof err === "object" && err !== null && "code" in err)) &&
					(err as { code?: unknown }).code === "P2002";
				if (!isUniqueViolation) throw err;
				console.log(`[Seed] ${bot.username} already exists, skipping`);
			}
		}
	}

	console.log("Bot accounts ready!");
}

let exitCode = 0;

try {
	await seedBots();
} catch (err) {
	console.error("Failed to seed bots:", err);
	exitCode = 1;
} finally {
	await disconnectDb();
}

process.exit(exitCode);
