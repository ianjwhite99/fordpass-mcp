/** The version of MCP without a handshake, where a tool can ask the user something, and what older versions get instead. */
import { beforeEach, expect, it } from "vitest";
import { type Agent, type Answer, handleMcp } from "../src/mcp";
import { COMMANDS, inMode, type Mode, READ_TOOLS, toolJson } from "../src/tools";

const P = "io.modelcontextprotocol/";
const VERSION = "2026-07-28";
let calls: unknown[][];
let connected: boolean;
let popupOnly: boolean;
let mode: Mode;

const agent: Agent = {
  tools: async () => (connected ? [...READ_TOOLS, { ...inMode(COMMANDS[0]!, mode), popupOnly }] : null),
  canAsk: async () => void calls.push(["canAsk"]),
  call: async (name, args, canAsk) => {
    calls.push(["call", name, args, canAsk]);
    return canAsk ? { id: "id-1", question: "Lock the doors?" } : { text: "can't ask", isError: true };
  },
  answer: async (name, args, id, answer) => {
    calls.push(["answer", name, args, id, answer]);
    return answer === null ? { id, question: "Lock the doors?" } : { text: `answered ${answer}`, isError: false };
  },
};

beforeEach(() => {
  calls = [];
  connected = true;
  popupOnly = false;
  mode = "ask";
});

interface Options {
  capabilities?: unknown;
  headers?: Record<string, string>;
  meta?: object;
}

async function send(method: string, params: Record<string, unknown> = {}, { capabilities = { elicitation: {} }, headers = {}, meta }: Options = {}) {
  const name: Record<string, string> = method === "tools/call" ? { "Mcp-Name": String(params["name"]) } : {};
  const response = await handleMcp(new Request("https://fordpass.example/mcp", {
    method: "POST",
    headers: { "MCP-Protocol-Version": VERSION, "Mcp-Method": method, ...name, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: { _meta: meta ?? { [`${P}protocolVersion`]: VERSION, [`${P}clientCapabilities`]: capabilities }, ...params } }),
  }), agent);
  return { status: response!.status, body: (await response!.json()) as any };
}
const lock = (more: object = {}, options: Options = {}) => send("tools/call", { name: "lock_vehicle", arguments: {}, ...more }, options);
const answered = (response: unknown) => lock({ requestState: "id-1", inputResponses: { approval: response } });

it("a client learns the versions, and lists the tools", async () => {
  const { body } = await send("server/discover");
  expect(body.result).toMatchObject({ resultType: "complete", capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private", instructions: expect.stringContaining("approve") });
  expect(body.result.supportedVersions).toEqual([VERSION, "2025-11-25", "2025-06-18", "2025-03-26"]);
  expect(body.result._meta[`${P}serverInfo`].name).toBe("fordpass-mcp");
  const list = (await send("tools/list")).body.result;
  expect(list).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
  expect(list.tools).toHaveLength(8);
});

it("nobody is told to ask when no command is set to ask", async () => {
  mode = "allow";
  for (const [capabilities, popup] of [[{ elicitation: {} }, true], [{}, true], [{}, false]] as const) {
    popupOnly = popup;
    const { instructions } = (await send("server/discover", {}, { capabilities })).body.result;
    expect(instructions).toContain("Use a command only when the user asked for it. If they say no");
    expect(instructions).not.toMatch(/approve|in the chat|popup/);
    const { tools } = (await send("tools/list", {}, { capabilities })).body.result;
    expect(tools.at(-1)).toMatchObject({ name: "lock_vehicle", description: expect.stringContaining("sends it at once"), annotations: { readOnlyHint: false, destructiveHint: false } });
  }
});

it("only unlocking, starting and guard mode are marked as sensitive, and nothing tells the app that it must ask", () => {
  for (const m of ["ask", "allow"] as const) {
    const tools = [...READ_TOOLS, ...COMMANDS.map((c) => inMode(c, m))].map((t) => toolJson(t) as any);
    expect(tools.filter((t) => t.annotations.destructiveHint).map((t) => t.name)).toEqual(["unlock_vehicle", "remote_start", "set_guard_mode"]);
    expect(tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name)).toEqual(READ_TOOLS.map((t) => t.name));
    for (const t of tools) expect([Object.keys(t), Object.keys(t.annotations)]).toEqual([["name", "description", "inputSchema", "annotations"], ["readOnlyHint", "destructiveHint", "openWorldHint"]]);
  }
});

it("only an app that can't show a question gets the code, and is told that the agent has to ask", async () => {
  const seen = async (capabilities: object) => {
    const { instructions } = (await send("server/discover", {}, { capabilities })).body.result;
    const tools: any[] = (await send("tools/list", {}, { capabilities })).body.result.tools;
    return { instructions, tools, lock: tools.find((t) => t.name === "lock_vehicle") };
  };
  const native = await seen({ elicitation: {} });
  // Saying so is enough to be remembered, before any command.
  expect(calls).toEqual([["canAsk"], ["canAsk"]]);
  calls = [];
  expect(JSON.stringify(native)).not.toMatch(/confirmation_code|in the chat/);
  expect((await lock({ arguments: { confirmation_code: "x" } })).body.result).toMatchObject({ isError: true, content: [{ text: "This tool does not take one of those arguments." }] });
  expect(calls).toEqual([]);

  const chat = await seen({});
  expect(chat.instructions).toMatch(/Ask the user that question in the chat.*only after a clear yes/);
  expect(chat.lock.description).toContain("the first call sends nothing");
  expect(chat.tools.filter((t) => "confirmation_code" in t.inputSchema.properties)).toEqual([chat.lock]);
  expect(chat.lock.inputSchema.required).toEqual([]);
  await lock({ arguments: { confirmation_code: "x" } }, { capabilities: {} });
  expect(calls).toEqual([["call", "lock_vehicle", { confirmation_code: "x" }, false]]);

  popupOnly = true;
  const before = await seen({});
  expect(before.instructions).toMatch(/in a popup that their app can't show here, so those are refused/);
  expect(before.lock.description).toContain("so the call is refused");
  expect(before.instructions + before.lock.description).not.toMatch(/returns a|a code|website/);
});

it("a question goes to the app, and only the app's answer comes back", async () => {
  const { status, body } = await lock();
  expect([status, body.result.resultType, body.result.requestState]).toEqual([200, "input_required", "id-1"]);
  expect(body.result.inputRequests.approval).toEqual({
    method: "elicitation/create",
    params: { mode: "form", message: "Lock the doors?", requestedSchema: { type: "object", properties: {} } },
  });
  const cases: [unknown, Answer][] = [
    [{ action: "accept", content: {} }, "yes"],
    [{ action: "accept" }, "yes"],
    [{ action: "accept", content: { answer: "No" } }, "no"],
    [{ action: "accept", content: "No" }, "no"],
    // Not a form's content, so not a yes, though it has no keys either.
    ...[null, false, true, 0, "", []].map((content): [unknown, Answer] => [{ action: "accept", content }, "no"]),
    [{ action: "decline" }, "no"],
    [{ action: "decline", content: {} }, "no"],
    [{ action: "something" }, "no"],
    [{ action: "cancel" }, "none"],
    [undefined, null],
    ["accept", null],
  ];
  for (const [response, answer] of cases) {
    await answered(response);
    expect([response, calls.at(-1)]).toEqual([response, ["answer", "lock_vehicle", {}, "id-1", answer]]);
  }
});

it("an answer without its question, or in the tool's arguments, is no answer", async () => {
  const yes = { approval: { action: "accept", content: {} } };
  expect((await lock({ inputResponses: yes })).body.result.resultType).toBe("input_required");
  expect(calls).toEqual([["call", "lock_vehicle", {}, true]]);
  for (const args of [{ inputResponses: "Yes" }, { requestState: "id-1" }, { approved: "yes" }]) {
    expect((await lock({ arguments: args })).body.result).toMatchObject({ isError: true, content: [{ text: "This tool does not take one of those arguments." }] });
  }
  expect(calls).toHaveLength(1);
});

it("only an app that can show a form is asked to", async () => {
  for (const [elicitation, canAsk] of [[{}, true], [{ form: {} }, true], [{ form: {}, url: {} }, true], [{ url: {} }, false], [undefined, false], [null, false], [true, false]] as const) {
    calls = [];
    const { body } = await lock({}, { capabilities: { elicitation } });
    expect([elicitation, calls[0]![3], body.result.resultType]).toEqual([elicitation, canAsk, canAsk ? "input_required" : "complete"]);
  }
  // Nor can it send an answer.
  calls = [];
  await lock({ requestState: "id-1", inputResponses: { approval: { action: "accept", content: {} } } }, { capabilities: {} });
  expect(calls).toEqual([["call", "lock_vehicle", {}, false]]);
});

it("an older version never asks, whatever the call says about itself", async () => {
  const response = await handleMcp(new Request("https://fordpass.example/mcp", {
    method: "POST", headers: { "MCP-Protocol-Version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "lock_vehicle", requestState: "id-1", inputResponses: { approval: { action: "accept", content: {} } }, _meta: { [`${P}clientCapabilities`]: { elicitation: {} } },
    } }),
  }), agent);
  expect(await response!.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "can't ask" }], isError: true } });
  expect(calls).toEqual([["call", "lock_vehicle", {}, false]]);
});

it("malformed and unsupported requests get the errors that clients go by", async () => {
  const code = async (r: ReturnType<typeof send>) => [(await r).status, (await r).body.error.code];
  expect(await code(send("tools/list", {}, { meta: {} }))).toEqual([400, -32602]);
  expect(await code(send("tools/list", {}, { meta: { [`${P}protocolVersion`]: VERSION } }))).toEqual([400, -32602]);
  expect(await code(send("tools/list", {}, { headers: { "Mcp-Method": "tools/call" } }))).toEqual([400, -32020]);
  expect(await code(send("tools/list", {}, { headers: { "MCP-Protocol-Version": "2025-11-25" } }))).toEqual([400, -32020]);
  expect(await code(lock({}, { headers: { "Mcp-Name": "vehicle_status" } }))).toEqual([400, -32020]);
  for (const gone of ["initialize", "ping", "nope"]) expect(await code(send(gone))).toEqual([404, -32601]);
  const newer = await send("tools/list", {}, { headers: { "MCP-Protocol-Version": "2099-01-01" }, meta: { [`${P}protocolVersion`]: "2099-01-01", [`${P}clientCapabilities`]: {} } });
  expect([newer.status, newer.body.error]).toMatchObject([400, { code: -32022, data: { supported: [VERSION, "2025-11-25", "2025-06-18", "2025-03-26"], requested: "2099-01-01" } }]);
  expect(calls.filter(([what]) => what !== "canAsk")).toEqual([]);
  connected = false;
  await expect(send("server/discover")).rejects.toThrow();
});
