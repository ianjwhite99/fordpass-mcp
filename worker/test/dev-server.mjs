/** Runs the Worker with `wrangler dev` against the mock, with empty storage. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ADMIN_KEY = "test-admin-key-that-is-long-enough-1234";

export async function startWorker(fordUrl, port = 8799) {
  const origin = `http://localhost:${port}`;
  const state = mkdtempSync(join(tmpdir(), "fordpass-worker-"));
  const vars = { PUBLIC_ORIGIN: origin, FORD_TEST_SERVER: fordUrl };
  const secrets = { ADMIN_KEY, TOKEN_KEY: randomBytes(32).toString("base64") };
  const args = ["wrangler", "dev", "--local", "--port", String(port), "--ip", "127.0.0.1", "--host", `localhost:${port}`, "--persist-to", state, "--show-interactive-dev-session=false"];
  for (const [k, v] of Object.entries(vars)) args.push("--var", `${k}:${v}`);
  const cwd = dirname(dirname(fileURLToPath(import.meta.url)));
  const child = spawn("npx", args, { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, ...secrets, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" } });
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
