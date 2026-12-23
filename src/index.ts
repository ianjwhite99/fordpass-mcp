import { OAuthProvider, type OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { readBody } from "./body";
import { type AgentProps, configProblem, type Env, limiter, takeLimits, userStub } from "./env";
import { redirect } from "./html";
import { LIMITS, networkOf } from "./limits";
import { handleMcp } from "./mcp";
import { handleWeb, revokeGrants, SCOPE } from "./web";

export { Limiter } from "./limits";
export { User } from "./user";

/** An agent's requests. Its token leads to the `agent...` methods of one user's object and nothing else. */
const agentHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { userId, agentId, agentKey = "" } = (ctx as OAuthResourceContext<AgentProps>).props;
    const agent = { id: agentId, key: agentKey };
    const user = userStub(env, userId);
    const response = user && (await handleMcp(request, {
      tools: () => user.agentTools(agentId),
      canAsk: () => user.agentCanAsk(agentId),
      call: (name, args, canAsk) => user.agentCall(agent, name, args, canAsk),
      answer: (name, args, id, answer) => user.agentAnswer(agent, name, args, id, answer),
    }));
    if (response) return response;
    // The user disconnected this agent, or the account is gone, so its token is worth nothing even if it has not
    // expired. Without its grant it can't renew the token either, so its app starts over and asks the user.
    if ((await takeLimits(env, LIMITS.revoke(`${userId}/${agentId}`))) === 0) await revokeGrants(env, userId, agentId);
    return new Response(null, {
      status: 401,
      headers: { "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${env.PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp"` },
    });
  },
};

const createProvider = (origin: string): OAuthProvider<Env> => new OAuthProvider<Env>({
  apiRoute: "/mcp",
  apiHandler: agentHandler,
  defaultHandler: { fetch: (request, env) => handleWeb(request, env) },
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  clientIdMetadataDocumentEnabled: true,
  // Without this, anyone could fill the free plan's 1,000 KV writes a day with documents of their own.
  clientIdMetadataDocumentFallback: false,
  scopesSupported: [SCOPE],
  requiredScopes: [SCOPE],
  resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
  // Each refresh costs KV writes. Disconnecting an agent takes effect at once regardless.
  accessTokenTTL: 4 * 3600,
  refreshTokenIdleTTL: 30 * 86_400,
});

let provider: OAuthProvider<Env> | undefined;

/** Far more than any real client sends. A registration is stored, so its size matters. */
const MAX_OAUTH_BODY = 16 * 1024;

const oauthError = (status: number, error: string, description: string, headers: HeadersInit = {}): Response =>
  Response.json({ error, error_description: description }, { status, headers: { "Cache-Control": "no-store", ...headers } });

/** The existing connection that a token request is about, as `userId:grantId`, or null. */
async function grantOf(body: string, env: Env): Promise<string | null> {
  const form = new URLSearchParams(body);
  // The same field that the OAuth library reads, so filling in the other one doesn't avoid the limit.
  const secret = form.get(form.get("grant_type") === "refresh_token" ? "refresh_token" : "code") ?? "";
  const [, userId = "", grantId = ""] = /^([0-9a-f]{64}):([\w-]{1,64}):/.exec(secret) ?? [];
  if (!grantId || !userStub(env, userId)) return null;
  // Where the OAuth library keeps it. Its own lookup lists keys, and the free plan allows few of those.
  return (await env.OAUTH_KV.get(`grant:${userId}:${grantId}`)) === null ? null : `${userId}:${grantId}`;
}

/** Refuses what would let a stranger use up the free plan's quotas, or returns the request to go on with. */
async function refuseFlood(request: Request, path: string, env: Env): Promise<Response | Request> {
  if (request.method !== "POST" || (path !== "/oauth/register" && path !== "/oauth/token")) return request;
  const body = await readBody(request, MAX_OAUTH_BODY);
  if (body === null) return oauthError(413, "invalid_request", "The request is too large.");
  const from = networkOf(request);
  let wait: number;
  if (path === "/oauth/register") wait = await takeLimits(env, LIMITS.register(from));
  else {
    // A network that has used up its share doesn't get to use up the free plan's KV reads as well.
    wait = await limiter(env).waitFor(LIMITS.tokenNetwork(from));
    if (wait === 0) wait = await takeLimits(env, LIMITS.token(from, await grantOf(body, env)));
  }
  if (wait > 0) return oauthError(429, "temporarily_unavailable", "Too many requests. Try again later.", { "Retry-After": String(wait) });
  const headers = new Headers(request.headers);
  headers.delete("Content-Length");
  return new Request(request.url, { method: "POST", headers, body });
}

/** Whether a person opened the agents' address in a browser. Agents never ask for a web page. */
const isBrowserVisit = (request: Request, path: string): boolean =>
  request.method === "GET" && /^\/mcp\/?$/.test(path) && !request.headers.has("Authorization") && /\btext\/html\b/i.test(request.headers.get("Accept") ?? "");

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const problem = configProblem(env);
    if (problem) {
      console.error(`bad settings: ${problem}`);
      return new Response("This server is not set up yet.\n", { status: 503 });
    }
    const url = new URL(request.url);
    if (url.origin !== env.PUBLIC_ORIGIN) return new Response("Wrong address.\n", { status: 421 });
    if (isBrowserVisit(request, url.pathname)) return redirect("/");
    try {
      const checked = await refuseFlood(request, url.pathname, env);
      if (checked instanceof Response) return checked;
      provider ??= createProvider(env.PUBLIC_ORIGIN);
      return await provider.fetch(checked, env, ctx);
    } catch (e) {
      // Only the kind of error: a message could hold something private.
      console.error("request failed", url.pathname.split("/")[1], e instanceof Error ? e.name : "unknown");
      return new Response("Something went wrong. Try again.\n", { status: 500 });
    }
  },
};
