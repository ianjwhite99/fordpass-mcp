/** The network boundary. Everything that talks to Ford goes through `Net`, so tests can swap in a fake. */

/** `why` is safe to show: it never holds a URL, a header or a body. */
export class NetError extends Error {
  /** `status` is the HTTP status when a server refused to open a websocket, else 0. */
  constructor(readonly why: string, readonly status = 0) {
    super(why);
  }
}

export interface NetRequest {
  method: "GET" | "POST" | "PUT" | "DELETE";
  url: string;
  headers: Record<string, string>;
  body?: string;
}

/** Any HTTP status is a response; only a transport problem is a `NetError`. */
export interface NetResponse {
  status: number;
  body: string;
}

export interface Socket {
  /** The next text message, or null if none arrives within `waitMs`. */
  next(waitMs: number): Promise<string | null>;
  close(): void;
}

export interface Net {
  /** One request, sent once. Redirects are not followed. */
  send(request: NetRequest): Promise<NetResponse>;
  open(url: string, headers: Record<string, string>): Promise<Socket>;
}

const MAX_BODY = 4 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const OPEN_TIMEOUT_MS = 15_000;

export const form = (fields: Record<string, string>): string =>
  Object.entries(fields).map(([k, v]) => `${encode(k)}=${encode(v)}`).join("&");

/** Percent-encodes everything except RFC 3986 unreserved characters. */
const encode = (s: string): string =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export class FetchNet implements Net {
  /** `testServer` moves every call onto a mock, as `{testServer}/{host}/{path}`. */
  constructor(private readonly testServer = "") {}

  async send(request: NetRequest): Promise<NetResponse> {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    try {
      const response = await fetch(testUrl(this.testServer, request.url), {
        method: request.method, headers: request.headers, body: request.body, redirect: "manual", signal,
      });
      return { status: response.status, body: await readText(response) };
    } catch (e) {
      throw e instanceof NetError ? e : new NetError(signal.aborted ? "timed out" : "the connection failed");
    }
  }

  async open(url: string, headers: Record<string, string>): Promise<Socket> {
    // The limit covers only the handshake: aborting a fetch also ends the websocket it opened.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), OPEN_TIMEOUT_MS);
    try {
      const response = await fetch(testUrl(this.testServer, url).replace(/^ws/, "http"), {
        headers: { ...headers, Upgrade: "websocket" }, redirect: "manual", signal: abort.signal,
      });
      if (!response.webSocket) {
        await response.body?.cancel();
        throw new NetError(`the server answered HTTP ${response.status}`, response.status);
      }
      return new FetchSocket(response.webSocket);
    } catch (e) {
      throw e instanceof NetError ? e : new NetError(abort.signal.aborted ? "timed out" : "the connection failed");
    } finally {
      clearTimeout(timer);
    }
  }
}

export function testUrl(testServer: string, url: string): string {
  if (!testServer) return url;
  const at = url.indexOf("://");
  const base = url.startsWith("wss") ? testServer.replace(/^http/, "ws") : testServer;
  return `${base}/${url.slice(at + 3)}`;
}

async function readText(response: Response): Promise<string> {
  if (!response.body) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of response.body as ReadableStream<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BODY) throw new NetError("the answer is too large");
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

class FetchSocket implements Socket {
  private readonly queue: string[] = [];
  private queued = 0;
  private problem: NetError | undefined;
  private wake: (() => void) | undefined;

  constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string") return;
      this.queued += e.data.length;
      if (this.queued > MAX_BODY) return this.fail("a websocket message is too large");
      this.queue.push(e.data);
      this.wake?.();
    });
    ws.addEventListener("close", () => this.fail("the server closed the connection"));
    ws.addEventListener("error", () => this.fail("the connection failed"));
    ws.accept();
  }

  private fail(why: string): void {
    this.problem ??= new NetError(why);
    this.wake?.();
  }

  async next(waitMs: number): Promise<string | null> {
    if (this.queue.length === 0 && !this.problem) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = undefined;
    }
    const message = this.queue.shift();
    if (message !== undefined) {
      this.queued -= message.length;
      return message;
    }
    if (this.problem) throw this.problem;
    return null;
  }

  close(): void {
    try {
      this.ws.close(1000);
    } catch {
      // Already closed.
    }
  }
}
