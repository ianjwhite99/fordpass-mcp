import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configProblem, type Env } from "../src/env";
import { FetchNet } from "../src/ford/net";
import { html } from "../src/html";
import { Registry } from "../src/registry";
import { User } from "../src/user";
import { FakeNet } from "./fake-net";
import { fakeState } from "./fake-workers";

const VIN = "1FTFW1ED5NFA00001";
const env = { PUBLIC_ORIGIN: "https://fordpass.example", TOKEN_KEY: Buffer.alloc(32, 7).toString("base64"), ADMIN_KEY: "k".repeat(40) } as Env;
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

it("invites work once and for 7 days", async () => {
  const r = new Registry(fakeState("registry") as unknown as DurableObjectState, env);
  const code = await r.createInvite("Ann");
  expect(await r.redeem("fpi_wrong", "u0")).toBe(false);
  // Each call hashes the code first, so either one can get to the invite first.
  const [first, second] = await Promise.all([r.redeem(code, "u1"), r.redeem(code, "u2")]);
  expect([first, second].filter(Boolean)).toHaveLength(1);
  const winner = first ? "u1" : "u2";
  const old = await r.createInvite("Ben");
  later(7 * 86_400);
  expect(await r.redeem(old, "u3")).toBe(false);
  expect(r.overview()).toMatchObject({ invites: [], members: [{ userId: winner, note: "Ann" }] });
});

it("the owner's key and sessions are checked, and tries are counted", async () => {
  const r = new Registry(fakeState("registry") as unknown as DurableObjectState, env);
  expect(await r.adminLogin("wrong")).toBeNull();
  const s = (await r.adminLogin(env.ADMIN_KEY))!;
  expect(await r.isAdmin(s)).toBe(true);
  expect(await r.isAdmin("")).toBe(false);
  later(12 * 3600);
  expect(await r.isAdmin(s)).toBe(false);
  expect([1, 2, 3].map(() => r.allow("ip", 2, 60))).toEqual([true, true, false]);
  expect(r.allow("other", 2, 60)).toBe(true);
  later(60);
  expect(r.allow("ip", 2, 60)).toBe(true);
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
