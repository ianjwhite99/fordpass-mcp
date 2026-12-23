/** A stand-in for Ford's servers on this computer. Paths are /{real host}/{real path}, as in ../../tests/mock_ford.py. */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

export const VIN = "1FTFW1E50NFA00001";

export class MockFord {
  requests = []; // "METHOD path"
  commands = []; // bodies Ford accepted
  problems = []; // protocol mistakes the client made
  secrets = new Set(); // every token handed out
  commandResult = "SUCCESS";
  commandDelayMs = 300;
  injected = null; // text that takes the place of every name and status Ford sends
  dropCommands = false; // accept the command, then hang up without an answer
  accounts = 0;
  challenges = new Map(); // state -> PKCE challenge
  codes = new Map(); // code -> state
  live = { idp: new Set(), ford: new Set(), refresh: new Set(), auto: new Set() };
  sockets = new Set();

  token(kind) {
    const t = `SECRET-${kind}-${this.secrets.size + 1}`;
    this.secrets.add(t);
    this.live[kind]?.add(t);
    return t;
  }

  expect(ok, what) {
    if (!ok) this.problems.push(what);
    return ok;
  }

  count(part) {
    return this.requests.filter((r) => r.includes(part)).length;
  }

  /** What the person does on Ford's page: opens the link, signs in, and copies the last request's URL. */
  signIn(loginUrl) {
    const q = new URL(loginUrl).searchParams;
    this.expect(q.get("code_challenge_method") === "S256", "login URL without PKCE");
    const code = this.token("code");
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

  fordTokens() {
    return { access_token: this.token("ford"), refresh_token: this.token("refresh"), expires_in: 1800 };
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
      return [200, { access_token: this.token("idp") }];
    }
    if (host === "api.foundational.ford.com" && path === "api/token/v2/cat-with-b2c-access-token") {
      this.expect(this.live.idp.delete(JSON.parse(body).idpToken), "wrong idpToken");
      this.expect(req.headers["application-id"], "no Application-Id");
      return [200, this.fordTokens()];
    }
    if (host === "api.foundational.ford.com" && path === "api/token/v2/cat-with-refresh-token") {
      if (!this.live.refresh.delete(JSON.parse(body).refresh_token)) return [400, { message: "Invalid or Expired Token", errorCode: "460" }];
      return [200, this.fordTokens()];
    }
    if (host === "accounts.autonomic.ai" && path === "v1/auth/oidc/token") {
      this.expect(this.live.refresh.has(new URLSearchParams(body).get("subject_token")), "Autonomic exchange used a stale token");
      return [200, { access_token: this.token("auto"), expires_in: 1800 }];
    }
    if (host === "api.vehicle.ford.com" && path === "api/fpcpl-user-garage-service/v1/user/garage") {
      if (!this.live.ford.has(req.headers["auth-token"])) return [401, {}];
      return [207, [{ vin: VIN, nickname: this.injected ?? "Work truck", profile: { model: this.injected ?? "F-150 Lightning", year: "2022" } }]];
    }
    if (host === "api.autonomic.ai" && path.endsWith("/commands")) {
      if (!this.live.auto.has(bearer)) return [401, {}];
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
