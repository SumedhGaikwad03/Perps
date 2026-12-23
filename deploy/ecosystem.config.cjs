const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

function bunService(name, appDir, killTimeoutMs) {
	return {
		name,
		cwd: path.join(ROOT, appDir),
		script: "bun",
		args: ["run", "--env-file=../../.env", "index.ts"],
		interpreter: "none",
		instances: 1,
		exec_mode: "fork",
		autorestart: true,
		max_restarts: 20,
		min_uptime: "5s",
		restart_delay: 2000,
		kill_timeout: killTimeoutMs,
		merge_logs: true,
		time: true,
	};
}

module.exports = {
	apps: [
		// Single-process matching engine: allow time for shutdown snapshot flush.
		bunService("perps-engine", "apps/engine", 8000),
		// DB events worker: TX_TIMEOUT_MS (15s) + BATCH_BLOCK_MS (2s).
		bunService("perps-db-events", "apps/db-events", 18000),
		bunService("perps-backend", "apps/backend", 12000),
		bunService("perps-ws", "apps/ws", 5000),
	],
};
