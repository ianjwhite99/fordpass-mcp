import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Vault } from "./crypto";
import type { Registry } from "./registry";
import type { User } from "./user";

export interface Env {
  /** The address people use, without a path, such as https://fordpass.dorne.dev. */
  PUBLIC_ORIGIN: string;
  /** Secret. 32 bytes in base64; encrypts Ford's tokens. */
  TOKEN_KEY: string;
  /** Secret. Opens /admin. */
  ADMIN_KEY: string;
  /** For the tests only: a mock of Ford's servers. Works only on this computer. */
  FORD_TEST_SERVER?: string;
  OAUTH_KV: KVNamespace;
  USER: DurableObjectNamespace<User>;
  REGISTRY: DurableObjectNamespace<Registry>;
  /** Added by the OAuth library. */
  OAUTH_PROVIDER: OAuthHelpers;
}

/** What an agent's token stands for. It holds nothing from Ford. */
export interface AgentProps {
  userId: string;
  agentId: string;
}

const isLoopback = (origin: string): boolean => /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);

/** What is wrong with the settings, or null. */
export function configProblem(env: Env): string | null {
  if (!Vault.isKey(env.TOKEN_KEY)) return "TOKEN_KEY must be 32 bytes in base64";
  if ((env.ADMIN_KEY ?? "").length < 32) return "ADMIN_KEY must be at least 32 characters";
  if (!isLoopback(env.PUBLIC_ORIGIN) && !/^https:\/\/[a-z0-9.-]+$/.test(env.PUBLIC_ORIGIN)) return "PUBLIC_ORIGIN must be an https:// origin";
  if (env.FORD_TEST_SERVER && !(isLoopback(env.FORD_TEST_SERVER) && isLoopback(env.PUBLIC_ORIGIN))) return "FORD_TEST_SERVER works only on this computer";
  return null;
}

export const registry = (env: Env): DurableObjectStub<Registry> => env.REGISTRY.getByName("registry");

/** Null when this namespace never issued `userId`, so a made-up one can't create an object. */
export function userStub(env: Env, userId: string): DurableObjectStub<User> | null {
  try {
    return env.USER.get(env.USER.idFromString(userId));
  } catch {
    return null;
  }
}
