/** The Worker's entry point as deployed: its secret, open sign-up, rate limits, and users kept apart. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { FetchNet } from "../src/ford/net";
import worker from "../src/index";
import { Limiter } from "../src/limits";
import { User } from "../src/user";
import { Browser, unescape } from "./browser.mjs";
import { FakeNet } from "./fake-net";
import { fakeKv, fakeState } from "./fake-workers";

const ORIGIN = "https://fordpass.example";
const CALLBACK = "http://localhost:4567/callback";
let env: Env;
let kv: ReturnType<typeof fakeKv>;
let users: Map<string, User>;
let limiterUses: number;
let limiterState: ReturnType<typeof fakeState>;
let ip: string;

const send = (settings: Env, path: string, init?: RequestInit): Promise<Response> =>
  worker.fetch(new Request(ORIGIN + path, init), settings, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);

/** Like a request from the internet: it has a length and comes from `ip`. */
function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("CF-Connecting-IP", ip);
  if (typeof init.body === "string") headers.set("Content-Length", String(init.body.length));
  return send(env, path, { ...init, headers });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
  ip = "203.0.113.1";
  limiterUses = 0;
  kv = fakeKv();
  users = new Map();
  limiterState = fakeState("limits");
  const limiter = new Limiter(limiterState as unknown as DurableObjectState, env);
  env = {
    PUBLIC_ORIGIN: ORIGIN, TOKEN_KEY: "Any long random text! From a password manager", OAUTH_KV: kv,
    LIMITER: { getByName: () => (limiterUses++, limiter) },
    USER: {
      newUniqueId: () => (users.size + 1).toString(16).padStart(64, "0"),
      idFromString: (id: string) => {
        if (!/^[0-9a-f]{64}$/.test(id)) throw new TypeError("not an id");
        return id;
      },
      get: (id: string) => {
        if (!users.has(id)) users.set(id, new User(fakeState(id) as unknown as DurableObjectState, env));
        return users.get(id);
      },
    },
  } as unknown as Env;
  vi.stubGlobal("fetch", (url: URL, init: RequestInit) => call(url.pathname + url.search, init));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Rows the limiter has written or deleted so far. */
const limiterWrites = () => (limiterState.storage.sql.exec("SELECT total_changes() AS n").one() as { n: number }).n;

/** A body of `size` bytes that arrives in pieces of 1 KB, without a true Content-Length. `sent` counts what was read of it. */
function chunked(size: number, start = "") {
  const counter = { sent: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (counter.sent >= size) return controller.close();
      const piece = (counter.sent === 0 ? start : "").padEnd(Math.min(1024, size - counter.sent), " ");
      counter.sent += piece.length;
      controller.enqueue(new TextEncoder().encode(piece));
    },
  }, { highWaterMark: 0 });
  return { counter, init: { method: "POST", body, duplex: "half" } as RequestInit };
}

const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
const register = (body: object = {}) => call("/oauth/register", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ client_name: "Agent", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", ...body }),
});
const token = (fields: Record<string, string>) => call("/oauth/token", {
  method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString(),
});

async function join(): Promise<{ browser: Browser; key: string }> {
  const browser = new Browser(ORIGIN);
  const page = await browser.submit(await browser.get("/"), "/join");
  return { browser, key: /fpk_[\w-]+/.exec(page.text)![0] };
}

async function linkFord(browser: Browser): Promise<void> {
  const page = await browser.submit(await browser.get("/ford"), "/ford/start", [["region", "usa"]]);
  const state = new URL(unescape(/<a href="([^"]+authorize[^"]+)"/.exec(page.text)![1]!)).searchParams.get("state");
  await browser.submit(page, "/ford/finish", [["link", `fordapp://userauthorized/?code=c&state=${state}`]]);
}

/** Registers an agent and has the user of `browser` approve it. */
async function connect(browser: Browser): Promise<{ client_id: string; access_token: string; refresh_token: string }> {
  const { client_id } = (await (await register()).json()) as { client_id: string };
  const verifier = "v".repeat(64);
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from(verifier))).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code", client_id, redirect_uri: CALLBACK, scope: "vehicle", state: "s", code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp`,
  });
  const done = await browser.submit(await browser.get(`/authorize?${query}`), "/authorize", [["answer", "approve"]]);
  const code = new URL(done.location!).searchParams.get("code")!;
  const response = await token({ grant_type: "authorization_code", client_id, redirect_uri: CALLBACK, code, code_verifier: verifier });
  expect(response.status).toBe(200);
  return { client_id, ...((await response.json()) as { access_token: string; refresh_token: string }) };
}

const rpc = (access: string, method: string, params: object = {}) => call("/mcp", {
  method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
});
async function tool(access: string, name: string, args: object = {}): Promise<string> {
  const body = (await (await rpc(access, "tools/call", { name, arguments: args })).json()) as { result: { content: { text: string }[] } };
  return body.result.content[0]!.text;
}

function mockFord(...vins: string[]): FakeNet {
  const net = new FakeNet()
    .on("oauth2/v2.0/token", [200, { access_token: "SECRETidp" }])
    .on("api/token/v2", [200, { access_token: "SECRETford", refresh_token: "SECRETrefresh", expires_in: 31_000_000 }])
    .on("oidc/token", [200, { access_token: "SECRETcar", expires_in: 31_000_000 }])
    .on("/garage", ...vins.map((vin): [number, unknown] => [207, [{ vin, nickname: "Truck", profile: {} }]]));
  vi.spyOn(FetchNet.prototype, "send").mockImplementation((r) => net.send(r));
  return net;
}

it("every request gets 503 while the secret is missing or too short", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const form = { method: "POST", headers: { Origin: ORIGIN }, body: "key=" };
  const requests: [string, RequestInit?][] = [
    ["/"], ["/style.css"], ["/robots.txt"], ["/nowhere"], ["/mcp", { method: "POST", body: "{}" }],
    ["/authorize?client_id=x"], ["/.well-known/oauth-protected-resource/mcp"], ["/.well-known/oauth-authorization-server"],
    ["/oauth/register", { method: "POST", body: "{}" }], ["/oauth/token", { method: "POST", body: "" }],
    ["/login", form], ["/join", form], ["/mcp", { method: "OPTIONS" }],
  ];
  for (const value of [undefined, "", "x".repeat(31), " ".repeat(40)]) {
    for (const [path, init] of requests) {
      const response = await send({ ...env, TOKEN_KEY: value } as Env, path, init);
      expect([path, response.status]).toEqual([path, 503]);
      expect(await response.text()).toBe("This server is not set up yet.\n");
    }
    expect(log.mock.lastCall?.[0]).toBe("bad settings: TOKEN_KEY must be at least 32 characters");
  }
  expect([limiterUses, users.size, kv.items.size]).toEqual([0, 0, 0]);
  expect((await send(env, "/")).status).toBe(200);
});

it("anyone can create an account, with commands off, and there is no owner's page", async () => {
  const { browser, key } = await join();
  const home = await browser.get("/");
  expect(home.text).toContain("<h1>Settings");
  expect(home.text).not.toContain(" checked");
  expect((await new Browser(ORIGIN).post("/login", { key })).status).toBe(303);
  for (const path of ["/admin", "/admin/login", "/admin/invite"]) {
    expect((await new Browser(ORIGIN).get(path)).status).toBe(404);
    expect((await browser.post(path, { key: "x" })).status).toBe(403);
  }
});

it("new accounts are limited per network and in total", async () => {
  for (let i = 0; i < 5; i++) await join();
  const refused = await new Browser(ORIGIN).post("/join", {});
  expect([refused.status, refused.headers.get("Retry-After")]).toEqual([429, "3600"]);
  expect(refused.text).toContain("Try again in 60 minutes.");
  expect(users.size).toBe(5);
  later(3600);
  for (let i = 0; i < 5; i++) await join();
  later(3600);
  expect((await new Browser(ORIGIN).post("/join", {})).status).toBe(429);
  // 10 are made. Other networks can make 90 more that day.
  for (let i = 0; i < 90; i++) {
    ip = `198.51.100.${i}`;
    await join();
  }
  ip = "192.0.2.1";
  expect((await new Browser(ORIGIN).post("/join", {})).status).toBe(429);
  expect(users.size).toBe(100);
  later(86_400);
  await join();
});

it("sign-in tries are limited per network, for a right key too", async () => {
  const { key } = await join();
  const stranger = new Browser(ORIGIN);
  for (let i = 0; i < 20; i++) expect((await stranger.post("/login", { key: "wrong" })).status).toBe(403);
  expect((await stranger.post("/login", { key })).status).toBe(429);
  ip = "203.0.113.2";
  expect((await stranger.post("/login", { key })).status).toBe(303);
  ip = "203.0.113.1";
  later(900);
  expect((await stranger.post("/login", { key })).status).toBe(303);
});

it("Ford sign-ins are limited per network, across accounts", async () => {
  const net = mockFord("1FTFW1ED5NFA00001");
  const browsers = [(await join()).browser, (await join()).browser, (await join()).browser, (await join()).browser, (await join()).browser];
  // Each account may start and finish five an hour.
  for (const browser of browsers.slice(0, 4)) for (let i = 0; i < 5; i++) await linkFord(browser);
  expect(net.count("oauth2/v2.0/token")).toBe(20);
  await linkFord(browsers[4]!);
  expect(net.count("oauth2/v2.0/token")).toBe(20);
  expect((await browsers[4]!.get("/")).text).toContain("Not connected.");
});

it("registrations are limited per network and in total, and by size", async () => {
  expect((await register({ client_name: "x".repeat(16 * 1024) })).status).toBe(413);
  expect(kv.items.size).toBe(0);
  for (let i = 0; i < 20; i++) expect((await register()).status).toBe(201);
  const refused = await register();
  expect([refused.status, refused.headers.get("Retry-After")]).toEqual([429, "3600"]);
  expect(await refused.json()).toMatchObject({ error: "temporarily_unavailable" });
  for (let i = 0; i < 180; i++) {
    ip = `198.51.100.${i}`;
    expect((await register()).status).toBe(201);
  }
  ip = "192.0.2.1";
  expect((await register()).status).toBe(429);
  expect(kv.items.size).toBe(200);
});

it("token requests are limited per network, and renewals per connection", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const { browser } = await join();
  await linkFord(browser);
  const agent = await connect(browser);
  const other = await connect(browser);
  const renew = (refresh_token: string, client_id: string) => token({ grant_type: "refresh_token", refresh_token, client_id });
  let { refresh_token } = agent;
  // Getting the first token counted too.
  for (let i = 0; i < 39; i++) {
    const response = await renew(refresh_token, agent.client_id);
    expect(response.status).toBe(200);
    ({ refresh_token } = (await response.json()) as { refresh_token: string });
  }
  expect((await renew(refresh_token, agent.client_id)).status).toBe(429);
  expect((await renew(other.refresh_token, other.client_id)).status).toBe(200);

  // 42 so far, because the refused one didn't count.
  for (let i = 0; i < 258; i++) expect((await token({ grant_type: "refresh_token", refresh_token: "bad", client_id: "x" })).status).not.toBe(429);
  expect((await token({})).status).toBe(429);
  ip = "203.0.113.2";
  expect((await token({})).status).not.toBe(429);
});

it("consent pages are limited per user, and need a Ford account", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const { browser } = await join();
  const { client_id } = (await (await register()).json()) as { client_id: string };
  const path = `/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, scope: "vehicle", code_challenge: "c".repeat(43), code_challenge_method: "S256" })}`;
  const stored = kv.items.size;
  expect((await browser.get(path)).text).toContain("Connect your Ford account");
  expect(kv.items.size).toBe(stored);
  await linkFord(browser);
  for (let i = 0; i < 20; i++) expect((await browser.get(path)).text).toContain("use your Ford?");
  expect((await browser.get(path)).status).toBe(429);
});

it("consent pages are limited per user and in total each day", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const { client_id } = (await (await register()).json()) as { client_id: string };
  const path = `/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, scope: "vehicle", code_challenge: "c".repeat(43), code_challenge_method: "S256" })}`;
  const browsers: Browser[] = [];
  for (let i = 0; i < 6; i++) {
    ip = `198.51.100.${i}`;
    const { browser } = await join();
    await linkFord(browser);
    browsers.push(browser);
  }
  const open = async (browser: Browser, times: number) => {
    for (let i = 0; i < times; i++) expect((await browser.get(path)).status).toBe(200);
  };
  await open(browsers[0]!, 20);
  later(3600);
  await open(browsers[0]!, 20);
  later(3600);
  const stored = kv.items.size;
  expect((await browsers[0]!.get(path)).status).toBe(429);
  for (const browser of browsers.slice(1, 5)) await open(browser, 20);
  later(3600);
  for (const browser of browsers.slice(1, 5)) await open(browser, 20);
  // 200 pages in all, so the sixth user gets none that day.
  expect((await browsers[5]!.get(path)).status).toBe(429);
  expect(kv.items.size).toBe(stored + 160);
  later(86_400);
  await open(browsers[5]!, 1);
});

it("a flood of token requests stops writing, and connected agents go on", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const { browser } = await join();
  await linkFord(browser);
  const agent = await connect(browser);
  const flood = { grant_type: "refresh_token", refresh_token: "bad", client_id: "x" };
  // One network: 300 in 10 minutes, 600 a day.
  ip = "192.0.2.1";
  for (let i = 0; i < 600; i++) {
    if (i === 300) later(600);
    expect((await token(flood)).status).toBe(401);
  }
  later(600);
  let before = limiterWrites();
  const refused = await token(flood);
  expect([refused.status, Number(refused.headers.get("Retry-After")) > 3600]).toEqual([429, true]);
  expect(limiterWrites()).toBe(before);
  // All networks: 2,000 a day.
  for (let i = 0; i < 1400; i++) {
    ip = `198.51.100.${i % 7}`;
    expect((await token(flood)).status).toBe(401);
  }
  before = limiterWrites();
  for (let i = 0; i < 50; i++) {
    ip = `203.0.113.${100 + i}`;
    expect((await token(flood)).status).toBe(429);
  }
  // Not even to clear out what has expired.
  later(601);
  expect((await token(flood)).status).toBe(429);
  expect(limiterWrites()).toBe(before);

  expect((await token({ grant_type: "refresh_token", refresh_token: agent.refresh_token, client_id: agent.client_id })).status).toBe(200);
});

it("a connected agent still renews after the daily total, however much other connected agents ask", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const { browser } = await join();
  await linkFord(browser);
  const agent = await connect(browser);
  const total = () => (limiterState.storage.sql.exec("SELECT coalesce(sum(count), 0) AS n FROM hits WHERE key = 'token/unknown'").one() as { n: number }).n;
  expect(total()).toBe(0);

  // One stranger's own 51 connections, each used up to its limit: over 2,000 requests.
  const stranger = "e".repeat(64);
  for (let g = 0; g < 51; g++) {
    await env.OAUTH_KV.put(`grant:${stranger}:g${g}`, "{}");
    ip = `198.51.100.${g}`;
    for (let i = 0; i < 40; i++) expect((await token({ grant_type: "refresh_token", refresh_token: `${stranger}:g${g}:x`, client_id: "x" })).status).not.toBe(429);
  }
  expect(total()).toBe(0);

  // And the total for requests about no connection, used up.
  for (let i = 0; i < 2000; i++) {
    ip = `203.0.113.${i % 10}`;
    expect((await token({})).status).not.toBe(429);
  }
  ip = "192.0.2.1";
  expect((await token({})).status).toBe(429);
  expect((await token({ grant_type: "refresh_token", refresh_token: agent.refresh_token, client_id: agent.client_id })).status).toBe(200);
  expect(total()).toBe(2000);
});

it("only an existing connection has a limit of its own, and an empty or false field doesn't avoid it", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const { browser } = await join();
  await linkFord(browser);
  const agent = await connect(browser);
  const [userId, grantId] = agent.refresh_token.split(":") as [string, string];
  const counted = () => limiterState.storage.sql.exec("SELECT key, count FROM hits WHERE key LIKE 'grant/%'").toArray();
  const one = (count: number) => [{ key: `grant/${userId}:${grantId}`, count }];
  expect(counted()).toEqual(one(1));
  for (const secret of [`${"f".repeat(64)}:${grantId}:x`, `${userId}:madeup:x`, `nobody:${grantId}:x`]) {
    expect((await token({ grant_type: "refresh_token", refresh_token: secret, client_id: agent.client_id })).status).toBe(400);
  }
  expect(counted()).toEqual(one(1));
  const code = `${userId}:${grantId}:x`;
  for (const refresh_token of ["", "x"]) await token({ grant_type: "authorization_code", refresh_token, code, client_id: agent.client_id });
  await token({ grant_type: "refresh_token", refresh_token: code, code: "x", client_id: agent.client_id });
  expect(counted()).toEqual(one(4));
});

it("a body is read only up to its limit, whatever its Content-Length says", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const { browser } = await join();
  await linkFord(browser);
  const { access_token } = await connect(browser);
  const form = { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" };
  const targets: [string, number, Record<string, string>][] = [
    ["/mcp", 64, { Authorization: `Bearer ${access_token}` }], ["/login", 64, form], ["/oauth/token", 16, form], ["/oauth/register", 16, { "Content-Type": "application/json" }],
  ];
  const before = limiterWrites();
  for (const [path, limitKb, headers] of targets) {
    for (const length of [{}, { "Content-Length": "1" }] as Record<string, string>[]) {
      const { counter, init } = chunked(1024 * 1024);
      expect([path, (await call(path, { ...init, headers: { ...headers, ...length } })).status]).toEqual([path, 413]);
      expect(counter.sent).toBeLessThanOrEqual((limitKb + 1) * 1024);
    }
  }
  expect(limiterWrites()).toBe(before);

  // Within the limit, a body without a length works.
  const ping = await call("/mcp", { ...chunked(3000, '{"jsonrpc":"2.0","id":1,"method":"ping"}').init, headers: { Authorization: `Bearer ${access_token}` } });
  expect(await ping.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  const registration = JSON.stringify({ client_name: "Agent", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" });
  expect((await call("/oauth/register", { ...chunked(3000, registration).init, headers: { "Content-Type": "application/json" } })).status).toBe(201);
  expect((await call("/login", { ...chunked(3000, "key=wrong&x=").init, headers: form })).status).toBe(403);
});

it("a disconnected agent gets 401 for everything, even while its token still works", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const { browser } = await join();
  await linkFord(browser);
  const { access_token } = await connect(browser);
  const messages = [
    { id: 1, method: "ping" }, { id: 1, method: "nope" }, { method: "notifications/initialized" }, { id: 1, method: "initialize" }, { id: 1, method: "tools/list" }, {},
  ];
  const statuses = async () => {
    const all = [];
    for (const m of messages) all.push((await call("/mcp", { method: "POST", headers: { Authorization: `Bearer ${access_token}` }, body: JSON.stringify({ jsonrpc: "2.0", ...m }) })).status);
    return all;
  };
  expect(await statuses()).toEqual([200, 200, 202, 200, 200, 202]);
  // Only in the user's object: the OAuth library would still let the token through.
  const [userId, secret] = browser.cookies.get("__Host-fp_session")!.split(".") as [string, string];
  const user = users.get(userId)!;
  await user.removeAgent(secret, (await user.account(secret)).agents[0]!.id);
  expect(await statuses()).toEqual([401, 401, 401, 401, 401, 401]);
});

it("a bad request from an app is answered here, never by a redirect to the app", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const { browser } = await join();
  await linkFord(browser);
  const evil = "https://evil.example/phish";
  const { client_id } = (await (await register({ redirect_uris: [evil] })).json()) as { client_id: string };
  const good = { response_type: "code", client_id, redirect_uri: evil, scope: "vehicle", state: "s", code_challenge: "c".repeat(43), code_challenge_method: "S256" };
  for (const bad of [{ response_type: "Go to evil.example" }, { response_type: "" }, { code_challenge_method: "Go to evil.example" }, { code_challenge: "" }, { resource: "https://evil.example/mcp" }] as Record<string, string>[]) {
    const answer = await browser.request(`/authorize?${new URLSearchParams({ ...good, ...bad })}`);
    expect([answer.status, answer.location]).toEqual([400, null]);
    expect(answer.text).toContain("This app can&#39;t connect");
    expect(answer.text).not.toContain("evil.example");
  }
  expect((await browser.request(`/authorize?${new URLSearchParams(good)}`)).status).toBe(200);
});

it("signing in leads only to this site's own pages, without control characters", async () => {
  const { key } = await join();
  const next = async (path: string) => (await new Browser(ORIGIN).post("/login", { key, next: path })).location;
  expect(await next("/authorize?client_id=a%20b&state=%0A")).toBe("/authorize?client_id=a%20b&state=%0A");
  expect(await next("/requests/abc-_1")).toBe("/requests/abc-_1");
  for (const bad of ["/authorize?a\r\nSet-Cookie: x=y", "/authorize?a\tb", "/authorize?a\0", "/authorize?a\x7f", "/authorize?\u{1f600}", "/requests/a\n", "//evil.example", "https://evil.example"]) {
    expect([bad, await next(bad)]).toEqual([bad, "/"]);
  }
});

it("each person and each agent reaches only one account", async () => {
  mockFord("1FTFW1ED5NFA00001", "1FTFW1ED5NFA00002");
  const alice = await join();
  const bob = await join();
  for (const { browser } of [alice, bob]) {
    await linkFord(browser);
    await browser.submit(await browser.get("/"), "/commands", [["command", "lock_vehicle"]]);
  }
  const a = await connect(alice.browser);
  const b = await connect(bob.browser);
  expect(await tool(a.access_token, "list_vehicles")).toContain("NFA00001");
  const bobs = await tool(b.access_token, "list_vehicles");
  expect(bobs).toContain("NFA00002");
  expect(bobs).not.toContain("NFA00001");

  // Bob and his agent can't see or answer what Alice's agent asked for.
  const id = /requests\/([\w-]+)/.exec(await tool(a.access_token, "lock_vehicle"))![1]!;
  expect(await tool(b.access_token, "command_status", { request_id: id })).toMatch(/no such request/);
  expect((await bob.browser.get(`/requests/${id}`)).status).toBe(404);
  const bobPage = await bob.browser.get("/");
  expect(bobPage.text).not.toContain(id);
  const csrf = /name="csrf" value="([^"]+)"/.exec(bobPage.text)![1]!;
  await bob.browser.post(`/requests/${id}`, { csrf, answer: "approve" });
  expect(await tool(a.access_token, "command_status", { request_id: id })).toMatch(/waiting for the user/);

  // Bob's session or key secret doesn't open Alice's account.
  const aliceId = alice.key.split("_")[1]!;
  const mixed = new Browser(ORIGIN);
  mixed.cookies.set("__Host-fp_session", `${aliceId}.${bob.browser.cookies.get("__Host-fp_session")!.split(".")[1]}`);
  expect((await mixed.get("/")).text).toContain("Account key");
  expect((await mixed.post("/login", { key: `fpk_${aliceId}_${bob.key.split("_").slice(2).join("_")}` })).status).toBe(403);

  // Disconnecting Alice's agent ends its access at once, and only its own.
  await alice.browser.submit(await alice.browser.get("/"), "/agents/remove");
  expect((await rpc(a.access_token, "tools/list")).status).toBe(401);
  expect((await token({ grant_type: "refresh_token", refresh_token: a.refresh_token, client_id: a.client_id })).status).toBe(400);
  expect((await rpc(b.access_token, "tools/list")).status).toBe(200);
});
