import { type Net, NetError, type NetRequest, type NetResponse, type Socket } from "../src/ford/net";

type Answer = NetResponse | NetError;

/** Answers requests from lists, by a part of their URL, and records what was sent. */
export class FakeNet implements Net {
  readonly sent: NetRequest[] = [];
  readonly answers = new Map<string, Answer[]>();
  /** What the next websockets deliver. A number refuses the connection with that HTTP status. */
  readonly sockets: ((string | NetError)[] | number)[] = [];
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
