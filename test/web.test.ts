/** The Worker's entry point as deployed: its secret, Ford as the only sign-in, rate limits, and users kept apart. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AGENTS } from "../src/connect";
import type { Env } from "../src/env";
import { FetchNet, NetError } from "../src/ford/net";
import worker from "../src/index";
import { Limiter } from "../src/limits";
import { User } from "../src/user";
import { Browser, unescape } from "./browser.mjs";
import { FakeNet, fordLogin, fordUserId } from "./fake-net";
import { fakeKv, fakeState } from "./fake-workers";

const ORIGIN = "https://fordpass.example";
const CALLBACK = "http://localhost:4567/callback";
let env: Env;
let kv: ReturnType<typeof fakeKv>;
let users: Map<string, User>;
let limiterUses: number;
let limiterState: ReturnType<typeof fakeState>;
let ip: string;

/** A command that is on, on the settings page. */
const ON = /value="(ask|allow)" checked/;

/** Where the account of a name is kept. */
const idOf = (name: string): string => createHash("sha256").update(name).digest("hex");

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
      idFromName: idOf,
      idFromString: (id: string) => {
        if (!/^[0-9a-f]{64}$/.test(id)) throw new TypeError("not an id");
        return id;
      },
      get: (id: string) => {
        if (!users.has(id)) users.set(id, Object.assign(new User(fakeState(id) as unknown as DurableObjectState, env), { id }));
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

const fordUrl = (page: { text: string }): URL => new URL(unescape(/<a href="([^"]+authorize[^"]+)"/.exec(page.text)![1]!));
/** The link that Ford ends at. In these tests, the code is the name of whoever signed in. */
const linkFor = (page: { text: string }, person: string): string => `fordapp://userauthorized/?code=${person}&state=${fordUrl(page).searchParams.get("state")}`;

/** Signs in on Ford's site as `person`, and returns the page that comes after it. */
async function signIn(browser: Browser, person: string, path = "/ford") {
  const page = await browser.get(path);
  return browser.submit(page, "/ford/finish", [["link", linkFor(page, person)]]);
}

/** A new browser that `person` signed in with. */
async function join(person = "alice"): Promise<Browser> {
  const browser = new Browser(ORIGIN);
  expect((await signIn(browser, person)).text).toContain("<h1>Settings");
  return browser;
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

/** Uses a tool from an app that can show questions. `more` goes along with the call. */
async function ask(access: string, name: string, more: object = {}) {
  const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": { elicitation: {} } };
  const response = await call("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": name },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {}, _meta, ...more } }),
  });
  return (await response.json()) as { result: any };
}

function mockFord(...vins: string[]): FakeNet {
  const net = new FakeNet()
    .on("api/token/v2", [200, { access_token: "SECRETford", refresh_token: "SECRETrefresh", expires_in: 31_000_000 }])
    .on("oidc/token", [200, { access_token: "SECRETcar", expires_in: 31_000_000 }])
    .on("/garage", ...vins.map((vin): [number, unknown] => [207, [{ vin, nickname: "Truck", profile: {} }]]));
  vi.spyOn(FetchNet.prototype, "send").mockImplementation((r) => {
    const code = new URLSearchParams(r.body).get("code");
    if (code === "refused") net.on("oauth2/v2.0/token", [400, {}]);
    else if (code === "lost") net.on("oauth2/v2.0/token", new NetError("timed out"));
    else if (code) net.on("oauth2/v2.0/token", fordLogin(fordUserId(code)));
    return net.send(r);
  });
  return net;
}

it("every request gets 503 while the secret is missing or too short", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const form = { method: "POST", headers: { Origin: ORIGIN }, body: "link=" };
  const requests: [string, RequestInit?][] = [
    ["/"], ["/style.css"], ["/robots.txt"], ["/nowhere"], ["/mcp", { method: "POST", body: "{}" }],
    ["/authorize?client_id=x"], ["/.well-known/oauth-protected-resource/mcp"], ["/.well-known/oauth-authorization-server"],
    ["/oauth/register", { method: "POST", body: "{}" }], ["/oauth/token", { method: "POST", body: "" }],
    ["/ford/finish", form], ["/ford", undefined], ["/mcp", { method: "OPTIONS" }],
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

it("Ford is the only way in, and a new account has every command allowed", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const browser = await join();
  const home = (await browser.get("/")).text;
  expect(home.match(/value="allow" checked/g)).toHaveLength(10);
  expect(home).not.toMatch(/value="(ask|off)" checked/);
  for (const path of ["/admin", "/admin/login", "/login", "/join"]) expect((await new Browser(ORIGIN).get(path)).status).toBe(404);
  for (const path of ["/login", "/join", "/new-key"]) expect((await browser.post(path, { key: "x" })).status).toBe(403);
  const page = await new Browser(ORIGIN).get("/");
  expect(page.text).not.toMatch(/account key|type="password"|name="(email|user|vin)/i);
});

/** What each agent's steps tell the reader to copy. */
const toCopy = (steps: string): string[] => [...steps.matchAll(/<(code|pre) class="secret">(.*?)<\/\1>/gs)].map((m) => unescape(m[2]!));

it("shows the steps of the agent that the reader picks, with this server's address", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const css = await (await call("/style.css")).text();
  const { text: start } = await new Browser(ORIGIN).get("/");
  const { text: settings } = await (await join()).get("/");
  for (const page of [start, settings]) {
    expect(page.match(/name="agent"/g)).toHaveLength(AGENTS.length);
    expect(page.match(/name="agent"[^>]* checked/g)).toHaveLength(1);
    for (const { id } of AGENTS) {
      expect(page).toContain(`id="agent-${id}"`);
      const steps = page.split(`<div class="agent for-${id}"`)[1]!.split('<div class="agent ')[0]!.split("</div>")[0]!;
      expect(toCopy(steps).join("\n")).toContain(`${ORIGIN}/mcp`);
      expect(css).toContain(`.agents:has(#agent-${id}:checked) .for-${id}`);
    }
    expect([...new Set(page.match(/https?:\/\/[^\s"&<]+\/mcp\b(?!-)/g))]).toEqual([`${ORIGIN}/mcp`]);
  }
});

it("the README has the same steps, with the address in the settings", () => {
  const read = (name: string) => readFileSync(name, "utf8");
  const origin = /"PUBLIC_ORIGIN": "([^"]+)"/.exec(read("wrangler.jsonc"))![1]!;
  const plain = (text: string) => text.replace(/\s+/g, " ");
  const readme = read("README.md");
  for (const { name, steps } of AGENTS) {
    const part = readme.split(`<summary><strong>${name}</strong></summary>`)[1]?.split("</details>")[0];
    expect(part, name).toBeDefined();
    const { text } = steps(`${origin}/mcp`);
    // The address alone is above all of them.
    for (const copied of toCopy(text)) expect(plain(copied === `${origin}/mcp` ? readme : part!)).toContain(plain(copied));
    for (const [, button] of text.matchAll(/<strong>([^<:]+)<\/strong>/g)) expect(plain(part!)).toContain(`**${unescape(button!)}**`);
  }
  expect([...new Set(readme.match(/https:\/\/[^\s"`]+\/mcp\b(?!-)/g))]).toEqual([`${origin}/mcp`]);
});

it("takes the return addresses that the steps say it takes, and no others", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const own = "cursor://anysphere.cursor-mcp/oauth/callback";
  const ask = async (redirect_uris: string[], redirect_uri: string) => {
    const response = await register({ redirect_uris });
    if (response.status !== 201) return response.status;
    const { client_id } = (await response.json()) as { client_id: string };
    const query = new URLSearchParams({ response_type: "code", client_id, redirect_uri, state: "s", code_challenge: "c".repeat(43), code_challenge_method: "S256" });
    return (await browser.get(`/authorize?${query}`)).status;
  };
  const browser = await join();
  expect(await ask(["https://claude.ai/api/mcp/auth_callback"], "https://claude.ai/api/mcp/auth_callback")).toBe(200);
  expect(await ask(["http://127.0.0.1/callback"], "http://127.0.0.1:45871/callback")).toBe(200);
  expect(await ask([own, "http://localhost:8787/callback"], "http://localhost:8787/callback")).toBe(200);
  expect(await ask([own, "http://localhost:8787/callback"], own)).toBe(400);
  expect(await ask([own], own)).toBe(400);
  expect(await ask(["http://agent.example/callback"], "http://agent.example/callback")).toBe(400);
});

it("a browser that opens /mcp gets to the sign-in page, and agents still get their 401", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const Accept = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  for (const path of ["/mcp", "/mcp/", "/mcp?x=1"]) {
    const response = await call(path, { headers: { Accept } });
    expect([path, response.status, response.headers.get("Location"), response.headers.get("Cache-Control")]).toEqual([path, 303, "/", "no-store"]);
  }
  const browser = new Browser(ORIGIN);
  const visit = async () => browser.follow(await browser.request("/mcp", { headers: { Accept } }));
  expect((await visit()).text).toContain("<h1>Sign in with Ford");
  await signIn(browser, "alice");
  expect((await visit()).text).toContain("<h1>Settings");

  const agents: RequestInit[] = [
    {}, { headers: { Accept: "*/*" } }, { headers: { Accept: "text/event-stream" } }, { headers: { Accept, Authorization: "Bearer a:b:c" } },
    { method: "POST", headers: { Accept }, body: "{}" }, { method: "POST", headers: { Accept: "application/json, text/event-stream" }, body: "{}" },
  ];
  for (const init of agents) {
    const response = await call("/mcp", init);
    expect([init, response.status, response.headers.get("WWW-Authenticate")]).toEqual([init, 401, expect.stringContaining("resource_metadata")]);
  }
  const { access_token } = await connect(browser);
  expect((await call("/mcp", { headers: { Accept, Authorization: `Bearer ${access_token}` } })).status).toBe(405);
  expect((await rpc(access_token, "tools/list")).status).toBe(200);
});

it("the sign-in page explains the Network tab first, with the names Chrome shows there", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const { text } = await new Browser(ORIGIN).get("/ford");
  const network = text.indexOf("<strong>Network</strong>");
  // The panel only lists what happens while it is open, so it has to come before signing in.
  expect(network).toBeGreaterThan(0);
  expect(text.indexOf("Now sign in.")).toBeGreaterThan(network);
  expect(text.indexOf("<code>?state=</code>")).toBeGreaterThan(text.indexOf("Now sign in."));
  expect(text.indexOf("<strong>Console</strong>")).toBeGreaterThan(text.indexOf("<summary>Can't find that line?"));
  expect(text).toContain('placeholder="fordapp://userauthorized/?…"');
  expect(text).not.toContain("Failed to launch");
});

it("the browser's whole error message can be pasted, and a cut one never reaches Ford", async () => {
  const net = mockFord("1FTFW1ED5NFA00001");
  const browser = new Browser(ORIGIN);
  const page = await browser.get("/ford");
  const line = `Failed to launch '${linkFor(page, "alice")}' because the scheme does not have a registered handler.`;
  const cut = await browser.submit(page, "/ford/finish", [["link", line.slice(0, line.indexOf("' because") - 3)]]);
  expect([cut.status, net.sent.length]).toEqual([400, 0]);
  expect(cut.text).toContain("cut short");
  expect(fordUrl(cut)).toEqual(fordUrl(page));
  expect((await browser.submit(cut, "/ford/finish", [["link", line]])).text).toContain("<h1>Settings");
});

it("the same Ford account always reaches the same account here, and another one never does", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const first = await join("alice");
  await first.submit(await first.get("/"), "/commands", [["lock_vehicle", "ask"]]);
  const second = await join("alice");
  expect((await second.get("/")).text).toMatch(/name="lock_vehicle" value="ask" checked/);
  expect(users.size).toBe(1);
  const other = await join("bob");
  expect((await other.get("/")).text).toMatch(/name="lock_vehicle" value="allow" checked/);
  expect([...users.keys()].sort()).toEqual(["alice", "bob"].map((p) => idOf(`ford/${fordUserId(p)}`)).sort());

  // Someone else signing in to Ford in a browser takes it over, and the session before it ends.
  const [aliceId, secret] = second.cookies.get("__Host-fp_session")!.split(".") as [string, string];
  await signIn(second, "bob");
  expect(second.cookies.get("__Host-fp_session")).toContain(idOf(`ford/${fordUserId("bob")}`));
  expect(await users.get(aliceId)!.hasSession(secret)).toBe(false);
  expect((await second.get("/")).text).toMatch(/name="lock_vehicle" value="allow" checked/);
});

it("nothing that is typed, pasted or put into a cookie says who someone is", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const alice = await join("alice");
  const aliceId = alice.cookies.get("__Host-fp_session")!.split(".")[0]!;
  const bob = new Browser(ORIGIN);
  const page = await bob.get("/ford");
  const claims = fordLogin(fordUserId("alice"))[1] as { id_token: string };
  const extra = `&sub=${fordUserId("alice")}&oid=${fordUserId("alice")}&id_token=${claims.id_token}`;
  await bob.submit(page, "/ford/finish", [["link", linkFor(page, "bob") + extra], ["sub", fordUserId("alice")], ["userId", aliceId]]);
  const [bobId, secret] = bob.cookies.get("__Host-fp_session")!.split(".") as [string, string];
  expect(bobId).toBe(idOf(`ford/${fordUserId("bob")}`));
  for (const value of [`${aliceId}.${secret}`, aliceId, `${aliceId}.`]) {
    const mixed = new Browser(ORIGIN);
    mixed.cookies.set("__Host-fp_session", value);
    expect((await mixed.get("/")).text).toContain("<h1>Sign in with Ford");
  }
});

it("a sign-in can be finished only in the browser that started it, with its own page and link", async () => {
  const net = mockFord("1FTFW1ED5NFA00001");
  const alice = new Browser(ORIGIN);
  const page = await alice.get("/ford");
  const link = linkFor(page, "alice");
  const csrf = /name="csrf" value="([^"]+)"/.exec(page.text)![1]!;
  const mallory = new Browser(ORIGIN);
  const theirs = await mallory.get("/ford");
  // Another browser, a form without its cookie or token, another site, and a changed cookie.
  expect((await mallory.submit(theirs, "/ford/finish", [["link", link]])).text).toContain("belongs to a different sign-in");
  expect((await mallory.post("/ford/finish", { csrf, link })).status).toBe(403);
  expect((await new Browser(ORIGIN).post("/ford/finish", { csrf, link })).status).toBe(403);
  expect((await alice.post("/ford/finish", { link })).status).toBe(403);
  expect((await alice.post("/ford/finish", { csrf, link }, { Origin: "https://evil.example" })).status).toBe(403);
  // Logging a victim in as the attacker: the victim's browser didn't start that sign-in.
  expect((await alice.submit(page, "/ford/finish", [["link", linkFor(theirs, "mallory")]])).text).toContain("belongs to a different sign-in");
  expect(net.sent).toHaveLength(0);
  expect(users.size).toBe(0);
  expect((await alice.submit(page, "/ford/finish", [["link", link]])).text).toContain("<h1>Settings");

  const cookie = /__Host-fp_signin=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600/;
  const response = await new Browser(ORIGIN).request("/ford");
  expect(response.headers.get("Set-Cookie")).toMatch(cookie);
  // The verifier and state are encrypted in it.
  const state = fordUrl(response).searchParams.get("state")!;
  expect(Buffer.from(response.headers.get("Set-Cookie")!.split(".")[2]!, "base64url").toString("latin1")).not.toContain(state);
});

it("a sign-in survives a reload and a wrong link, and is over after an hour", async () => {
  const net = mockFord("1FTFW1ED5NFA00001");
  const browser = new Browser(ORIGIN);
  const page = await browser.get("/ford");
  expect(fordUrl(await browser.get("/"))).toEqual(fordUrl(page));
  later(1799);
  expect(fordUrl(await browser.submit(page, "/ford/finish", [["link", "nonsense"]]))).toEqual(fordUrl(page));
  // From half an hour on, opening the page gives a new link. The old one goes on working where it is open.
  later(1);
  const wrong = await browser.submit(page, "/ford/finish", [["link", "nonsense"]]);
  expect(fordUrl(wrong)).toEqual(fordUrl(page));
  later(1800);
  const late = await browser.submit(page, "/ford/finish", [["link", linkFor(page, "alice")]]);
  expect(late.text).toContain("over an hour old");
  expect(fordUrl(late)).not.toEqual(fordUrl(page));
  expect(net.sent).toHaveLength(0);
  expect((await browser.submit(late, "/ford/finish", [["link", linkFor(late, "alice")]])).text).toContain("<h1>Settings");
});

it("the region decides the link, and goes along to the next try", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const browser = new Browser(ORIGIN);
  let page = await browser.submit(await browser.get("/ford"), "/ford/start", [["region", "lincoln_usa"]]);
  expect(fordUrl(page).host).toBe("login.lincoln.com");
  expect(page.text).toContain("lincolnapp://userauthorized/");
  page = await browser.submit(page, "/ford/finish", [["link", linkFor(page, "refused").replace("fordapp", "lincolnapp")]]);
  expect(page.text).toContain("Ford refused the login code");
  expect(fordUrl(page).host).toBe("login.lincoln.com");
  expect((await browser.submit(page, "/ford/start", [["region", "nowhere"]])).text).toContain("not supported");
});

it("Ford sees a code once, even when it never answered or the link is sent twice at once", async () => {
  for (const [person, answer] of [["lost", "timed out"], ["refused", "Ford refused the login code"], ["alice", ""]] as const) {
    const net = mockFord("1FTFW1ED5NFA00001");
    const browser = new Browser(ORIGIN);
    const page = await browser.get("/ford");
    const fields = { csrf: /name="csrf" value="([^"]+)"/.exec(page.text)![1]!, link: linkFor(page, person) };
    const Cookie = `__Host-fp_signin=${browser.cookies.get("__Host-fp_signin")}`;
    const texts = (await Promise.all([1, 2, 3].map(() => browser.post("/ford/finish", fields, { Cookie })))).map((r) => r.text);
    texts.push((await browser.post("/ford/finish", fields, { Cookie })).text);
    expect(texts.filter((t) => t.includes("already used"))).toHaveLength(3);
    expect(texts.some((t) => t.includes(answer))).toBe(true);
    expect(net.count("oauth2/v2.0/token")).toBe(1);
  }
});

it("Ford sign-ins are limited per network and in total", async () => {
  const net = mockFord("1FTFW1ED5NFA00001");
  const tries = () => net.count("oauth2/v2.0/token");
  const attempt = () => signIn(new Browser(ORIGIN), "refused");
  for (let i = 0; i < 20; i++) expect((await attempt()).status).toBe(400);
  const refused = await attempt();
  expect([refused.status, refused.headers.get("Retry-After"), tries()]).toEqual([429, "3600", 20]);
  expect(refused.text).toContain("Try again in 60 minutes.");
  for (let i = 0; i < 2; i++) {
    later(3600);
    for (let n = 0; n < 20; n++) await attempt();
  }
  expect(tries()).toBe(50);
  for (let i = 0; i < 260; i++) {
    ip = `198.51.100.${i % 20}`;
    await attempt();
  }
  expect(tries()).toBe(300);
  ip = "192.0.2.1";
  expect((await attempt()).status).toBe(429);
  expect(users.size).toBe(0);
  later(86_400);
  await join();
});

it("someone who hasn't signed in leaves nothing behind", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const before = limiterWrites();
  for (let i = 0; i < 50; i++) {
    const browser = new Browser(ORIGIN);
    await browser.submit(await browser.get("/authorize?client_id=x"), "/ford/finish", [["link", "fordapp://userauthorized/?code=c&state=s"]]);
  }
  expect([users.size, kv.items.size, limiterWrites() - before]).toEqual([0, 0, 0]);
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
  const browser = await join();
  const agent = await connect(browser);
  const other = await connect(browser);
  const renew = (refresh_token: string, client_id: string) => token({ grant_type: "refresh_token", refresh_token, client_id });
  let { refresh_token } = agent;
  // Getting the first token counted too.
  for (let i = 0; i < 19; i++) {
    const response = await renew(refresh_token, agent.client_id);
    expect(response.status).toBe(200);
    ({ refresh_token } = (await response.json()) as { refresh_token: string });
  }
  expect((await renew(refresh_token, agent.client_id)).status).toBe(429);
  expect((await renew(other.refresh_token, other.client_id)).status).toBe(200);

  // 22 so far, because the refused one didn't count.
  for (let i = 0; i < 278; i++) expect((await token({ grant_type: "refresh_token", refresh_token: "bad", client_id: "x" })).status).not.toBe(429);
  expect((await token({})).status).toBe(429);
  ip = "203.0.113.2";
  expect((await token({})).status).not.toBe(429);
});

it("consent pages are limited per user, and need a Ford account", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const { client_id } = (await (await register()).json()) as { client_id: string };
  const path = `/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, scope: "vehicle", code_challenge: "c".repeat(43), code_challenge_method: "S256" })}`;
  const stored = kv.items.size;
  const browser = new Browser(ORIGIN);
  expect((await browser.get(path)).text).toContain("An AI agent wants to use your Ford");
  expect(kv.items.size).toBe(stored);
  // Signing in goes straight on to the question about the agent.
  expect((await signIn(browser, "alice", path)).text).toContain("use your Ford?");
  await browser.submit(await browser.get("/"), "/ford/disconnect");
  expect((await browser.get(path)).text).toContain("<h1>Sign in with Ford");
  expect((await signIn(browser, "alice", path)).text).toContain("use your Ford?");
  for (let i = 0; i < 18; i++) expect((await browser.get(path)).text).toContain("use your Ford?");
  expect((await browser.get(path)).status).toBe(429);
});

it("consent pages are limited per user and in total each day", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const { client_id } = (await (await register()).json()) as { client_id: string };
  const path = `/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, scope: "vehicle", code_challenge: "c".repeat(43), code_challenge_method: "S256" })}`;
  const browsers: Browser[] = [];
  for (let i = 0; i < 6; i++) {
    ip = `198.51.100.${i}`;
    browsers.push(await join(`person${i}`));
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
  const browser = await join();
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
  const reads = vi.spyOn(env.OAUTH_KV, "get");
  const refused = await token({ ...flood, refresh_token: agent.refresh_token });
  expect(reads).not.toHaveBeenCalled();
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
  const browser = await join();
  const agent = await connect(browser);
  const total = () => (limiterState.storage.sql.exec("SELECT coalesce(sum(count), 0) AS n FROM hits WHERE key = 'token/unknown'").one() as { n: number }).n;
  expect(total()).toBe(0);

  // One stranger's own connections share a limit, so more of them don't get more KV writes.
  const stranger = "e".repeat(64);
  const passed = [];
  for (let g = 0; g < 6; g++) {
    await env.OAUTH_KV.put(`grant:${stranger}:g${g}`, "{}");
    ip = `198.51.100.${g}`;
    for (let i = 0; i < 20; i++) passed.push((await token({ grant_type: "refresh_token", refresh_token: `${stranger}:g${g}:x`, client_id: "x" })).status !== 429);
  }
  expect(passed.filter(Boolean)).toHaveLength(80);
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
  const browser = await join();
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
  const browser = await join();
  const { access_token } = await connect(browser);
  const form = { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" };
  const targets: [string, number, Record<string, string>][] = [
    ["/mcp", 64, { Authorization: `Bearer ${access_token}` }], ["/ford/finish", 64, form], ["/oauth/token", 16, form], ["/oauth/register", 16, { "Content-Type": "application/json" }],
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
  expect((await call("/ford/finish", { ...chunked(3000, "link=wrong&x=").init, headers: form })).status).toBe(403);
});

it("a disconnected agent gets 401 for everything, even while its token still works", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const browser = await join();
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
  // Its app may go on calling. Each look for its grant lists KV keys, and the free plan allows few of those.
  const list = vi.spyOn(env.OAUTH_KV, "list");
  expect(await statuses()).toEqual([401, 401, 401, 401, 401, 401]);
  expect(await statuses()).toEqual([401, 401, 401, 401, 401, 401]);
  expect(list.mock.calls.length).toBeLessThanOrEqual(3);
  // Nor does disconnecting an agent that never was.
  list.mockClear();
  const home = await browser.get("/");
  const csrf = /name="csrf" value="([^"]+)"/.exec(home.text)![1]!;
  expect((await browser.post("/agents/remove", { csrf, id: "made-up" })).status).toBe(303);
  expect(list).not.toHaveBeenCalled();
});

it("an app can't change the page's security policy with the host it registers", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const browser = await join();
  const open = async (redirect_uri: string) => {
    const { client_id } = (await (await register({ redirect_uris: [redirect_uri] })).json()) as { client_id: string };
    return browser.request(`/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri, scope: "vehicle", code_challenge: "c".repeat(43), code_challenge_method: "S256" })}`);
  };
  for (const bad of ["https://a;sandbox;x.example/cb", "https://*/cb"]) {
    const answer = await open(bad);
    expect([bad, answer.status]).toEqual([bad, 400]);
    expect(answer.headers.get("Content-Security-Policy")).toMatch(/form-action 'self' ;/);
  }
  const good = await open("https://app.example:8443/cb");
  expect(good.status).toBe(200);
  expect(good.headers.get("Content-Security-Policy")).toContain("form-action 'self' https://app.example:8443;");
});

it("a bad request from an app is answered here, never by a redirect to the app", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const browser = await join();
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

it("the page that connects an agent names what it may do, and who asks", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const browser = await join();
  const { client_id } = (await (await register()).json()) as { client_id: string };
  const path = `/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, scope: "vehicle", code_challenge: "c".repeat(43), code_challenge_method: "S256" })}`;
  const fresh = (await browser.get(path)).text;
  expect(fresh).toContain("<strong>Send these commands:</strong> lock the doors, unlock the doors, start the engine");
  expect(fresh).toContain("Its own permission setting decides whether it asks you first. This site doesn't ask</li>");
  expect(fresh).not.toContain("After you say yes");
  await browser.submit(await browser.get("/"), "/commands", []);
  expect((await browser.get(path)).text).toContain("Use no commands");
  await browser.submit(await browser.get("/"), "/commands", [["lock_vehicle", "ask"], ["unlock_vehicle", "allow"]]);
  const { text } = await browser.get(path);
  expect(text).toContain("<strong>Send these commands:</strong> unlock the doors. Its own");
  expect(text).toContain("Send these after you say yes in its app, or to the agent in the chat if the app can't ask: lock the doors</li>");
});

it("the history says whether a command was approved in the popup or in the chat", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const browser = await join();
  await browser.submit(await browser.get("/"), "/commands", [["lock_vehicle", "ask"], ["unlock_vehicle", "ask"]]);
  const chat = await connect(browser);
  const text = await tool(chat.access_token, "lock_vehicle");
  const [, vin, confirmation_code] = /with vin "(\w+)" and confirmation_code "([\w-]+)"/.exec(text)!;
  expect((await browser.get("/")).text).not.toContain("approved in the");
  await tool(chat.access_token, "lock_vehicle", { vin, confirmation_code });
  const popup = await connect(browser);
  const id = (await ask(popup.access_token, "unlock_vehicle")).result.requestState;
  await ask(popup.access_token, "unlock_vehicle", { requestState: id, inputResponses: { approval: { action: "accept", content: {} } } });
  const { text: home } = await browser.get("/");
  expect(home).toMatch(/Unlock the doors<br><span class="quiet small">Agent, just now, approved in the popup/);
  expect(home).toMatch(/Lock the doors<br><span class="quiet small">Agent, just now, approved in the chat, says the agent/);
  // The same connection, without its popup.
  expect(await tool(popup.access_token, "unlock_vehicle")).toMatch(/in a popup/);
});

it("the website no longer answers for an agent's command", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const browser = await join();
  const home = await browser.get("/");
  const csrf = /name="csrf" value="([^"]+)"/.exec(home.text)![1]!;
  expect((await browser.get("/requests/abc")).status).toBe(404);
  expect((await browser.post("/requests/abc", { csrf, answer: "approve" })).status).toBe(404);
  // A form with a value or a name that no longer exists allows nothing.
  await browser.post("/commands", { csrf, lock_vehicle: "always", unlock_vehicle: "" });
  expect((await browser.get("/")).text).not.toMatch(ON);
  await browser.post("/commands", { csrf, command: "unlock_vehicle" });
  expect((await browser.get("/")).text).not.toMatch(ON);
});

it("signing in leads only to this site's own pages, without control characters", async () => {
  mockFord("1FTFW1ED5NFA00001");
  let n = 0;
  const next = async (path: string) => {
    ip = `198.51.100.${n++}`;
    const browser = new Browser(ORIGIN);
    const page = await browser.get("/ford");
    return (await browser.post("/ford/finish", { csrf: /name="csrf" value="([^"]+)"/.exec(page.text)![1]!, link: linkFor(page, `person${n}`), next: path })).location;
  };
  expect(await next("/authorize?client_id=a%20b&state=%0A")).toBe("/authorize?client_id=a%20b&state=%0A");
  for (const bad of ["/authorize?a\r\nSet-Cookie: x=y", "/authorize?a\tb", "/authorize?a\0", "/authorize?a\x7f", "/authorize?\u{1f600}", "/requests/abc", "//evil.example", "https://evil.example"]) {
    expect([bad, await next(bad)]).toEqual([bad, "/"]);
  }
});

it("an agent of an account from before is told to connect again, and can't renew its access", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const browser = await join();
  const agent = await connect(browser);
  // As if the account had been made with a key: nothing can reach it any more.
  const userId = browser.cookies.get("__Host-fp_session")!.split(".")[0]!;
  const old = fakeState(userId);
  old.storage.sql.exec("CREATE TABLE account (key_hash TEXT NOT NULL, commands TEXT);");
  users.set(userId, Object.assign(new User(old as unknown as DurableObjectState, env), { id: userId }));
  const response = await rpc(agent.access_token, "tools/list");
  expect([response.status, response.headers.get("WWW-Authenticate")]).toEqual([401, expect.stringContaining("resource_metadata")]);
  expect((await token({ grant_type: "refresh_token", refresh_token: agent.refresh_token, client_id: agent.client_id })).status).toBe(400);
  expect((await browser.get("/")).text).toContain("<h1>Sign in with Ford");
  await signIn(browser, "alice");
  expect((await rpc((await connect(browser)).access_token, "tools/list")).status).toBe(200);
});

it("an agent's key is stored nowhere in the clear", async () => {
  mockFord("1FTFW1ED5NFA00001");
  const browser = await join();
  const added = vi.spyOn(User.prototype, "addAgent");
  const { access_token } = await connect(browser);
  const { id, key } = await (added.mock.results[0]!.value as ReturnType<User["addAgent"]>);
  expect(await tool(access_token, "list_vehicles")).toContain("NFA00001");
  const kept = JSON.stringify([...kv.items]);
  expect(kept).toContain(id);
  expect(kept).not.toContain(key);
  expect(kept).not.toContain(access_token);
});

it("each person and each agent reaches only one account", async () => {
  mockFord("1FTFW1ED5NFA00001", "1FTFW1ED5NFA00002");
  const alice = await join("alice");
  const bob = await join("bob");
  for (const browser of [alice, bob]) await browser.submit(await browser.get("/"), "/commands", [["lock_vehicle", "ask"]]);
  const a = await connect(alice);
  const b = await connect(bob);
  expect(await tool(a.access_token, "list_vehicles")).toContain("NFA00001");
  const bobs = await tool(b.access_token, "list_vehicles");
  expect(bobs).toContain("NFA00002");
  expect(bobs).not.toContain("NFA00001");

  // Bob's agent can't see or answer what Alice's agent asked.
  const asked = await ask(a.access_token, "lock_vehicle");
  const id = asked.result.requestState;
  expect(asked.result.inputRequests.approval.params.message).toContain("NFA00001");
  expect(await tool(b.access_token, "command_status", { request_id: id })).toMatch(/no such request/);
  const yes = { requestState: id, inputResponses: { approval: { action: "accept", content: {} } } };
  expect((await ask(b.access_token, "lock_vehicle", yes)).result.content[0].text).toMatch(/doesn't belong/);
  expect((await bob.get("/")).text).not.toContain(id);
  expect(await tool(a.access_token, "command_status", { request_id: id })).toMatch(/waiting for the user/);

  // Disconnecting Alice's agent ends its access at once, and only its own.
  await alice.submit(await alice.get("/"), "/agents/remove");
  expect((await rpc(a.access_token, "tools/list")).status).toBe(401);
  expect((await token({ grant_type: "refresh_token", refresh_token: a.refresh_token, client_id: a.client_id })).status).toBe(400);
  expect((await rpc(b.access_token, "tools/list")).status).toBe(200);
});
