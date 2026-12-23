import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sameText } from "../src/crypto";
import { configProblem, type Env } from "../src/env";
import { FetchNet } from "../src/ford/net";
import { html } from "../src/html";
import { Limiter, networkOf } from "../src/limits";
import { User } from "../src/user";
import { FakeNet } from "./fake-net";
import { fakeState } from "./fake-workers";

const VIN = "1FTFW1ED5NFA00001";
const env = { PUBLIC_ORIGIN: "https://fordpass.example", TOKEN_KEY: Buffer.alloc(32, 7).toString("base64") } as Env;
const ALL = ["lock_vehicle", "refresh_vehicle"];

let net: FakeNet;
let state: ReturnType<typeof fakeState>;
let user: User;
let session: string;
let agent: string;

const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
const done = (type: string) => JSON.stringify({ _data: { states: { [type]: { commandId: "c", value: { toState: "SUCCESS" } } } } });
const settle = () => Promise.all(state.background);
const status = async (id: string) => (await user.agentCall(agent, "command_status", { request_id: id }))!.text;

async function signIn(): Promise<string> {
  const r = await user.signIn("usa", "SECRETidp");
  if ("problem" in r) throw new Error(r.problem);
  return r.secret;
}

async function ask(tool = "lock_vehicle"): Promise<string> {
  const r = await user.agentCall(agent, tool, { vin: VIN });
  const id = /requests\/([\w-]+)/.exec(r!.text)?.[1];
  if (!id) throw new Error(r!.text);
  return id;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
  net = new FakeNet()
    .on("api/token/v2", [200, { access_token: "SECRETford", refresh_token: "SECRETrefresh", expires_in: 31_000_000 }])
    .on("oidc/token", [200, { access_token: "SECRETcar", expires_in: 31_000_000 }])
    .on("/garage", [207, [{ vin: VIN, nickname: "Truck", profile: {} }]])
    .on("/commands", [200, { id: "c" }]);
  vi.spyOn(FetchNet.prototype, "send").mockImplementation((r) => net.send(r));
  vi.spyOn(FetchNet.prototype, "open").mockImplementation(() => net.open());
  state = fakeState("alice");
  user = new User(state as unknown as DurableObjectState, env);
  session = await signIn();
  await user.setCommands(session, ALL);
  agent = await user.addAgent(session, "client", "Agent", "localhost", true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("an approval after 5 minutes sends nothing", async () => {
  const id = await ask();
  later(300);
  await user.decide(session, id, true);
  await settle();
  expect(await status(id)).toMatch(/did not answer in time/);
  expect(net.count("/commands")).toBe(0);
});

it("an approval works once", async () => {
  const id = await ask();
  net.sockets.push([done("lock")], [done("lock")]);
  await Promise.all([user.decide(session, id, true), user.decide(session, id, true), user.decide(session, id, false)]);
  await settle();
  await user.decide(session, id, true);
  await settle();
  expect(net.count("/commands")).toBe(1);
  expect(await status(id)).toMatch(/^Done/);
});

it("nothing is sent for a disconnected agent or a command turned off meanwhile", async () => {
  const off = await ask();
  await user.setCommands(session, []);
  await user.decide(session, off, true);
  expect(await status(off)).toMatch(/turned off/);
  await user.setCommands(session, ALL);
  const gone = await ask();
  await user.removeAgent(session, agent);
  await user.decide(session, gone, true);
  await settle();
  expect(net.count("/commands")).toBe(0);
  expect(await user.agentTools(agent)).toBeNull();
  expect(await user.agentCall(agent, "vehicle_status", {})).toBeNull();
});

it("a command cut off by a restart ends as unknown, and is not sent again", async () => {
  const id = await ask();
  await user.decide(session, id, true);
  await settle();
  state.storage.sql.exec("UPDATE requests SET state = 'running'");
  later(241);
  expect(await status(id)).toMatch(/unknown.*may still be carried out/);
  await user.decide(session, id, true);
  await settle();
  expect(net.count("/commands")).toBe(1);
});

it("a vehicle is refreshed at most 24 times a day, across Ford sign-ins", async () => {
  for (let i = 0; i < 25; i++) {
    later(600);
    const id = await ask("refresh_vehicle");
    net.sockets.push([done("statusRefresh")]);
    await user.decide(session, id, true);
    await settle();
    expect(await status(id)).toMatch(i < 24 ? /^Done/ : /already refreshed 24 times/);
  }
  expect(net.count("/commands")).toBe(24);
});

it("reads, requests and waiting questions are limited", async () => {
  for (let i = 0; i < 5; i++) await ask();
  await expect(ask()).rejects.toThrow("Too many commands are waiting");
  for (let i = 0; i < 15; i++) {
    later(301);
    if (i % 5 === 0) later(3600);
    await ask();
  }
  for (let i = 0; i < 30; i++) await user.agentCall(agent, "list_vehicles", {});
  const before = net.sent.length;
  expect((await user.agentCall(agent, "list_vehicles", {}))!.text).toMatch(/30 times in an hour/);
  expect((await user.agentCall(agent, "vehicle_status", { vin: VIN }))!.text).toMatch(/30 times in an hour/);
  expect(net.sent.length).toBe(before);
  later(3601);
  expect((await user.agentCall(agent, "list_vehicles", {}))!.isError).toBe(false);
});

it("a sign-in that Ford keeps refusing is ended, so no later call reaches Ford until the user signs in again", async () => {
  await user.agentCall(agent, "list_vehicles", {});
  for (const tool of ["list_vehicles", "vehicle_status"]) {
    if (tool === "list_vehicles") net.on("/garage", [401, {}]);
    // The vehicle service refuses the websocket, and again after the refresh.
    else net.sockets.push(401, 401);
    expect((await user.agentCall(agent, tool, {}))!.text).toMatch(/just refreshed.*\/ford/);
    expect(await user.account(session)).toMatchObject({ ford: "ended" });
    const sent = net.sent.length;
    const open = vi.mocked(FetchNet.prototype.open).mock.calls.length;
    for (let i = 0; i < 5; i++) {
      for (const [name, args] of [["list_vehicles", {}], ["vehicle_status", {}], ["vehicle_status", { vin: VIN }]] as const) {
        expect((await user.agentCall(agent, name, args))!.text).toMatch(/Ford ended this session.*\/ford/);
      }
    }
    expect(net.sent.length).toBe(sent);
    expect(vi.mocked(FetchNet.prototype.open).mock.calls.length).toBe(open);
    net.on("/garage", [207, [{ vin: VIN, profile: {} }]]);
    later(3601);
    await signIn();
    expect((await user.agentCall(agent, "list_vehicles", {}))!.isError).toBe(false);
  }
});

it("a refused token is not sent again while Ford fails to refresh it", async () => {
  net.on("/garage", [401, {}]).on("cat-with-refresh-token", [503, {}]);
  // The answers are looked up in order, and the sign-in's entry matches every token request.
  net.answers.delete("api/token/v2");
  for (let i = 0; i < 8; i++) expect((await user.agentCall(agent, "list_vehicles", {}))!.isError).toBe(true);
  expect([net.count("/garage"), net.count("cat-with-refresh-token")]).toEqual([1, 3]);
  expect(await user.account(session)).toMatchObject({ ford: "connected" });
});

it("a vehicle that isn't in the user's garage never reaches the vehicle service", async () => {
  const other = "1FTFW1ED5NFA00002";
  const open = vi.mocked(FetchNet.prototype.open);
  for (const tool of ["vehicle_status", "lock_vehicle", "vehicle_status"]) {
    expect(await user.agentCall(agent, tool, { vin: other })).toMatchObject({ isError: true, text: expect.stringContaining("no vehicle with that `vin`") });
  }
  expect(open).not.toHaveBeenCalled();
  // The garage was read once and remembered.
  expect(net.count("/garage")).toBe(1);
  expect(await user.account(session)).toMatchObject({ ford: "connected", requests: [] });
  // A vehicle added since is known after list_vehicles.
  net.on("/garage", [207, [{ vin: VIN, profile: {} }, { vin: other, profile: {} }]]);
  await user.agentCall(agent, "list_vehicles", {});
  await user.agentCall(agent, "vehicle_status", { vin: other });
  expect(open).toHaveBeenCalledTimes(1);
});

it("signing in again keeps the account and the other browsers, and replaces Ford's tokens", async () => {
  net.on("api/token/v2", [200, { access_token: "SECRETnewer", refresh_token: "SECRETrefresh2", expires_in: 31_000_000 }]);
  const other = await signIn();
  expect(other).not.toBe(session);
  for (const s of [session, other]) expect(await user.account(s)).toMatchObject({ ford: "connected", commands: ALL, agents: [{ id: agent }] });
  await user.agentCall(agent, "list_vehicles", {});
  expect(net.sent.at(-1)!.headers["auth-token"]).toBe("SECRETnewer");
  await user.logout(other);
  expect([await user.hasSession(other), await user.hasSession(session)]).toEqual([false, true]);
  const third = await signIn();
  await user.logout(session, true);
  expect([await user.hasSession(session), await user.hasSession(third)]).toEqual([false, false]);
  expect(await user.agentTools(agent)).not.toBeNull();
});

it("a Ford account signs in at most 10 times an hour, and a failed sign-in changes nothing", async () => {
  net.on("api/token/v2", [500, {}]);
  for (let i = 0; i < 10; i++) await expect(signIn()).rejects.toThrow("Ford gave no token (HTTP 500).");
  const sent = net.sent.length;
  await expect(signIn()).rejects.toThrow("Too many sign-ins in an hour; try again later.");
  expect(net.sent.length).toBe(sent);
  expect(await user.account(session)).toMatchObject({ ford: "connected", commands: ALL });
  const nobody = fakeState("nobody");
  expect(await new User(nobody as unknown as DurableObjectState, env).signIn("usa", "SECRETidp")).toEqual({ problem: "Ford gave no token (HTTP 500)." });
  expect(nobody.storage.sql.exec("SELECT name FROM sqlite_master").toArray()).toEqual([]);
});

it("an account from before Ford was the only sign-in is erased as soon as anything reaches it", async () => {
  const old = fakeState("old");
  old.storage.sql.exec("CREATE TABLE account (key_hash TEXT NOT NULL, commands TEXT, ford_tokens TEXT); CREATE TABLE agents (id TEXT, name TEXT); CREATE TABLE sessions (hash TEXT, expires_at INTEGER);");
  old.storage.sql.exec("INSERT INTO account VALUES (?, ?, ?)", "hash", "[]", "v1.sealed.tokens");
  old.storage.sql.exec("INSERT INTO agents VALUES (?, ?)", "agent", "Agent");
  const opened = new User(old as unknown as DurableObjectState, env);
  expect(await opened.agentTools("agent")).toBeNull();
  expect(await opened.hasSession("any")).toBe(false);
  expect(old.storage.sql.exec("SELECT name FROM sqlite_master").toArray()).toEqual([]);
  // A current account stays when its object starts again.
  expect(await new User(state as unknown as DurableObjectState, env).hasSession(session)).toBe(true);
});

/** Holds back Ford's answers until `release` is called. `reached` resolves at the first request. */
function holdFord() {
  let release!: () => void;
  let arrive!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const reached = new Promise<void>((r) => (arrive = r));
  vi.spyOn(FetchNet.prototype, "send").mockImplementation(async (r) => {
    arrive();
    await held;
    return net.send(r);
  });
  return { release, reached };
}

it("deleting the account waits for a sign-in under way, so nothing of it stays", async () => {
  const ford = holdFord();
  const signing = signIn();
  await ford.reached;
  const deleting = user.destroy();
  ford.release();
  const late = await signing;
  await deleting;
  expect(await user.hasSession(late)).toBe(false);
  expect(state.storage.sql.exec("SELECT name FROM sqlite_master").toArray()).toEqual([]);
});

it("secrets are compared in full", () => {
  expect(sameText("abc", "abc")).toBe(true);
  for (const [a, b] of [["abc", "abd"], ["abc", "xbc"], ["abc", "ab"], ["ab", "abc"], ["", "a"], ["a", ""]] as const) expect(sameText(a, b)).toBe(false);
});

it("every website method refuses a session that is wrong, old or signed out", async () => {
  const calls = (s: string): Promise<unknown>[] => [
    user.logout(s), user.logout(s, true), user.account(s), user.fordDisconnect(s),
    user.setCommands(s, ALL), user.addAgent(s, "c", "n", "h", false), user.removeAgent(s, agent), user.request(s, "x"), user.decide(s, "x", true),
  ];
  const refused = async (s: string) => {
    for (const r of await Promise.allSettled(calls(s))) expect(r).toMatchObject({ status: "rejected", reason: { message: "no such session" } });
  };
  await refused("wrong");
  later(30 * 86_400 + 1);
  await refused(session);
});

it("disconnecting Ford and deleting the account remove the tokens", async () => {
  await user.fordDisconnect(session);
  expect((await user.agentCall(agent, "vehicle_status", { vin: VIN }))!.text).toMatch(/No Ford account is connected.*\/ford/);
  await expect(ask()).rejects.toThrow("No Ford account");
  await user.destroy();
  expect(await user.hasSession(session)).toBe(false);
  expect(await user.agentTools(agent)).toBeNull();
  expect(state.storage.sql.exec("SELECT name FROM sqlite_master").toArray()).toEqual([]);
});

it("a use counts against all of its limits or none of them", () => {
  const limiter = new Limiter(fakeState("limits") as unknown as DurableObjectState, env);
  const one = { key: "one", max: 2, windowS: 60 };
  const total = { key: "total", max: 3, windowS: 600 };
  expect([1, 2, 3].map(() => limiter.take([one, total]))).toEqual([0, 0, 60]);
  // The refused use did not count, so the total has room for exactly one more.
  expect([1, 2].map(() => limiter.take([{ ...one, key: "other" }, total]))).toEqual([0, 600]);
  later(59);
  expect(limiter.take([one])).toBe(1);
  later(1);
  expect(limiter.take([one])).toBe(0);
  expect(limiter.take([one, total])).toBe(540);
});

it("an IPv6 sender is limited by its /64, however the address is written", () => {
  const from = (ip: string) => networkOf(new Request("https://fordpass.example", { headers: { "CF-Connecting-IP": ip } }));
  expect(from("203.0.113.1")).toBe("203.0.113.1");
  expect(from("2001:db8:0:1::5")).toBe("2001:db8:0:1");
  expect(from("2001:0DB8:0000:0001:ffff:0:0:9")).toBe("2001:db8:0:1");
  expect(from("2001:db8::9")).toBe("2001:db8:0:0");
  expect(from("2001:db8:0:2::5")).not.toBe(from("2001:db8:0:1::5"));
});

it("the test server setting can't be used in production", () => {
  expect(configProblem(env)).toBeNull();
  expect(configProblem({ ...env, FORD_TEST_SERVER: "http://127.0.0.1:9000" })).toMatch(/only on this computer/);
  expect(configProblem({ ...env, PUBLIC_ORIGIN: "http://localhost:8787", FORD_TEST_SERVER: "http://evil.example:80" })).toMatch(/only on this computer/);
  expect(configProblem({ ...env, PUBLIC_ORIGIN: "http://fordpass.example" })).toMatch(/https/);
});

it("html escapes what is put into it", () => {
  expect(html`<p title="${`"'<&`}">${["<b>", html`<i>`, null, false, 1]}</p>`.text).toBe('<p title="&quot;&#39;&lt;&amp;">&lt;b&gt;<i>1</p>');
});
