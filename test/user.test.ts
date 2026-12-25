import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newHolder, openAs, sameText, sealFor, sha256, Vault } from "../src/crypto";
import { type AgentAccess, configProblem, type Env } from "../src/env";
import { FetchNet } from "../src/ford/net";
import { html } from "../src/html";
import { Limiter, networkOf } from "../src/limits";
import type { Answer, Reply } from "../src/mcp";
import { User } from "../src/user";
import { FakeNet } from "./fake-net";
import { fakeState } from "./fake-workers";

const VIN = "1FTFW1ED5NFA00001";
const env = { PUBLIC_ORIGIN: "https://fordpass.example", TOKEN_KEY: Buffer.alloc(32, 7).toString("base64") } as Env;
const ASK = { lock_vehicle: "ask", refresh_vehicle: "ask" };

let net: FakeNet;
let state: ReturnType<typeof fakeState>;
let user: User;
let session: string;
let agent: AgentAccess;

const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
const done = (type: string) => JSON.stringify({ _data: { states: { [type]: { commandId: "c", value: { toState: "SUCCESS" } } } } });
const settle = () => Promise.all(state.background);
const status = async (id: string, canAsk = true) => (await use("command_status", { request_id: id }, canAsk)).text;
/** What the settings page says became of the commands, the newest first. */
const history = async () => (await user.account(session)).requests.map((r) => [r.tool, r.state, r.approval]);

/** Uses a tool from an app that can show questions. */
async function use(tool: string, args: Record<string, string> = {}, canAsk = true): Promise<Reply> {
  const r = await user.agentCall(agent, tool, args, canAsk);
  if (!r || !("text" in r)) throw new Error("a question, or disconnected");
  return r;
}

async function signIn(): Promise<string> {
  const r = await user.signIn("usa", "SECRETidp");
  if ("problem" in r) throw new Error(r.problem);
  return r.secret;
}

/** Uses a command that needs approval, and returns the id of the question. */
async function ask(tool = "lock_vehicle"): Promise<string> {
  const r = await user.agentCall(agent, tool, { vin: VIN }, true);
  if (!r || !("question" in r)) throw new Error(r?.text);
  return r.id;
}

/** What the agent is told once its app has sent the user's answer. */
async function answer(id: string, a: Answer, tool = "lock_vehicle", args: Record<string, string> = {}, who = agent): Promise<string> {
  const r = await user.agentAnswer(who, tool, args, id, a);
  return r === null ? "disconnected" : "text" in r ? r.text : "asked again";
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
  await user.setCommands(session, ASK);
  agent = await user.addAgent(session, "client", "Agent", "localhost", true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("a yes sends the command once, however often it arrives", async () => {
  const id = await ask();
  expect(net.count("/commands")).toBe(0);
  expect(await status(id)).toMatch(/waiting for the user/);
  net.sockets.push([done("lock")], [done("lock")]);
  const answers = await Promise.all([answer(id, "yes"), answer(id, "yes"), answer(id, "no")]);
  expect(answers).toEqual(Array(3).fill("Done: the vehicle confirmed lock_vehicle."));
  expect(await answer(id, "yes")).toMatch(/^Done/);
  expect(net.count("/commands")).toBe(1);
});

it("no, a closed question, a missing answer and a late yes send nothing", async () => {
  const no = await ask();
  expect(await answer(no, "no")).toMatch(/did not approve lock_vehicle, so nothing was sent/);
  expect(await answer(no, "yes")).toMatch(/did not approve/);
  const closed = await ask();
  expect(await answer(closed, "none")).toMatch(/did not answer in time, so nothing was sent/);
  expect(await answer(closed, "yes")).toMatch(/did not answer/);
  const missing = await ask();
  expect(await answer(missing, null)).toBe("asked again");
  later(299);
  expect(await answer(missing, null)).toBe("asked again");
  later(1);
  expect(await answer(missing, "yes")).toMatch(/did not answer in time, so nothing was sent/);
  await settle();
  expect(net.count("/commands")).toBe(0);
});

it("an answer counts only for the same command, vehicle and agent", async () => {
  const id = await ask();
  const other = await user.addAgent(session, "client2", "Other", "localhost", true);
  expect(await answer(id, "yes", "refresh_vehicle")).toMatch(/doesn't belong/);
  expect(await answer(id, "yes", "lock_vehicle", { vin: "1FTFW1ED5NFA00002" })).toMatch(/doesn't belong/);
  expect(await answer(id, "yes", "lock_vehicle", {}, other)).toMatch(/doesn't belong/);
  expect(await answer("made-up", "yes")).toMatch(/doesn't belong/);
  expect(net.count("/commands")).toBe(0);
  expect(await status(id)).toMatch(/waiting/);
});

it("the question says what will happen to which vehicle", async () => {
  await user.setCommands(session, { unlock_vehicle: "ask" });
  expect(await user.agentCall(agent, "unlock_vehicle", {}, true)).toMatchObject({
    question: `Unlock the doors? Vehicle: Truck, VIN ${VIN}. Anyone near the vehicle can then get in. Decline if you didn't ask for this.`,
  });
});

/** Uses a command from an app that can't show questions, and returns the code for the yes in the chat. */
async function askInChat(tool = "lock_vehicle", args: Record<string, string> = {}): Promise<string> {
  const { text, isError } = await use(tool, args, false);
  const code = /confirmation_code "([\w-]{22})"/.exec(text)?.[1];
  if (isError || !code) throw new Error(text);
  return code;
}
const confirm = async (code: string, tool = "lock_vehicle", args: Record<string, string> = { vin: VIN }) => (await use(tool, { ...args, confirmation_code: code }, false)).text;

it("without elicitation, the first call sends nothing and has the agent ask, and the confirmed call sends once", async () => {
  await user.setCommands(session, { unlock_vehicle: "ask" });
  const first = await use("unlock_vehicle", {}, false);
  expect(first.isError).toBe(false);
  expect(first.text).toMatch(/^Nothing was sent\..*you have to ask them in the chat/);
  expect(first.text).toContain(`"Unlock the doors? Vehicle: Truck, VIN ${VIN}. Anyone near the vehicle can then get in.`);
  expect(first.text).toContain("Say no if you didn't ask for this.");
  expect(first.text).toMatch(new RegExp(`Only if they clearly say yes, call unlock_vehicle again with vin "${VIN}" and confirmation_code "[\\w-]{22}"`));
  const code = /confirmation_code "([\w-]+)"/.exec(first.text)![1]!;
  expect(await status(code, false)).toMatch(/waiting for the user/);
  // However often it calls without the code, and with an empty one, which some models fill in.
  await askInChat("unlock_vehicle");
  await askInChat("unlock_vehicle", { confirmation_code: "" });
  await settle();
  expect(net.count("/commands")).toBe(0);

  net.sockets.push([done("unlock")], [done("unlock")]);
  const both = await Promise.all([confirm(code, "unlock_vehicle", { vin: VIN }), confirm(code, "unlock_vehicle", { vin: VIN })]);
  expect(both).toEqual(["Done: the vehicle confirmed unlock_vehicle.", expect.stringMatching(/already used, so nothing was sent this time/)]);
  expect(await confirm(code, "unlock_vehicle")).toMatch(/already used/);
  await settle();
  expect(net.count("/commands")).toBe(1);
});

it("a code expires after 5 minutes", async () => {
  const code = await askInChat();
  later(300);
  expect(await confirm(code)).toMatch(/has expired, so nothing was sent/);
  const inTime = await askInChat();
  later(299);
  net.sockets.push([done("lock")]);
  expect(await confirm(inTime)).toMatch(/^Done/);
  expect(net.count("/commands")).toBe(1);
});

it("a code counts only for the same user, agent, command and vehicle", async () => {
  const second = "1FTFW1ED5NFA00002";
  net.on("/garage", [207, [{ vin: VIN, nickname: "Truck", profile: {} }, { vin: second, profile: {} }]]);
  const code = await askInChat("lock_vehicle", { vin: VIN });
  const other = await user.addAgent(session, "client2", "Other", "localhost", true);
  const wrong = /doesn't belong to this command and vehicle, so nothing was sent/;
  expect(await confirm(code, "refresh_vehicle", { vin: VIN })).toMatch(wrong);
  expect(await confirm(code, "lock_vehicle", { vin: second })).toMatch(wrong);
  expect(await confirm("made-up", "lock_vehicle", { vin: VIN })).toMatch(wrong);
  expect(await user.agentCall(other, "lock_vehicle", { vin: VIN, confirmation_code: code }, false)).toEqual({ isError: true, text: expect.stringMatching(wrong) });

  const bob = new User(fakeState("bob") as unknown as DurableObjectState, env);
  const signedIn = await bob.signIn("usa", "SECRETidp");
  if ("problem" in signedIn) throw new Error(signedIn.problem);
  await bob.setCommands(signedIn.secret, ASK);
  const bobs = await bob.addAgent(signedIn.secret, "client", "Agent", "localhost", true);
  expect(await bob.agentCall(bobs, "lock_vehicle", { vin: VIN, confirmation_code: code }, false)).toEqual({ isError: true, text: expect.stringMatching(wrong) });

  await settle();
  expect(net.count("/commands")).toBe(0);
  // None of that used it up.
  net.sockets.push([done("lock")]);
  expect(await confirm(code, "lock_vehicle", { vin: VIN })).toMatch(/^Done/);
});

it("a code does nothing for a command turned off meanwhile, or a disconnected agent", async () => {
  const off = await askInChat();
  await user.setCommands(session, {});
  expect(await confirm(off)).toMatch(/did not approve lock_vehicle, so nothing was sent/);
  expect((await use("lock_vehicle", {}, false)).text).toMatch(/turned off, so nothing was sent/);
  await user.setCommands(session, ASK);
  expect(await confirm(off)).toMatch(/did not approve/);
  const gone = await askInChat();
  await user.removeAgent(session, agent.id);
  expect(await user.agentCall(agent, "lock_vehicle", { vin: VIN, confirmation_code: gone }, false)).toBeNull();
  await settle();
  expect(net.count("/commands")).toBe(0);
});

it("a code can't stand in for the app's own question, nor the other way round", async () => {
  const code = await askInChat();
  expect(await user.agentCall(agent, "lock_vehicle", { confirmation_code: code }, true)).toHaveProperty("question");
  expect(await answer(code, "yes")).toMatch(/waiting for the user/);
  expect(await confirm(await ask())).toMatch(/in a popup/);
  // Nor for an agent that never had a popup, if it got hold of the id of a question.
  const id = await ask();
  state.storage.sql.exec("UPDATE agents SET popup = 0");
  expect(await confirm(id)).toMatch(/doesn't belong/);
  await settle();
  expect(net.count("/commands")).toBe(0);
});

it("an agent whose app could show the popup gets no code any more, and its older codes are worth nothing", async () => {
  const older = await askInChat();
  const chatOnly = await user.addAgent(session, "client2", "Chat only", "localhost", true);
  await user.agentCanAsk(agent.id);
  const refused = await use("lock_vehicle", {}, false);
  expect(refused).toEqual({ isError: true, text: expect.stringMatching(/^Nothing was sent\..*in a popup.*A yes in this chat doesn't count/) });
  expect(refused.text).not.toMatch(/confirmation_code|https?:|website|settings/);
  expect(await confirm(older)).toBe(refused.text);
  const seen = async (who: AgentAccess) => (await user.agentTools(who.id))!.filter((t) => t.popupOnly).map((t) => t.name);
  expect([await seen(agent), await seen(chatOnly)]).toEqual([["lock_vehicle", "refresh_vehicle"], []]);
  await settle();
  expect(net.count("/commands")).toBe(0);
  // The popup goes on working, and an agent whose app never had one still asks in the chat.
  net.sockets.push([done("lock")]);
  expect(await answer(await ask(), "yes")).toMatch(/^Done/);
  expect(await user.agentCall(chatOnly, "lock_vehicle", {}, false)).toMatchObject({ isError: false, text: expect.stringContaining("confirmation_code") });
  // A command that needs no yes needs no popup.
  await user.setCommands(session, { lock_vehicle: "allow" });
  net.sockets.push([done("lock")]);
  expect((await use("lock_vehicle", {}, false)).text).toMatch(/^Done/);
});

it("one question in the popup is enough to end the fallback, and connecting again starts over", async () => {
  await answer(await ask(), "no");
  expect((await use("lock_vehicle", {}, false)).text).toMatch(/in a popup/);
  agent = await user.addAgent(session, "client", "Agent", "localhost", true);
  await askInChat();
});

it("the history tells a yes in the popup from one in the chat", async () => {
  net.sockets.push([done("lock")], [done("statusRefresh")], [done("unlock")]);
  await confirm(await askInChat());
  await answer(await ask("refresh_vehicle"), "yes", "refresh_vehicle");
  await answer(await ask(), "no");
  await user.setCommands(session, { ...ASK, unlock_vehicle: "allow" });
  await use("unlock_vehicle");
  expect(await history()).toEqual([
    ["unlock_vehicle", "done", ""], ["lock_vehicle", "declined", ""], ["refresh_vehicle", "done", "popup"], ["lock_vehicle", "done", "chat"],
  ]);
});

it("turning a command off declines what is waiting for it, and turning it on again doesn't bring that back", async () => {
  const code = await askInChat();
  const other = await askInChat("refresh_vehicle");
  const popup = await user.addAgent(session, "client2", "Popup", "localhost", true);
  const asked = await user.agentCall(popup, "lock_vehicle", {}, true);
  if (!asked || !("question" in asked)) throw new Error("no question");
  await user.setCommands(session, { refresh_vehicle: "ask" });
  expect(await history()).toEqual([["lock_vehicle", "declined", ""], ["refresh_vehicle", "waiting_in_chat", ""], ["lock_vehicle", "declined", ""]]);
  await user.setCommands(session, ASK);
  expect(await confirm(code)).toMatch(/did not approve lock_vehicle, so nothing was sent/);
  expect(await answer(asked.id, "yes", "lock_vehicle", {}, popup)).toMatch(/did not approve/);
  await settle();
  expect(net.count("/commands")).toBe(0);
  net.sockets.push([done("statusRefresh")]);
  expect(await confirm(other, "refresh_vehicle")).toMatch(/^Done/);
});

it("disconnecting Ford declines everything that is waiting, so signing in again doesn't bring it back", async () => {
  const code = await askInChat();
  const popup = await user.addAgent(session, "client2", "Popup", "localhost", true);
  const asked = await user.agentCall(popup, "refresh_vehicle", {}, true);
  if (!asked || !("question" in asked)) throw new Error("no question");
  await user.fordDisconnect(session);
  expect(await history()).toEqual([["refresh_vehicle", "declined", ""], ["lock_vehicle", "declined", ""]]);
  await signIn();
  expect(await confirm(code)).toMatch(/did not approve/);
  expect(await answer(asked.id, "yes", "refresh_vehicle", {}, popup)).toMatch(/did not approve/);
  await settle();
  expect(net.count("/commands")).toBe(0);
});

it("a command asked for while Ford is being disconnected doesn't start waiting", async () => {
  const ford = holdFord("/garage");
  const call = use("lock_vehicle", {}, false);
  await ford.reached;
  await user.fordDisconnect(session);
  ford.release();
  expect((await call).text).toMatch(/No Ford account is connected/);
  expect(await history()).toEqual([]);
});

it("a code needs the vehicle it was given for, named again", async () => {
  const code = await askInChat();
  for (const args of [{}, { vin: "" }, { vin: "1FTFW1ED5NFA00002" }] as Record<string, string>[]) {
    expect(await confirm(code, "lock_vehicle", args)).toMatch(/doesn't belong to this command and vehicle, so nothing was sent/);
  }
  await settle();
  expect(net.count("/commands")).toBe(0);
  net.sockets.push([done("lock")]);
  expect(await confirm(code)).toMatch(/^Done/);
});

/** Ford's copy of the climate settings, which a change replaces. */
function fordClimate(): Record<string, string> {
  const saved: Record<string, string> = { SetPointTemp_Rq: "22_0", RccRearDefrost_Rq: "On", RccHeatedWindshield_Rq: "Off" };
  vi.mocked(FetchNet.prototype.send).mockImplementation(async (r) => {
    if (!r.url.includes("/rcc/")) return net.send(r);
    net.sent.push(r);
    const prefs = Object.entries(saved).map(([preferenceType, preferenceValue]) => ({ preferenceType, preferenceValue }));
    // Slow enough that two changes would both read before either writes, if nothing kept them apart.
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (r.method === "PUT") for (const p of JSON.parse(r.body!).userPreferences) saved[p.preferenceType] = p.preferenceValue;
    return { status: 200, body: JSON.stringify(r.method === "PUT" ? { status: 200 } : { rccUserProfiles: prefs }) };
  });
  return saved;
}

it("a yes counts only for the climate settings that the question named", async () => {
  const saved = fordClimate();
  const tool = "set_climate_settings";
  await user.setCommands(session, { [tool]: "ask" });
  const code = await askInChat(tool, { temperature: "70 F" });
  for (const other of [{ temperature: "80 F" }, { temperature: "70 F", rear_defrost: "off" }]) expect(await confirm(code, tool, { vin: VIN, ...other } as Record<string, string>)).toMatch(/doesn't belong.*and the settings that came with it/);
  expect(await confirm(code, tool, { vin: VIN })).toMatch(/at least one setting to change, so nothing was sent/);
  expect(net.count("/rcc/")).toBe(0);
  expect(await confirm(code, tool, { vin: VIN, temperature: "70 F" })).toMatch(/^Ford accepted the change and now shows/);
  expect(saved).toEqual({ SetPointTemp_Rq: "21_0", RccRearDefrost_Rq: "On", RccHeatedWindshield_Rq: "Off" });

  const asked = await user.agentCall(agent, tool, { rear_defrost: "off" }, true);
  if (!asked || !("question" in asked)) throw new Error("no question");
  expect(asked.question).toBe(`Change the climate settings: rear defrost off? Vehicle: Truck, VIN ${VIN}. Decline if you didn't ask for this.`);
  for (const other of [{}, { rear_defrost: "on" }, { rear_defrost: "off", temperature: "80 F" }]) expect(await answer(asked.id, "yes", tool, other as Record<string, string>)).toMatch(/doesn't belong/);
  expect(saved["RccRearDefrost_Rq"]).toBe("On");
  expect(await answer(asked.id, "yes", tool, { rear_defrost: "off" })).toMatch(/^Ford accepted/);
  expect(saved).toEqual({ SetPointTemp_Rq: "21_0", RccRearDefrost_Rq: "Off", RccHeatedWindshield_Rq: "Off" });
  expect(await history()).toEqual([[tool, "sent", "popup"], [tool, "sent", "chat"]]);
});

it("two changes of the climate settings at the same time both last, and off refuses them", async () => {
  const saved = fordClimate();
  await user.setCommands(session, { set_climate_settings: "allow" });
  await use("list_vehicles");
  await Promise.all([use("set_climate_settings", { rear_defrost: "off" }), use("set_climate_settings", { heated_windshield: "on" })]);
  expect(saved).toEqual({ SetPointTemp_Rq: "22_0", RccRearDefrost_Rq: "Off", RccHeatedWindshield_Rq: "On" });
  expect(JSON.parse((await use("climate_settings")).text)).toEqual({ vin: VIN, saved_at_ford: { temperature: "22 °C (71.6 °F)", heated_windshield: "on", rear_defrost: "off" } });
  await user.setCommands(session, {});
  const before = net.count("/rcc/");
  expect(await use("set_climate_settings", { rear_defrost: "on" })).toMatchObject({ isError: true, text: expect.stringMatching(/turned off, so nothing was sent/) });
  expect(net.count("/rcc/")).toBe(before);
});

it("commands that are newer than an account start off in it, and a new account allows them", async () => {
  const newer = ["zone_lighting", "set_charging_settings", "trailer_light_check", "refresh_pro_power", "set_guard_mode"];
  // As an account that allowed everything there was before them is stored.
  const { commands } = await user.account(session);
  const older = Object.keys(commands).filter((name) => !newer.includes(name));
  state.storage.sql.exec("UPDATE account SET commands = ?", JSON.stringify(Object.fromEntries(older.map((name) => [name, "allow"]))));
  const args: Record<string, Record<string, string>> = { zone_lighting: { zone: "all" }, set_charging_settings: { charge_limit: "80" }, trailer_light_check: { action: "start" }, set_guard_mode: { state: "off" } };
  const offered = (await user.agentTools(agent.id))!.map((t) => t.name);
  for (const name of newer) {
    expect(offered).not.toContain(name);
    expect(await use(name, args[name])).toMatchObject({ isError: true, text: expect.stringMatching(/turned off, so nothing was sent/) });
  }
  expect(offered).toEqual(expect.arrayContaining([...older, "vehicle_health", "guard_mode_status"]));
  const bob = new User(fakeState("bob") as unknown as DurableObjectState, env);
  const signedIn = await bob.signIn("usa", "SECRETidp");
  if ("problem" in signedIn) throw new Error(signedIn.problem);
  expect((await bob.account(signedIn.secret)).commands).toMatchObject(Object.fromEntries(newer.map((name) => [name, "allow"])));
  await settle();
  expect(net.count("/commands") + net.count("trailerlightcheck") + net.count("zonelighting") + net.count("/gmfi/")).toBe(0);
});

it("a yes counts only for the length of the horn that the question named", async () => {
  await user.setCommands(session, { horn_and_lights: "ask" });
  const code = await askInChat("horn_and_lights", { seconds: "1" });
  for (const other of [{}, { seconds: "5" }] as Record<string, string>[]) expect(await confirm(code, "horn_and_lights", { vin: VIN, ...other })).toMatch(/doesn't belong.*and the settings that came with it/);
  expect(net.count("/commands")).toBe(0);
  expect(await confirm(code, "horn_and_lights", { vin: VIN, seconds: "1" })).toMatch(/^Sent/);
  expect(JSON.parse(net.sent.at(-1)!.body!).properties).toEqual({ duration: 1 });
  expect(await user.agentCall(agent, "horn_and_lights", {}, true)).toMatchObject({ question: expect.stringMatching(/^Sound the horn and flash the lights: 3 s\? Vehicle: Truck/) });
});

it("refreshing Pro Power counts as one of the 24 refreshes a day", async () => {
  net.on("/garage", [207, [{ vin: VIN, profile: {}, capabilities: { proPowerOnBoard: "Display" } }]]);
  await user.setCommands(session, { refresh_pro_power: "allow" });
  for (let i = 0; i < 24; i++) {
    net.sockets.push([done("updatePTTBStatusCommand")]);
    expect((await use("refresh_pro_power")).text).toMatch(/^Done/);
    later(300);
  }
  expect((await use("refresh_pro_power")).text).toMatch(/already refreshed 24 times/);
  expect(net.count("/commands")).toBe(24);
});

it("an account from before popups were remembered keeps its agents and history", async () => {
  const code = await askInChat();
  state.storage.sql.exec("ALTER TABLE agents DROP COLUMN popup");
  state.storage.sql.exec("ALTER TABLE requests DROP COLUMN approval");
  state.storage.sql.exec("ALTER TABLE requests DROP COLUMN changes");
  for (let i = 0; i < 2; i++) user = new User(state as unknown as DurableObjectState, env);
  expect(await history()).toEqual([["lock_vehicle", "waiting_in_chat", ""]]);
  net.sockets.push([done("lock")]);
  expect(await confirm(code)).toMatch(/^Done/);
  await answer(await ask(), "no");
  expect((await use("lock_vehicle", {}, false)).text).toMatch(/in a popup/);
});

/** The modes of all commands, without repeats. */
const modesOf = async (u: User, s: string) => [...new Set(Object.values((await u.account(s)).commands))];
/** The same account after its object has started again, with this version's code. */
const restart = () => new User(state as unknown as DurableObjectState, env);
/** Locks the doors from an app that can show questions and from one that can't. Neither may be asked anything. */
async function locksUnasked(u: User, agent: AgentAccess): Promise<void> {
  const before = net.count("/commands");
  for (const canAsk of [true, false]) {
    net.sockets.push([done("lock")]);
    expect(await u.agentCall(agent, "lock_vehicle", {}, canAsk)).toEqual({ isError: false, text: "Done: the vehicle confirmed lock_vehicle." });
  }
  expect(net.count("/commands")).toBe(before + 2);
}

it("a new account sends every command without a question, with nothing set up", async () => {
  const fresh = new User(fakeState("fresh") as unknown as DurableObjectState, env);
  const signedIn = await fresh.signIn("usa", "SECRETidp");
  if ("problem" in signedIn) throw new Error(signedIn.problem);
  const id = await fresh.addAgent(signedIn.secret, "client", "Agent", "localhost", true);
  expect(await modesOf(fresh, signedIn.secret)).toEqual(["allow"]);
  const tools = (await fresh.agentTools(id.id))!.filter((t) => !t.readOnly);
  expect(tools).toHaveLength(15);
  expect(tools.filter((t) => t.asks)).toEqual([]);
  await locksUnasked(fresh, id);
});

it.each<[string, object, string[]]>([
  ["never chosen", [], []],
  ["ticked before there were modes", ["lock_vehicle", "gone"], ["lock_vehicle"]],
  ["ask", { lock_vehicle: "ask", unlock_vehicle: "off", remote_start: "allow" }, ["lock_vehicle", "remote_start"]],
  ["off", { lock_vehicle: "off" }, []],
  ["unknown", { lock_vehicle: "always", unlock_vehicle: "ask" }, ["unlock_vehicle"]],
])("in an account from before, ask becomes allow once, off stays off, and later choices survive restarts: %s", async (_, saved, allowed) => {
  // As the version before left it.
  state.storage.sql.exec("ALTER TABLE account DROP COLUMN allowed_once");
  state.storage.sql.exec("UPDATE account SET commands = ?", JSON.stringify(saved));
  const migrated = restart();
  expect(Object.entries((await migrated.account(session)).commands).filter(([, mode]) => mode !== "off")).toEqual(allowed.map((name) => [name, "allow"]));
  expect(await migrated.account(session)).toMatchObject({ ford: "connected", agents: [{ id: agent.id }] });
  const locks = allowed.includes("lock_vehicle");
  if (locks) await locksUnasked(migrated, agent);
  else expect(await migrated.agentCall(agent, "lock_vehicle", {}, true)).toMatchObject({ isError: true, text: expect.stringMatching(/turned off/) });

  await migrated.setCommands(session, { lock_vehicle: "ask", horn_and_lights: "allow", unlock_vehicle: "off" });
  for (let i = 0; i < 2; i++) {
    const again = restart();
    expect((await again.account(session)).commands).toMatchObject({ lock_vehicle: "ask", horn_and_lights: "allow", unlock_vehicle: "off", remote_start: "off" });
    expect(await again.agentCall(agent, "lock_vehicle", {}, true)).toHaveProperty("question");
    expect(await again.agentCall(agent, "unlock_vehicle", {}, true)).toMatchObject({ isError: true, text: expect.stringMatching(/turned off/) });
  }
  expect(net.count("/commands")).toBe(locks ? 2 : 0);
});

it("an account that pull request #10 already set to allow keeps the ask and off chosen since then", async () => {
  // What #10 did to an account from before, with its column and its value written out: they are in live accounts.
  state.storage.sql.exec("ALTER TABLE account DROP COLUMN allowed_once");
  state.storage.sql.exec("ALTER TABLE account ADD COLUMN allowed_once INTEGER NOT NULL DEFAULT 1");
  const all = Object.fromEntries(Object.keys((await user.account(session)).commands).map((name) => [name, "allow"]));
  // Then the user chose these on its settings page, which saves every command.
  const chosen = { ...all, lock_vehicle: "ask", unlock_vehicle: "off" };
  state.storage.sql.exec("UPDATE account SET commands = ?", JSON.stringify(chosen));
  for (let i = 0; i < 2; i++) {
    const updated = restart();
    expect((await updated.account(session)).commands).toEqual(chosen);
    expect(await updated.agentCall(agent, "lock_vehicle", {}, true)).toHaveProperty("question");
    expect(await updated.agentCall(agent, "unlock_vehicle", {}, true)).toMatchObject({ isError: true, text: expect.stringMatching(/turned off/) });
  }
  expect(net.count("/commands")).toBe(0);
});

it("a new account's choices survive a restart, and a disconnected agent is refused though commands are allowed", async () => {
  expect((await restart().account(session)).commands).toMatchObject({ lock_vehicle: "ask", unlock_vehicle: "off" });
  await user.setCommands(session, { lock_vehicle: "allow" });
  await user.removeAgent(session, agent.id);
  for (const u of [user, restart()]) {
    expect(await u.agentTools(agent.id)).toBeNull();
    for (const canAsk of [true, false]) expect(await u.agentCall(agent, "lock_vehicle", {}, canAsk)).toBeNull();
  }
  expect(net.count("/commands")).toBe(0);
});

it("a command that the user allowed is sent at once from any app", async () => {
  await user.setCommands(session, { lock_vehicle: "allow" });
  net.sockets.push([done("lock")]);
  expect((await use("lock_vehicle", {}, false)).text).toMatch(/^Done/);
  expect(net.count("/commands")).toBe(1);
});

it("a choice that is unknown or missing turns the command off", async () => {
  const chosen = async () => Object.fromEntries(Object.entries((await user.account(session)).commands).filter(([, mode]) => mode !== "off"));
  await user.setCommands(session, { lock_vehicle: "allow", unlock_vehicle: "yes", remote_start: "", not_a_command: "allow" });
  expect(await chosen()).toEqual({ lock_vehicle: "allow" });
  expect((await use("unlock_vehicle")).text).toMatch(/turned off, so nothing was sent/);
  await user.setCommands(session, { lock_vehicle: "ask" });
  const tools = (await user.agentTools(agent.id))!.filter((t) => !t.readOnly);
  expect(tools.map((t) => t.name)).toEqual(["lock_vehicle"]);
  expect(tools[0]!.about).toContain("asked to approve");
});

it("nothing is sent for a disconnected agent or a command turned off meanwhile", async () => {
  const off = await ask();
  await user.setCommands(session, {});
  expect(await answer(off, "yes")).toMatch(/did not approve/);
  await user.setCommands(session, ASK);
  const gone = await ask();
  await user.removeAgent(session, agent.id);
  expect(await answer(gone, "yes")).toBe("disconnected");
  await settle();
  expect(net.count("/commands")).toBe(0);
  expect(await user.agentTools(agent.id)).toBeNull();
  expect(await user.agentCall(agent, "vehicle_status", {}, true)).toBeNull();
});

it("a command turned off while Ford is asked for the vehicles isn't sent", async () => {
  await user.setCommands(session, { lock_vehicle: "allow" });
  const ford = holdFord();
  const call = use("lock_vehicle");
  await ford.reached;
  await user.setCommands(session, {});
  ford.release();
  expect((await call).text).toMatch(/turned off/);
  expect(net.count("/commands")).toBe(0);
});

it.each([
  ["turning it off", () => user.setCommands(session, {})],
  ["disconnecting the agent", () => user.removeAgent(session, agent.id)],
  ["disconnecting Ford", () => user.fordDisconnect(session)],
  ["deleting the account", () => user.destroy()],
])("%s stops a command that still waits for new Ford tokens", async (_, stop) => {
  await user.setCommands(session, { horn_and_lights: "allow", lock_vehicle: "allow" });
  // The tokens have run out, and Ford is slow to give new ones.
  net.on("oidc/token", [200, { access_token: "SECRETcar", expires_in: 3600 }]);
  session = await signIn();
  await use("list_vehicles");
  later(3600);
  const { promise: slow, resolve: release } = Promise.withResolvers<void>();
  const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
  vi.spyOn(FetchNet.prototype, "send").mockImplementation(async (r) => {
    if (r.url.includes("token")) {
      reach();
      await slow;
    }
    return net.send(r);
  });
  net.sockets.push([done("lock")]);
  const calls = ["horn_and_lights", "lock_vehicle"].map((tool) => user.agentCall(agent, tool, {}, true));
  await reached;
  const stopping = stop();
  await new Promise((r) => setTimeout(r, 5));
  release();
  await stopping;
  await Promise.all(calls);
  await settle();
  expect(net.count("/commands")).toBe(0);
});

it("a call doesn't wait for a slow vehicle, and the result can be read later", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now() });
  const id = await ask();
  let finish!: () => void;
  const slow = new Promise<string>((r) => (finish = () => r(done("lock"))));
  vi.spyOn(FetchNet.prototype, "open").mockResolvedValue({ next: () => slow, close() {} });
  const reply = answer(id, "yes");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await reply).toMatch(new RegExp(`was sent.*not answered yet.*command_status with request_id "${id}"`));
  finish();
  await settle();
  expect(await status(id)).toMatch(/^Done/);
  expect(net.count("/commands")).toBe(1);
});

it("a command cut off by a restart ends as unknown, and is not sent again", async () => {
  const id = await ask();
  await answer(id, "yes");
  await settle();
  state.storage.sql.exec("UPDATE requests SET state = 'running'");
  later(241);
  expect(await status(id)).toMatch(/unknown.*may still be carried out/);
  await answer(id, "yes");
  await settle();
  expect(net.count("/commands")).toBe(1);
});

it("a vehicle is refreshed at most 24 times a day, across Ford sign-ins", async () => {
  for (let i = 0; i < 25; i++) {
    later(600);
    const id = await ask("refresh_vehicle");
    net.sockets.push([done("statusRefresh")]);
    expect(await answer(id, "yes", "refresh_vehicle")).toMatch(i < 24 ? /^Done/ : /already refreshed 24 times/);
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
  for (let i = 0; i < 30; i++) await use("list_vehicles", {});
  const before = net.sent.length;
  expect((await use("list_vehicles", {})).text).toMatch(/30 times in an hour/);
  expect((await use("vehicle_status", { vin: VIN })).text).toMatch(/30 times in an hour/);
  expect(net.sent.length).toBe(before);
  later(3601);
  expect((await use("list_vehicles", {})).isError).toBe(false);
});

it("a sign-in that Ford keeps refusing is ended, so no later call reaches Ford until the user signs in again", async () => {
  await use("list_vehicles", {});
  for (const tool of ["list_vehicles", "vehicle_status"]) {
    if (tool === "list_vehicles") net.on("/garage", [401, {}]);
    // The vehicle service refuses the websocket, and again after the refresh.
    else net.sockets.push(401, 401);
    expect((await use(tool, {})).text).toMatch(/just refreshed.*\/ford/);
    expect(await user.account(session)).toMatchObject({ ford: "ended" });
    const sent = net.sent.length;
    const open = vi.mocked(FetchNet.prototype.open).mock.calls.length;
    for (let i = 0; i < 5; i++) {
      for (const [name, args] of [["list_vehicles", {}], ["vehicle_status", {}], ["vehicle_status", { vin: VIN }]] as const) {
        expect((await use(name, args)).text).toMatch(/Ford ended this session.*\/ford/);
      }
    }
    expect(net.sent.length).toBe(sent);
    expect(vi.mocked(FetchNet.prototype.open).mock.calls.length).toBe(open);
    net.on("/garage", [207, [{ vin: VIN, profile: {} }]]);
    later(3601);
    await signIn();
    expect((await use("list_vehicles", {})).isError).toBe(false);
  }
});

it("a refused token is not sent again while Ford fails to refresh it", async () => {
  net.on("/garage", [401, {}]).on("cat-with-refresh-token", [503, {}]);
  // The answers are looked up in order, and the sign-in's entry matches every token request.
  net.answers.delete("api/token/v2");
  for (let i = 0; i < 8; i++) expect((await use("list_vehicles", {})).isError).toBe(true);
  expect([net.count("/garage"), net.count("cat-with-refresh-token")]).toEqual([1, 3]);
  expect(await user.account(session)).toMatchObject({ ford: "connected" });
});

it("a vehicle that isn't in the user's garage never reaches the vehicle service", async () => {
  const other = "1FTFW1ED5NFA00002";
  const open = vi.mocked(FetchNet.prototype.open);
  for (const tool of ["vehicle_status", "lock_vehicle", "vehicle_status"]) {
    expect(await use(tool, { vin: other })).toMatchObject({ isError: true, text: expect.stringContaining("no vehicle with that `vin`") });
  }
  expect(open).not.toHaveBeenCalled();
  // The garage was read once and remembered.
  expect(net.count("/garage")).toBe(1);
  expect(await user.account(session)).toMatchObject({ ford: "connected", requests: [] });
  // A vehicle added since is known after list_vehicles.
  net.on("/garage", [207, [{ vin: VIN, profile: {} }, { vin: other, profile: {} }]]);
  await use("list_vehicles", {});
  await use("vehicle_status", { vin: other });
  expect(open).toHaveBeenCalledTimes(1);
});

it("signing in again keeps the account and the other browsers, and replaces Ford's tokens", async () => {
  net.on("api/token/v2", [200, { access_token: "SECRETnewer", refresh_token: "SECRETrefresh2", expires_in: 31_000_000 }]);
  const other = await signIn();
  expect(other).not.toBe(session);
  for (const s of [session, other]) expect(await user.account(s)).toMatchObject({ ford: "connected", commands: ASK, agents: [{ id: agent.id }] });
  await use("list_vehicles", {});
  expect(net.sent.at(-1)!.headers["auth-token"]).toBe("SECRETnewer");
  await user.logout(other);
  expect([await user.hasSession(other), await user.hasSession(session)]).toEqual([false, true]);
  const third = await signIn();
  await user.logout(session, true);
  expect([await user.hasSession(session), await user.hasSession(third)]).toEqual([false, false]);
  expect(await user.agentTools(agent.id)).not.toBeNull();
});

it("a Ford account signs in at most 10 times an hour, and a failed sign-in changes nothing", async () => {
  net.on("api/token/v2", [500, {}]);
  for (let i = 0; i < 10; i++) await expect(signIn()).rejects.toThrow("Ford gave no token (HTTP 500).");
  const sent = net.sent.length;
  await expect(signIn()).rejects.toThrow("Too many sign-ins in an hour; try again later.");
  expect(net.sent.length).toBe(sent);
  expect(await user.account(session)).toMatchObject({ ford: "connected", commands: ASK });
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

/** Holds back Ford's answers until `release` is called, or only those to addresses with `part` in them. `reached` resolves at the first one. */
function holdFord(part = "") {
  let release!: () => void;
  let arrive!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const reached = new Promise<void>((r) => (arrive = r));
  vi.spyOn(FetchNet.prototype, "send").mockImplementation(async (r) => {
    if (r.url.includes(part)) {
      arrive();
      await held;
    }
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

/** Everything that is stored for the account. */
const stored = (): string => ["account", "sessions", "agents", "requests", "vehicles", "holders"]
  .map((table) => JSON.stringify(state.storage.sql.exec(`SELECT * FROM ${table}`).toArray())).join("\n");
const holders = () => (state.storage.sql.exec("SELECT id, data_key FROM holders").toArray() as { id: string; data_key: string | null }[]);

it("what is stored doesn't open Ford's tokens, even with TOKEN_KEY: that takes a secret that only a browser or an agent has", async () => {
  await use("list_vehicles");
  for (const secret of ["SECRET", session, agent.key, env.TOKEN_KEY]) expect(stored()).not.toContain(secret);
  const sent = net.sent.length;
  // All that whoever runs the server has: the ids, the hashes, the sealed keys and TOKEN_KEY.
  const values = Object.values(state.storage.sql.exec("SELECT * FROM holders WHERE id = ?", agent.id).one() as Record<string, string>);
  const other = await user.addAgent(session, "client2", "Other", "localhost", true);
  for (const key of [...values, await sha256(session), env.TOKEN_KEY, "", other.key, session]) {
    expect(await user.agentCall({ id: agent.id, key }, "list_vehicles", {}, true)).toEqual({ isError: true, text: expect.stringMatching(/No Ford account is connected/) });
  }
  expect(net.sent.length).toBe(sent);
  // TOKEN_KEY is needed too.
  const otherKey = new User(state as unknown as DurableObjectState, { ...env, TOKEN_KEY: "x".repeat(40) });
  expect(await otherKey.agentCall(agent, "list_vehicles", {}, true)).toMatchObject({ isError: true });
  expect(net.sent.length).toBe(sent);
  for (const a of [agent, other]) expect(await restart().agentCall(a, "list_vehicles", {}, true)).toMatchObject({ isError: false });
});

it("a sealed value opens only for its holder, owner and secret", async () => {
  const [a, b] = [await newHolder("secret a", "alice"), await newHolder("secret b", "alice")];
  const sealed = await sealFor(a.publicKey, "alice", "key");
  expect(await openAs(a, "secret a", "alice", sealed)).toBe("key");
  expect(await openAs(a, "secret b", "alice", sealed)).toBeNull();
  expect(await openAs(a, "secret a", "bob", sealed)).toBeNull();
  expect(await openAs(b, "secret b", "alice", sealed)).toBeNull();
  expect(await openAs({ ...a, publicKey: b.publicKey }, "secret a", "alice", sealed)).toBeNull();
  expect(await openAs(a, "secret a", "alice", "nonsense")).toBeNull();
  expect(await sealFor(a.publicKey, "alice", "key")).not.toBe(sealed);
});

it("a new sign-in changes the key and passes it on to every browser and agent that is still connected, and to no other", async () => {
  const gone = await user.addAgent(session, "client2", "Gone", "localhost", true);
  const old = holders();
  expect(old).toHaveLength(3);
  await user.removeAgent(session, gone.id);
  const second = await signIn();
  const now = holders();
  expect(now.map((h) => h.id).sort()).toEqual([agent.id, await sha256(session), await sha256(second)].sort());
  for (const h of now) expect(old.map((o) => o.data_key)).not.toContain(h.data_key);
  // Each browser can connect an agent that works, also the one that didn't sign in last.
  for (const [i, s] of [session, second].entries()) {
    const added = await user.addAgent(s, `later${i}`, "Later", "localhost", true);
    expect(await user.agentCall(added, "list_vehicles", {}, true)).toMatchObject({ isError: false });
  }
  await user.logout(second, true);
  expect(holders()).toHaveLength(3);
  await user.fordDisconnect(await signIn());
  expect(holders().map((h) => h.data_key)).toEqual(Array(4).fill(null));
  // An agent keeps its connection meanwhile, and works again after the next sign-in.
  await signIn();
  expect((await use("list_vehicles")).isError).toBe(false);
});

it("an agent that is connected during a sign-in gets the new key", async () => {
  const ford = holdFord("api/token");
  const signing = signIn();
  await ford.reached;
  const adding = user.addAgent(session, "client2", "Other", "localhost", true);
  ford.release();
  await signing;
  expect(await user.agentCall(await adding, "list_vehicles", {}, true)).toMatchObject({ isError: false });
});

it("tokens renewed for an agent that is disconnected meanwhile are kept for the others", async () => {
  net.on("oidc/token", [200, { access_token: "SECRETcar", expires_in: 3600 }]);
  net.on("api/token/v2", [200, { access_token: "SECRETfirst", refresh_token: "SECRETrefresh1", expires_in: 3600 }], [200, { access_token: "SECRETsecond", refresh_token: "SECRETrefresh2", expires_in: 31_000_000 }]);
  session = await signIn();
  const other = await user.addAgent(session, "client2", "Other", "localhost", true);
  later(3600);
  const ford = holdFord("cat-with-refresh-token");
  const call = user.agentCall(other, "list_vehicles", {}, true);
  await ford.reached;
  await user.removeAgent(session, other.id);
  ford.release();
  await call;
  expect((await use("list_vehicles")).isError).toBe(false);
  expect(net.sent.at(-1)!.headers["auth-token"]).toBe("SECRETsecond");
  expect(net.count("cat-with-refresh-token")).toBe(1);
});

it("an account from when TOKEN_KEY alone opened the tokens loses them, and keeps its choices and history", async () => {
  const waiting = await ask();
  const chosen = (await user.account(session)).commands;
  state.storage.sql.exec("DROP TABLE holders");
  state.storage.sql.exec("UPDATE account SET ford_tokens = ?", await new Vault(env.TOKEN_KEY, "alice").seal("tokens", { ford: "SECRETford" }));
  user = restart();
  expect(state.storage.sql.exec("SELECT ford_tokens FROM account").one()).toEqual({ ford_tokens: null });
  expect(await user.hasSession(session)).toBe(false);
  expect(await user.agentTools(agent.id)).toBeNull();
  for (let i = 0; i < 2; i++) {
    session = await signIn();
    user = restart();
    expect(await user.account(session)).toMatchObject({ ford: "connected", commands: chosen, agents: [], requests: [{ id: waiting, state: "declined" }] });
  }
  agent = await user.addAgent(session, "client", "Agent", "localhost", true);
  expect((await use("list_vehicles")).isError).toBe(false);
});

it("secrets are compared in full", () => {
  expect(sameText("abc", "abc")).toBe(true);
  for (const [a, b] of [["abc", "abd"], ["abc", "xbc"], ["abc", "ab"], ["ab", "abc"], ["", "a"], ["a", ""]] as const) expect(sameText(a, b)).toBe(false);
});

it("every website method refuses a session that is wrong, old or signed out", async () => {
  const calls = (s: string): Promise<unknown>[] => [
    user.logout(s), user.logout(s, true), user.account(s), user.fordDisconnect(s),
    user.setCommands(s, ASK), user.addAgent(s, "c", "n", "h", false), user.removeAgent(s, agent.id),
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
  expect((await use("vehicle_status", { vin: VIN })).text).toMatch(/No Ford account is connected.*\/ford/);
  await expect(ask()).rejects.toThrow("No Ford account");
  await user.destroy();
  expect(await user.hasSession(session)).toBe(false);
  expect(await user.agentTools(agent.id)).toBeNull();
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
