/**
 * Signing in with Ford, up to the point where Ford says who it is.
 *
 * Until then there is no user, so nothing is stored here: the started sign-in, with its PKCE verifier and
 * `state`, is in an encrypted cookie. Only the browser that started it can finish it.
 */
import { sha256, Vault } from "./crypto";
import { type Env, fordUserStub, takeLimits } from "./env";
import { begin, codeFrom, FordError, type Pending, PENDING_MAX_AGE_S, redeemCode, sentence } from "./ford/auth";
import { FetchNet, testUrl } from "./ford/net";
import { findRegion } from "./ford/regions";
import { LIMITS, networkOf } from "./limits";

export const PENDING_COOKIE = "__Host-fp_signin";

export interface Started {
  /** The value of the cookie. */
  sealed: string;
  region: string;
  /** Ford's sign-in page. */
  url: string;
}

const nowS = (): number => Math.floor(Date.now() / 1000);
const vault = (env: Env): Vault => new Vault(env.TOKEN_KEY, "sign-in");
const started = (env: Env, sealed: string, p: Pending): Started => ({ sealed, region: p.region, url: testUrl(env.FORD_TEST_SERVER ?? "", p.url) });

/** Starts a sign-in, or returns null for an unknown region. Nothing is sent to Ford. */
export async function startSignIn(env: Env, region: string): Promise<Started | null> {
  try {
    const p = await begin(region, nowS());
    return started(env, await vault(env).seal("pending", p), p);
  } catch (e) {
    if (e instanceof FordError) return null;
    throw e;
  }
}

async function open(env: Env, sealed: string): Promise<Pending | null> {
  const p = sealed ? await vault(env).open<Pending>("pending", sealed) : null;
  return p && nowS() - p.startedAt < PENDING_MAX_AGE_S ? p : null;
}

/** The sign-in in the cookie, or null when it is missing, changed or older than `maxAgeS`. */
export async function readSignIn(env: Env, sealed: string, maxAgeS = PENDING_MAX_AGE_S): Promise<Started | null> {
  const p = await open(env, sealed);
  return p && nowS() - p.startedAt < maxAgeS ? started(env, sealed, p) : null;
}

export type Finished =
  | { userId: string; secret: string }
  /** `again`: the same sign-in can still be finished. Otherwise the user has to start a new one. */
  | { problem: string; again: boolean }
  | { waitS: number };

/** Finishes the sign-in in the cookie with the pasted link. Who the user is comes only from Ford's answer. */
export async function finishSignIn(request: Request, env: Env, sealed: string, link: string): Promise<Finished> {
  const p = await open(env, sealed);
  if (!p) return { problem: "That sign-in is over an hour old.", again: false };
  let code: string;
  try {
    code = codeFrom(link, findRegion(p.region)?.scheme ?? "", p.state);
  } catch (e) {
    if (e instanceof FordError) return { problem: sentence(e.why), again: true };
    throw e;
  }
  // Only what would reach Ford counts.
  const waitS = await takeLimits(env, LIMITS.ford(networkOf(request)));
  if (waitS > 0) return { waitS };
  // From here on the code counts as used, even if Ford never got it. Sending one twice could get the user locked out.
  if ((await takeLimits(env, LIMITS.link(await sha256(p.state)))) > 0) {
    return { problem: "That link was already used.", again: false };
  }
  try {
    const { fordUserId, idp } = await redeemCode(new FetchNet(env.FORD_TEST_SERVER), p, code, nowS());
    const user = fordUserStub(env, fordUserId);
    const r = await user.signIn(p.region, idp);
    if ("secret" in r) return { userId: user.id.toString(), secret: r.secret };
    return { problem: r.problem, again: false };
  } catch (e) {
    if (e instanceof FordError) return { problem: sentence(e.why), again: false };
    throw e;
  }
}
