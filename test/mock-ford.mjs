/** A stand-in for Ford's servers on this computer. Paths are /{real host}/{real path}. */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

export const VIN = "1FTFW1E50NFA00001";
/** People with a Ford account: their id in Ford's directory, and their only vehicle. */
export const PEOPLE = {
  alice: { id: "11111111-aaaa-4aaa-8aaa-111111111111", vin: VIN, nickname: "Work truck" },
  bob: { id: "22222222-bbbb-4bbb-8bbb-222222222222", vin: "1FTFW1E50NFA00002", nickname: "Bob's truck" },
};
const DIRECTORY = "4566605f-43a7-400a-946e-89cc9fdb0bd7";

export class MockFord {
  requests = []; // "METHOD path"
  commands = []; // bodies Ford accepted
  problems = []; // protocol mistakes the client made
  secrets = new Set(); // every token handed out
  commandResult = "SUCCESS";
  commandDelayMs = 300;
  injected = null; // text that takes the place of every name and status Ford sends
  dropCommands = false; // accept the command, then hang up without an answer
  codes = new Map(); // code -> PKCE challenge
  owners = new Map(); // code or token -> person
  live = { idp: new Set(), ford: new Set(), refresh: new Set(), auto: new Set() };
  sockets = new Set();
  climateWrites = []; // the profiles Ford accepted
  climateStuck = false; // accept a change of the climate settings without saving it
  climate = new Map(Object.values(PEOPLE).map(({ vin }) => [vin, [
    ["RccHeatedWindshield_Rq", "Off"], ["RccRearDefrost_Rq", "On"], ["RccHeatedSteeringWheel_Rq", "On"], ["RccLeftFrontClimateSeat_Rq", "Heated2"],
    ["RccLeftRearClimateSeat_Rq", "Off"], ["RccRightFrontClimateSeat_Rq", "Cooled1"], ["RccRightRearClimateSeat_Rq", "Off"], ["SetPointTemp_Rq", "22_0"],
    ["SomethingNew_Rq", "Keep"],
  ].map(([preferenceType, preferenceValue]) => ({ preferenceType, preferenceValue }))])); // VIN -> settings

  token(kind, person) {
    const t = `SECRET-${kind}-${this.secrets.size + 1}`;
    this.secrets.add(t);
    this.live[kind]?.add(t);
    this.owners.set(t, person);
    return t;
  }

  expect(ok, what) {
    if (!ok) this.problems.push(what);
    return ok;
  }

  /** Ford would refuse a vehicle of someone else. Asking for one at all is a mistake here. */
  checkOwner(token, path) {
    this.expect(path.includes(PEOPLE[this.owners.get(token)].vin), "a request about someone else's vehicle");
  }

  count(part) {
    return this.requests.filter((r) => r.includes(part)).length;
  }

  /** What Azure AD B2C, which runs Ford's login service, says about who signed in. */
  idToken(person) {
    const part = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const claims = { iss: `https://login.ford.com/${DIRECTORY}/v2.0/`, aud: "09852200-05fd-41f6-8c21-d36d3497dc64", exp: Math.floor(Date.now() / 1000) + 3600, sub: PEOPLE[person].id };
    return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.${this.token("signature")}`;
  }

  /** What the person does on Ford's page: opens the link, signs in, and copies the last request's URL. */
  signIn(loginUrl, person) {
    const q = new URL(loginUrl).searchParams;
    this.expect(q.get("code_challenge_method") === "S256", "login URL without PKCE");
    const code = this.token("code", person);
    this.codes.set(code, q.get("code_challenge"));
    return `${q.get("redirect_uri")}/?state=${encodeURIComponent(q.get("state"))}&code=${code}`;
  }

  async listen() {
    this.server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      this.requests.push(`${req.method} ${req.url}`);
      const url = new URL(req.url, "http://mock");
      const [, host, ...rest] = url.pathname.split("/");
      const answer = this.answer(req, host, rest.join("/"), body);
      if (!answer) return req.socket.destroy();
      res.writeHead(answer[0], { "Content-Type": "application/json" }).end(JSON.stringify(answer[1]));
    });
    const wss = new WebSocketServer({ noServer: true });
    this.server.on("upgrade", (req, socket, head) => {
      this.requests.push(`WS ${req.url}`);
      if (!this.live.auto.has((req.headers.authorization ?? "").replace("Bearer ", ""))) {
        return socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      }
      this.checkOwner(req.headers.authorization.replace("Bearer ", ""), req.url);
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.add(ws);
        ws.on("close", () => this.sockets.delete(ws));
        this.sendStatus(ws);
      });
    });
    await new Promise((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${this.server.address().port}`;
  }

  close() {
    this.server.closeAllConnections();
    this.server.close();
  }

  fordTokens(person) {
    return { access_token: this.token("ford", person), refresh_token: this.token("refresh", person), expires_in: 1800 };
  }

  answer(req, host, path, body) {
    const bearer = (req.headers.authorization ?? "").replace("Bearer ", "");
    if (host === "login.ford.com" && path.endsWith("/oauth2/v2.0/authorize")) return [200, { page: "Ford's sign-in page" }];
    if (host === "login.ford.com" && path.endsWith("/oauth2/v2.0/token")) {
      const form = new URLSearchParams(body);
      const challenge = this.codes.get(form.get("code"));
      this.codes.delete(form.get("code"));
      if (!challenge) return [400, { error: "invalid_grant", error_description: `SECRET-echo ${form.get("code")}` }];
      this.expect(createHash("sha256").update(form.get("code_verifier")).digest("base64url") === challenge, "PKCE verifier does not match the challenge");
      this.expect(form.get("redirect_uri") === "fordapp://userauthorized", "wrong redirect_uri");
      const person = this.owners.get(form.get("code"));
      return [200, { access_token: this.token("idp", person), id_token: this.idToken(person) }];
    }
    if (host === "api.foundational.ford.com" && path === "api/token/v2/cat-with-b2c-access-token") {
      this.expect(this.live.idp.delete(JSON.parse(body).idpToken), "wrong idpToken");
      this.expect(req.headers["application-id"], "no Application-Id");
      return [200, this.fordTokens(this.owners.get(JSON.parse(body).idpToken))];
    }
    if (host === "api.foundational.ford.com" && path === "api/token/v2/cat-with-refresh-token") {
      if (!this.live.refresh.delete(JSON.parse(body).refresh_token)) return [400, { message: "Invalid or Expired Token", errorCode: "460" }];
      return [200, this.fordTokens(this.owners.get(JSON.parse(body).refresh_token))];
    }
    if (host === "accounts.autonomic.ai" && path === "v1/auth/oidc/token") {
      const refresh = new URLSearchParams(body).get("subject_token");
      this.expect(this.live.refresh.has(refresh), "Autonomic exchange used a stale token");
      return [200, { access_token: this.token("auto", this.owners.get(refresh)), expires_in: 1800 }];
    }
    if (host === "api.vehicle.ford.com" && path === "api/fpcpl-user-garage-service/v1/user/garage") {
      if (!this.live.ford.has(req.headers["auth-token"])) return [401, {}];
      const { vin, nickname } = PEOPLE[this.owners.get(req.headers["auth-token"])];
      return [207, [{ vin, nickname: this.injected ?? nickname, profile: { model: this.injected ?? "F-150 Lightning", year: "2022" } }]];
    }
    // As in ha-fordpass `fordpass_bridge.py`: a POST reads, and a PUT replaces the whole list.
    if (host === "api.vehicle.ford.com" && path.startsWith("api/rcc/profile/")) {
      if (!this.live.ford.has(req.headers["auth-token"])) return [401, {}];
      this.expect(req.headers["application-id"], "no Application-Id");
      const { vin, ...change } = JSON.parse(body);
      this.checkOwner(req.headers["auth-token"], vin);
      if (req.method === "POST" && path.endsWith("/status")) {
        return [200, { rccUserProfiles: this.climate.get(vin).map((p) => ({ ...p, preferenceValue: this.injected ?? p.preferenceValue })) }];
      }
      if (req.method === "PUT" && path.endsWith("/update")) {
        this.expect(Object.keys(change).sort().join() === "crccStateFlag,userPreferences" && change.crccStateFlag === "On", "a climate change of the wrong form");
        this.climateWrites.push(change.userPreferences);
        if (!this.climateStuck) this.climate.set(vin, change.userPreferences);
        return [200, { status: 200 }];
      }
    }
    if (host === "api.autonomic.ai" && path.endsWith("/commands")) {
      if (!this.live.auto.has(bearer)) return [401, {}];
      this.checkOwner(bearer, path);
      const command = JSON.parse(body);
      this.commands.push(command);
      if (this.dropCommands) return null;
      const id = `cmd-${this.commands.length}`;
      const state = (commandId, toState) => ({ _data: { states: { commands: { [`${command.type}Command`]: { commandId, value: { toState } } } } } });
      this.push(state("someone-else", "SUCCESS"));
      this.push(state(id, "REQUEST_QUEUED"));
      setTimeout(() => this.push(state(id, this.commandResult)), this.commandDelayMs);
      return [200, { id }];
    }
    this.problems.push(`unexpected request ${req.method} ${host}/${path}`);
    return [404, {}];
  }

  push(message) {
    for (const ws of this.sockets) ws.send(JSON.stringify(message));
  }

  sendStatus(ws) {
    const updateTime = "2026-12-23T09:00:00Z";
    const word = (w) => this.injected ?? w;
    ws.send(JSON.stringify({ _data: { updateTime, metrics: {
      doorLockStatus: [{ updateTime, vehicleDoor: "ALL_DOORS", value: word("LOCKED") }],
      ignitionStatus: { updateTime, value: word("OFF") },
      odometer: { updateTime, value: 12345.6 },
      xevBatteryStateOfCharge: { updateTime, value: 81.5 },
      position: { updateTime, value: { location: { lat: 42.3, lon: -83.2 } } },
    } } }));
    ws.send(JSON.stringify({ _data: { metrics: { xevBatteryStateOfCharge: { updateTime, value: 82 } } } }));
  }
}
