import { OAuthProvider, type OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { type AgentProps, configProblem, type Env, registry, userStub } from "./env";
import { handleMcp } from "./mcp";
import { handleWeb, SCOPE } from "./web";

export { Registry } from "./registry";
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

/** Limits what a stranger can do to the free plan's daily quotas. */
async function isFlooding(request: Request, path: string, env: Env): Promise<boolean> {
  if (request.method !== "POST" || !path.startsWith("/oauth/")) return false;
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  if (path === "/oauth/register") return !(await registry(env).allow(`register/${ip}`, 20, 3600)) || !(await registry(env).allow("register", 200, 86_400));
  return !(await registry(env).allow(`token/${ip}`, 300, 600));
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
    if (await isFlooding(request, url.pathname, env)) return new Response("Too many requests.\n", { status: 429, headers: { "Retry-After": "600" } });
    try {
      provider ??= createProvider(env.PUBLIC_ORIGIN);
      return await provider.fetch(request, env, ctx);
    } catch (e) {
      // Only the kind of error: a message could hold something private.
      console.error("request failed", url.pathname.split("/")[1], e instanceof Error ? e.name : "unknown");
      return new Response("Something went wrong. Try again.\n", { status: 500 });
    }
  },
};
