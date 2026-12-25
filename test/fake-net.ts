import { createHash } from "node:crypto";
import { type Net, NetError, type NetRequest, type NetResponse, type Socket } from "../src/ford/net";

type Answer = NetResponse | NetError;

const part = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");

/** The answer of Ford's login service for this user, with the claims Azure AD B2C is documented to send. `over` changes them. */
export const fordLogin = (sub: string, over: object = {}): [number, unknown] => {
  const claims = {
    iss: "https://login.ford.com/4566605f-43a7-400a-946e-89cc9fdb0bd7/v2.0/", aud: "09852200-05fd-41f6-8c21-d36d3497dc64",
    exp: Math.floor(Date.now() / 1000) + 3600, sub, ...over,
  };
  return [200, { access_token: "SECRETidp", id_token: `${part({ alg: "RS256" })}.${part(claims)}.SECRETsignature` }];
};

/** A user id of Ford's directory for a name. */
export const fordUserId = (name: string): string => {
  const h = createHash("sha256").update(name).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** Answers requests from lists, by a part of their URL, and records what was sent. */
export class FakeNet implements Net {
  readonly sent: NetRequest[] = [];
  readonly answers = new Map<string, Answer[]>();
  /** What the next websockets deliver. Null is a silence, and a number refuses the connection with that HTTP status. */
  readonly sockets: ((string | NetError | null)[] | number)[] = [];
  open_ = 0;

  on(part: string, ...answers: (Answer | [number, unknown])[]): this {
    this.answers.set(part, answers.map((a) => (Array.isArray(a) ? { status: a[0], body: typeof a[1] === "string" ? a[1] : JSON.stringify(a[1]) } : a)));
    return this;
  }

  count(part: string): number {
    return this.sent.filter((r) => r.url.includes(part)).length;
  }

  async send(request: NetRequest): Promise<NetResponse> {
    this.sent.push(request);
    const list = [...this.answers].find(([part]) => request.url.includes(part))?.[1];
    // The last answer repeats.
    const answer = list && (list.length > 1 ? list.shift() : list[0]);
    if (!answer) throw new Error(`no answer for ${request.url}`);
    if (answer instanceof NetError) throw answer;
    return answer;
  }

  async open(): Promise<Socket> {
    const messages = this.sockets.shift() ?? [];
    if (typeof messages === "number") throw new NetError(`the server answered HTTP ${messages}`, messages);
    this.open_ += 1;
    return {
      next: async () => {
        const m = messages.shift();
        if (m instanceof NetError) throw m;
        return m ?? null;
      },
      close: () => void (this.open_ -= 1),
    };
  }
}
