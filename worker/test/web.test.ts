/** The Worker's entry point as deployed: refusing to run without its secrets, and the owner's page. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { Registry } from "../src/registry";
import { Browser } from "./browser.mjs";
import { fakeState } from "./fake-workers";

const ORIGIN = "https://fordpass.example";
const ADMIN_KEY = "Any long random text! From a password manager";
let registry: Registry;
let env: Env;
let storageUses: number;

const send = (settings: Env, path: string, init?: RequestInit): Promise<Response> =>
  worker.fetch(new Request(ORIGIN + path, init), settings, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);

beforeEach(() => {
  const secrets = { TOKEN_KEY: "x".repeat(32), ADMIN_KEY };
  storageUses = 0;
  env = { PUBLIC_ORIGIN: ORIGIN, ...secrets, OAUTH_KV: {}, REGISTRY: { getByName: () => (storageUses++, registry) } } as unknown as Env;
  registry = new Registry(fakeState("registry") as unknown as DurableObjectState, env);
  // The test browser's requests go straight to the Worker. A real one adds the length itself.
  vi.stubGlobal("fetch", (url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    if (typeof init.body === "string") headers.set("Content-Length", String(init.body.length));
    return send(env, url.pathname, { ...init, headers });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("every request gets 503 while a secret is missing or too short", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const requests: [string, RequestInit?][] = [
    ["/"], ["/admin"], ["/style.css"], ["/robots.txt"], ["/nowhere"], ["/mcp", { method: "POST", body: "{}" }],
    ["/authorize?client_id=x"], ["/.well-known/oauth-protected-resource/mcp"], ["/.well-known/oauth-authorization-server"],
    ["/oauth/register", { method: "POST", body: "{}" }], ["/oauth/token", { method: "POST", body: "" }],
    ["/admin/login", { method: "POST", headers: { Origin: ORIGIN }, body: "key=" }],
    ["/mcp", { method: "OPTIONS" }],
  ];
  for (const name of ["TOKEN_KEY", "ADMIN_KEY"] as const) {
    for (const value of [undefined, "", "x".repeat(31), " ".repeat(40)]) {
      for (const [path, init] of requests) {
        const response = await send({ ...env, [name]: value } as Env, path, init);
        expect([path, response.status]).toEqual([path, 503]);
        expect(await response.text()).toBe("This server is not set up yet.\n");
      }
      expect(log.mock.lastCall?.[0]).toBe(`bad settings: ${name} must be at least 32 characters`);
    }
  }
  expect(storageUses).toBe(0);
  expect((await send(env, "/")).status).toBe(200);
});

it("only the owner can see the invite page and create codes", async () => {
  const createInvite = vi.spyOn(registry, "createInvite");
  const stranger = new Browser(ORIGIN);
  const signIn = await stranger.get("/admin");
  expect(signIn.text).toContain("Owner sign-in");
  expect(signIn.text).not.toContain("/admin/invite");
  expect((await stranger.post("/admin/invite", { note: "me" })).status).toBe(403);
  expect((await stranger.post("/admin/login", { key: "wrong" })).status).toBe(403);
  stranger.cookies.set("__Host-fp_admin", "made-up");
  expect((await stranger.get("/admin")).text).not.toContain("/admin/invite");
  expect((await stranger.post("/admin/invite", { note: "me" })).status).toBe(403);

  const owner = new Browser(ORIGIN);
  const page = await owner.submit(await owner.get("/admin"), "/admin/login", [["key", ADMIN_KEY]]);
  expect(page.text).toContain("Invites and members");
  // Signed in, but the form came from another site or lacks its token.
  expect((await owner.post("/admin/invite", { note: "me" })).status).toBe(403);
  expect((await owner.post("/admin/invite", { note: "me" }, { Origin: "https://evil.example" })).status).toBe(403);
  expect(createInvite).not.toHaveBeenCalled();

  const code = /fpi_[\w-]+/.exec((await owner.submit(page, "/admin/invite", [["note", "Ann"]])).text)![0];
  expect((await owner.get("/admin")).text).toContain("Ann");
  expect(await registry.redeem(code, "u1")).toBe(true);
});
