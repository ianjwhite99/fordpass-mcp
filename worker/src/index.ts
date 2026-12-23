import { OAuthProvider, type OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { type AgentProps, configProblem, type Env, takeLimits, userStub } from "./env";
import { LIMITS, networkOf } from "./limits";
import { handleMcp } from "./mcp";
import { handleWeb, SCOPE } from "./web";

export { Limiter } from "./limits";
export { User } from "./user";

/** An agent's requests. Its token leads to the `agent...` methods of one user's object and nothing else. */
const agentHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { userId, agentId } = (ctx as OAuthResourceContext<AgentProps>).props;
    const user = userStub(env, userId);
    const response = user && (await handleMcp(request, {
      tools: () => user.agentTools(agentId),
      call: (name, args) => user.agentCall(agentId, name, args),
    }));
    // The user disconnected this agent, so its token is worth nothing even if it has not expired.
    return response ?? new Response(null, {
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

/** The connection that a token request is about, such as `userId:grantId`, or null. */
async function grantOf(request: Request): Promise<string | null> {
  const form = new URLSearchParams(await request.clone().text());
  return /^([0-9a-f]{64}:[\w-]{1,64}):/.exec(form.get("refresh_token") ?? form.get("code") ?? "")?.[1] ?? null;
}

/** Refuses what would let a stranger use up the free plan's quotas. Null lets the request through. */
async function refuseFlood(request: Request, path: string, env: Env): Promise<Response | null> {
  if (request.method !== "POST" || (path !== "/oauth/register" && path !== "/oauth/token")) return null;
  if (Number(request.headers.get("Content-Length") ?? Infinity) > MAX_OAUTH_BODY) return oauthError(413, "invalid_request", "The request is too large, or does not say how large it is.");
  const from = networkOf(request);
  let wait = await takeLimits(env, path === "/oauth/register" ? LIMITS.register(from) : LIMITS.token(from));
  if (wait === 0 && path === "/oauth/token") {
    const grant = await grantOf(request);
    if (grant) wait = await takeLimits(env, LIMITS.grant(grant));
  }
  return wait > 0 ? oauthError(429, "temporarily_unavailable", "Too many requests. Try again later.", { "Retry-After": String(wait) }) : null;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const problem = configProblem(env);
    if (problem) {
      console.error(`bad settings: ${problem}`);
      return new Response("This server is not set up yet.\n", { status: 503 });
    }
    const url = new URL(request.url);
    if (url.origin !== env.PUBLIC_ORIGIN) return new Response("Wrong address.\n", { status: 421 });
    try {
      const refusal = await refuseFlood(request, url.pathname, env);
      if (refusal) return refusal;
      provider ??= createProvider(env.PUBLIC_ORIGIN);
      return await provider.fetch(request, env, ctx);
    } catch (e) {
      // Only the kind of error: a message could hold something private.
      console.error("request failed", url.pathname.split("/")[1], e instanceof Error ? e.name : "unknown");
      return new Response("Something went wrong. Try again.\n", { status: 500 });
    }
  },
};
