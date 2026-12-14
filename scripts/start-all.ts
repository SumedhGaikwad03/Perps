import { join } from "path";
import { mkdirSync, createWriteStream, type WriteStream } from "fs";
import net from "net";

const ROOT = join(import.meta.dir, "..");
const LOG_DIR = join(ROOT, "logs");

const args = new Set(process.argv.slice(2));
const VERBOSE = args.has("--verbose") || args.has("-v");
const TABS = args.has("--tabs") || args.has("--split");
const NO_BOTS = args.has("--no-bots");

interface ServiceDef {
  name: string;
  color: string;
  cwd: string;
  cmd: string[];
  port?: number;
}

const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const CYAN = "\x1b[36m";

const CORE_SERVICES: ServiceDef[] = [
  { name: "ENGINE", color: "\x1b[36m", cwd: join(ROOT, "apps/engine"), cmd: ["bun", "run", "index.ts"] },
  { name: "DB-EVENTS", color: "\x1b[35m", cwd: join(ROOT, "apps/db-events"), cmd: ["bun", "run", "index.ts"] },
  { name: "BACKEND", color: "\x1b[32m", cwd: join(ROOT, "apps/backend"), cmd: ["bun", "run", "index.ts"], port: 3000 },
  { name: "WS", color: "\x1b[33m", cwd: join(ROOT, "apps/ws"), cmd: ["bun", "run", "index.ts"], port: 3001 },
  { name: "WEB", color: "\x1b[34m", cwd: join(ROOT, "apps/web"), cmd: ["bun", "run", "dev"], port: 5173 },
];

const BOTS_SERVICE: ServiceDef = {
  name: "BOTS",
  color: "\x1b[31m",
  cwd: join(ROOT, "apps/bots"),
  cmd: ["bun", "run", "index.ts"],
};

// only surface errors, risk alerts, or startup lines in quiet mode so terminal stays clean bro
const IMPORTANT_LINE =
  /\b(error|failed|fatal|exception|unhandled|timeout|econnrefused)\b|\[LIQUIDATION\]|\[FUNDING_INSOLVANCY\]/i;

function checkHostPort(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host, timeout: 1000 });
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function isPortOpen(port: number, host?: string): Promise<boolean> {
  if (host) return checkHostPort(port, host);
  const [v4, v6] = await Promise.all([checkHostPort(port, "127.0.0.1"), checkHostPort(port, "::1")]);
  return v4 || v6;
}

async function ensureInfra() {
  const redisUp = await isPortOpen(6379);
  const pgUp = await isPortOpen(5435);

  if (!redisUp) {
    console.log(`${DIM}[INFRA] Starting perps-redis...${RESET}`);
    const res = Bun.spawnSync(["docker", "start", "perps-redis"], { stdout: "ignore", stderr: "inherit" });
    if (res.exitCode !== 0) {
      console.warn(`${RED}[INFRA] Could not start perps-redis (ensure Redis is on :6379)${RESET}`);
    }
  }

  if (!pgUp) {
    console.log(`${DIM}[INFRA] Starting perps-postgres...${RESET}`);
    const res = Bun.spawnSync(["docker", "start", "perps-postgres"], { stdout: "ignore", stderr: "inherit" });
    if (res.exitCode !== 0) {
      console.warn(`${RED}[INFRA] Could not start perps-postgres${RESET}`);
    }
  }
}

async function waitForPort(port: number, timeoutMs = 15000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isPortOpen(port)) return true;
    await Bun.sleep(300);
  }
  return false;
}

// open each service in its own Windows Terminal tab so logs stay completely separated
async function launchInTabs() {
  const services = NO_BOTS ? CORE_SERVICES : [...CORE_SERVICES, BOTS_SERVICE];
  const wtArgs: string[] = [];

  services.forEach((svc, idx) => {
    if (idx > 0) wtArgs.push(";");
    wtArgs.push(
      idx === 0 ? "new-tab" : "new-tab",
      "--title",
      svc.name,
      "-d",
      svc.cwd,
      "pwsh",
      "-NoExit",
      "-Command",
      svc.cmd.join(" "),
    );
  });

  const proc = Bun.spawn(["wt", ...wtArgs], {
    stdout: "inherit",
    stderr: "inherit",
    detached: true,
  });

  proc.unref();
  console.log(`${GREEN}[RUNNER] Opened ${services.length} Windows Terminal tabs:${RESET} ${services.map((s) => s.name).join(", ")}`);
  console.log(`${CYAN}[RUNNER] Terminal UI:${RESET} http://localhost:5173/`);
  process.exit(0);
}

const runningProcs: Array<{ name: string; proc: ReturnType<typeof Bun.spawn>; logStream: WriteStream }> = [];
let shuttingDown = false;

async function pipeStream(
  stream: ReadableStream<Uint8Array> | null,
  svc: ServiceDef,
  logStream: WriteStream,
  isErr: boolean,
) {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      logStream.write(chunk);

      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (VERBOSE || isErr || IMPORTANT_LINE.test(trimmed)) {
          const prefix = isErr ? `${RED}[${svc.name} ERR]${RESET}` : `${svc.color}[${svc.name}]${RESET}`;
          console.log(`${prefix} ${trimmed}`);
        }
      }
    }
    if (buffer.trim()) {
      logStream.write(buffer + "\n");
      if (VERBOSE || isErr || IMPORTANT_LINE.test(buffer)) {
        console.log(`${svc.color}[${svc.name}]${RESET} ${buffer.trim()}`);
      }
    }
  } catch {
    // closed on shutdown
  }
}

function startService(svc: ServiceDef) {
  const logPath = join(LOG_DIR, `${svc.name.toLowerCase()}.log`);
  const logStream = createWriteStream(logPath, { flags: "w" });

  const proc = Bun.spawn(svc.cmd, {
    cwd: svc.cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });

  runningProcs.push({ name: svc.name, proc, logStream });
  pipeStream(proc.stdout, svc, logStream, false);
  pipeStream(proc.stderr, svc, logStream, true);

  proc.exited.then((code) => {
    logStream.end();
    if (!shuttingDown) {
      console.error(`${RED}[${svc.name}] exited unexpectedly with code ${code} (see logs/${svc.name.toLowerCase()}.log)${RESET}`);
    }
  });
}

function killProcessTree(proc: ReturnType<typeof Bun.spawn>) {
  try {
    if (process.platform === "win32" && proc.pid) {
      // kill the full child tree on windows so bun/vite workers don't stay orphaned on :3000/:3001
      Bun.spawnSync(["taskkill", "/F", "/T", "/PID", String(proc.pid)], {
        stdout: "ignore",
        stderr: "ignore",
      });
    } else {
      proc.kill("SIGTERM");
    }
  } catch (err) {
    console.warn(`[RUNNER] Failed to stop ${svcNameOrFallback(proc)}:`, err);
  }
}

function svcNameOrFallback(proc: ReturnType<typeof Bun.spawn>): string {
  return proc.pid ? `pid ${proc.pid}` : "worker process";
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${DIM}[RUNNER] Stopping all Perps services...${RESET}`);
  for (const { proc, logStream } of runningProcs) {
    killProcessTree(proc);
    try {
      logStream.end();
    } catch (err) {
      console.warn("[RUNNER] Failed to close service log stream:", err);
    }
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGHUP", shutdown);
process.on("exit", () => {
  if (!shuttingDown) {
    shuttingDown = true;
    for (const { proc } of runningProcs) {
      killProcessTree(proc);
    }
  }
});

await ensureInfra();

if (TABS) {
  await launchInTabs();
}

mkdirSync(LOG_DIR, { recursive: true });
console.log(`${CYAN}[RUNNER] Starting Perps stack${RESET} ${DIM}(logs -> Perps/logs/*.log | use --tabs or --verbose anytime)${RESET}`);

for (const svc of CORE_SERVICES) {
  startService(svc);
}

const [apiReady, wsReady, webReady] = await Promise.all([
  waitForPort(3000),
  waitForPort(3001),
  waitForPort(5173),
]);

if (!NO_BOTS) {
  startService(BOTS_SERVICE);
}

console.log(`
${GREEN}Perps Stack Ready${RESET}
  Engine     : running  ${DIM}(logs/engine.log)${RESET}
  DB-Events  : running  ${DIM}(logs/db-events.log)${RESET}
  Backend    : ${apiReady ? GREEN + "http://localhost:3000" : RED + "starting..."} ${RESET} ${DIM}(logs/backend.log)${RESET}
  WebSocket  : ${wsReady ? GREEN + "ws://localhost:3001" : RED + "starting..."} ${RESET} ${DIM}(logs/ws.log)${RESET}
  Frontend   : ${webReady ? GREEN + "http://localhost:5173/" : RED + "starting..."} ${RESET} ${DIM}(logs/web.log)${RESET}
  Bots       : ${NO_BOTS ? DIM + "skipped (--no-bots)" : GREEN + "running"} ${RESET} ${NO_BOTS ? "" : DIM + "(logs/bots.log)" + RESET}

${DIM}Press Ctrl+C to stop all services.${RESET}
`);
