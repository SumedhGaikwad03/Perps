const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

module.exports = {
	apps: [
		{
			name: "perps-bots",
			cwd: path.join(ROOT, "apps/bots"),
			script: "bun",
			args: ["run", "--env-file=../../.env", "index.ts"],
			interpreter: "none",
			instances: 1,
			exec_mode: "fork",
			autorestart: true,
			// Avoid restart loops when no markets exist yet in Postgres (bots exit cleanly with 0).
			stop_exit_codes: [0],
			max_restarts: 10,
			min_uptime: "10s",
			restart_delay: 3000,
			kill_timeout: 5000,
			merge_logs: true,
			time: true,
		},
	],
};
