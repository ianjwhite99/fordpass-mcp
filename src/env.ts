import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Limit, Limiter } from "./limits";
import type { User } from "./user";

export interface Env {
  /** The address people use, without a path, such as https://fordpass.example.com. */
  PUBLIC_ORIGIN: string;
  /** Secret. Long random text. Encrypts a sign-in under way, and is one of the two keys that Ford's tokens need. */
  TOKEN_KEY: string;
  /** For the tests only: a mock of Ford's servers. Works only on this computer. */
  FORD_TEST_SERVER?: string;
  OAUTH_KV: KVNamespace;
  USER: DurableObjectNamespace<User>;
  LIMITER: DurableObjectNamespace<Limiter>;
  /** The source code this was built from. See scripts/publish-source.mjs. */
  ASSETS: Fetcher;
  VERSION: WorkerVersionMetadata;
  /** Added by the OAuth library. */
  OAUTH_PROVIDER: OAuthHelpers;
}

/** An agent, with the secret that opens its user's Ford tokens. `key` is never stored where this server alone can read it. */
export interface AgentAccess {
  id: string;
  key: string;
}

/**
 * What an agent's token stands for. The OAuth library stores it encrypted with a key that only the agent's own
 * tokens open, and of those it stores only hashes. It holds nothing from Ford.
 */
export interface AgentProps {
  userId: string;
  agentId: string;
  /** Missing in tokens from before agents had keys. Those agents have to be connected again. */
  agentKey?: string;
}

const isLoopback = (origin: string): boolean => /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);

/** Spaces around the secret don't count, because they are cut off before it is used. */
const isLongSecret = (secret: string | undefined): boolean => (secret ?? "").trim().length >= 32;

/** What is wrong with the settings, or null. The first deploy goes live before the secret is added. */
export function configProblem(env: Env): string | null {
  if (!isLongSecret(env.TOKEN_KEY)) return "TOKEN_KEY must be at least 32 characters";
  if (!isLoopback(env.PUBLIC_ORIGIN) && !/^https:\/\/[a-z0-9.-]+$/.test(env.PUBLIC_ORIGIN)) return "PUBLIC_ORIGIN must be an https:// origin";
  if (env.FORD_TEST_SERVER && !(isLoopback(env.FORD_TEST_SERVER) && isLoopback(env.PUBLIC_ORIGIN))) return "FORD_TEST_SERVER works only on this computer";
  return null;
}

export const limiter = (env: Env): DurableObjectStub<Limiter> => env.LIMITER.getByName("limits");

/** Counts one use against all the limits and returns 0, or counts nothing and returns the seconds to wait. */
export const takeLimits = async (env: Env, limits: Limit[]): Promise<number> => limiter(env).take(limits);

/**
 * The one account of a Ford user, whether it exists yet or not. `fordUserId` must come from Ford's own
 * answer to this server, because whoever has it here is that user.
 */
export const fordUserStub = (env: Env, fordUserId: string): DurableObjectStub<User> => env.USER.get(env.USER.idFromName(`ford/${fordUserId}`));

/** Null when this namespace never issued `userId`, so a made-up one can't create an object. */
export function userStub(env: Env, userId: string): DurableObjectStub<User> | null {
  try {
    return env.USER.get(env.USER.idFromString(userId));
  } catch {
    return null;
  }
}
