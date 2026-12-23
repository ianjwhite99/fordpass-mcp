/** Runs the Worker with `wrangler dev` against the mock, with empty storage. */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** A port that nothing uses, so that two runs on one computer stay apart. */
const freePort = () => new Promise((resolve) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

export async function startWorker(fordUrl) {
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const state = mkdtempSync(join(tmpdir(), "fordpass-worker-"));
  const vars = { PUBLIC_ORIGIN: origin, FORD_TEST_SERVER: fordUrl, TOKEN_KEY: `test-${randomUUID()}` };
  const args = ["wrangler", "dev", "--local", "--port", String(port), "--ip", "127.0.0.1", "--host", `localhost:${port}`, "--persist-to", state, "--show-interactive-dev-session=false"];
  for (const [k, v] of Object.entries(vars)) args.push("--var", `${k}:${v}`);
  const cwd = dirname(dirname(fileURLToPath(import.meta.url)));
  const child = spawn("npx", args, { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" } });
  const server = { origin, state, log: "", stop: () => child.exitCode === null && process.kill(-child.pid, "SIGTERM") };
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (server.log += d));
  for (let i = 0; i < 200 && child.exitCode === null; i++) {
    try {
      await fetch(`${origin}/robots.txt`);
      return server;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  server.stop();
  throw new Error(`wrangler dev did not start:\n${server.log}`);
}
