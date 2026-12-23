import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sameText } from "../src/crypto";
import { configProblem, type Env } from "../src/env";
import { FetchNet, NetError } from "../src/ford/net";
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

async function ask(tool = "lock_vehicle"): Promise<string> {
  const r = await user.agentCall(agent, tool, { vin: VIN });
  const id = /requests\/([\w-]+)/.exec(r!.text)?.[1];
  if (!id) throw new Error(r!.text);
  return id;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
  net = new FakeNet()
    .on("oauth2/v2.0/token", [200, { access_token: "SECRETidp" }])
    .on("api/token/v2", [200, { access_token: "SECRETford", refresh_token: "SECRETrefresh", expires_in: 31_000_000 }])
    .on("oidc/token", [200, { access_token: "SECRETcar", expires_in: 31_000_000 }])
    .on("/garage", [207, [{ vin: VIN, nickname: "Truck", profile: {} }]])
    .on("/commands", [200, { id: "c" }]);
  vi.spyOn(FetchNet.prototype, "send").mockImplementation((r) => net.send(r));
  vi.spyOn(FetchNet.prototype, "open").mockImplementation(() => net.open());
  state = fakeState("alice");
  user = new User(state as unknown as DurableObjectState, env);
  const key = await user.create();
  session = (await user.login(key.split("_").slice(2).join("_")))!;
  expect(await user.fordStart(session, "usa")).toBeNull();
  const { url } = (await user.fordPending(session))!;
  expect(await user.fordFinish(session, `fordapp://userauthorized/?code=c&state=${new URL(url).searchParams.get("state")}`)).toBeNull();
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

it("a Ford sign-in can be finished only in the browser that started it", async () => {
  const key = (await user.newKey(session)).split("_").slice(2).join("_");
  const other = (await user.login(key))!;
  await user.fordStart(session, "usa");
  expect(await user.fordPending(other)).toBeNull();
  expect(await user.fordFinish(other, "fordapp://userauthorized/?code=c&state=s")).toMatch(/No sign-in is in progress in this browser/);
  later(3601);
  expect(await user.fordPending(session)).toBeNull();
});

/** Starts a sign-in and returns the link that Ford would end at. */
async function startSignIn(): Promise<string> {
  expect(await user.fordStart(session, "usa")).toBeNull();
  const { url } = (await user.fordPending(session))!;
  return `fordapp://userauthorized/?code=c&state=${new URL(url).searchParams.get("state")}`;
}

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

it("a sign-in that ends late leaves a newer one alone", async () => {
  for (const answer of [[200, { access_token: "SECRETidp" }], [400, {}]] as [number, unknown][]) {
    net.on("oauth2/v2.0/token", answer);
    const old = await startSignIn();
    const ford = holdFord();
    const finishing = user.fordFinish(session, old);
    await ford.reached;
    const newer = await startSignIn();
    ford.release();
    await finishing;
    net.on("oauth2/v2.0/token", [200, { access_token: "SECRETidp" }]);
    expect(await user.fordFinish(session, newer)).toBeNull();
    expect(await user.fordPending(session)).toBeNull();
  }
});

it("a sign-in is checked when its turn comes, not before", async () => {
  // The same link twice at once: the second must not send the code again.
  const link = await startSignIn();
  const before = net.count("oauth2/v2.0/token");
  // Either may come first, because each hashes its session secret before it waits.
  const both = await Promise.all([user.fordFinish(session, link), user.fordFinish(session, link)]);
  expect(both).toContain(null);
  expect(both.find((r) => r !== null)).toMatch(/No sign-in is in progress in this browser/);
  expect(net.count("oauth2/v2.0/token")).toBe(before + 1);

  // Signed out while waiting for its turn, behind a try that failed but left the link usable.
  const again = await startSignIn();
  net.on("oauth2/v2.0/token", new NetError("timed out"), [200, { access_token: "SECRETidp" }]);
  const ford = holdFord();
  const running = user.fordFinish(session, again);
  await ford.reached;
  const waiting = user.fordFinish(session, again);
  await user.logout(session);
  ford.release();
  expect(await running).toMatch(/timed out/);
  expect(await waiting).toMatch(/No sign-in is in progress/);
  expect(net.count("oauth2/v2.0/token")).toBe(before + 2);
});

it("secrets are compared in full", () => {
  expect(sameText("abc", "abc")).toBe(true);
  for (const [a, b] of [["abc", "abd"], ["abc", "xbc"], ["abc", "ab"], ["ab", "abc"], ["", "a"], ["a", ""]] as const) expect(sameText(a, b)).toBe(false);
});

it("every website method refuses a session that is wrong, old or signed out", async () => {
  const calls = (s: string): Promise<unknown>[] => [
    user.logout(s), user.newKey(s), user.account(s), user.fordStart(s, "usa"), user.fordPending(s), user.fordFinish(s, ""), user.fordDisconnect(s),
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
