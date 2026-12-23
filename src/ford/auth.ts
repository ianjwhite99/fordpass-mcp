/**
 * Sign-in and tokens. The protocol is from ha-fordpass (Apache-2.0, see ../../NOTICE).
 *
 * Errors carry only fixed text, HTTP status numbers and Ford's numeric error code. Ford's own
 * messages are never passed on, because they can quote a token or a code.
 */
import { fromBase64, randomText, sameText, sha256 } from "../crypto";
import { form, type Net, NetError, type NetResponse } from "./net";
import { CLIENT_ID, DIRECTORY_ID, findRegion, LOGIN_ORIGINS, oauthUrl, type Region } from "./regions";

/**
 * `sign_in`: nobody is signed in, or Ford ended the session, so the user has to sign in (again).
 * `refused`: the request was wrong, or a limit here stopped it. Nothing was sent to a vehicle.
 * `unavailable`: network trouble or an unexpected answer. For a command: it was not accepted.
 */
export class FordError extends Error {
  constructor(readonly kind: "sign_in" | "refused" | "unavailable", readonly why: string) {
    super(why);
  }
}

/** `why` as a sentence: a capital first and a full stop last. */
export const sentence = (why: string): string => `${why.charAt(0).toUpperCase()}${why.slice(1)}${why.endsWith(".") ? "" : "."}`;

/** What the vehicle API needs. Never log it, show it, or put it in an error. */
export interface Session {
  region: Region;
  /** The Ford token (`auth-token` header). */
  ford: string;
  /** The Autonomic token (`Authorization: Bearer`). */
  autonomic: string;
}

/** A started sign-in: what is needed once the user pastes the link. */
export interface Pending {
  region: string;
  verifier: string;
  state: string;
  url: string;
  startedAt: number;
}

export interface Tokens {
  region: string;
  ford: string;
  fordRefresh: string;
  fordExpiresAt: number;
  /** Empty: has to be fetched with the current Ford refresh token. */
  autonomic: string;
  autonomicExpiresAt: number;
  /** Refreshes Ford refused in a row. */
  rejections: number;
  /** Refreshes that failed in any other way, in a row. Missing in tokens stored before this was counted. */
  fordFailures?: number;
  /** After too many failures, Ford is asked for nothing before this time. */
  fordRetryAt?: number;
  /** Token requests the vehicle service refused in a row, and ones that failed in any other way. */
  autonomicRejections: number;
  autonomicFailures: number;
  /** After too many failures, nothing is sent before this time. */
  autonomicRetryAt: number;
  /** Ford will not take these tokens again, so nothing may send them. */
  ended: boolean;
}

/** Where the tokens are kept, encrypted. */
export interface TokenStore {
  load(): Promise<Tokens | null>;
  save(tokens: Tokens): Promise<void>;
}

const CAT_URL = "https://api.foundational.ford.com/api/token/v2";
const AUTONOMIC_URL = "https://accounts.autonomic.ai/v1/auth/oidc/token";
/** ha-fordpass keeps this equal to the current FordPass app. */
export const USER_AGENT = "okhttp/5.3.2";

export const PENDING_MAX_AGE_S = 3600;
/** A token this close to its end could expire on the way to Ford. */
const EXPIRY_MARGIN_S = 60;
const DEFAULT_LIFETIME_S = 300;
const MAX_LIFETIME_S = 31_536_000;
/** Ford can lock an account that keeps sending a refresh token it refuses. */
const MAX_REJECTIONS = 3;
/** An outage ends by itself, so failures of Ford or the vehicle service only cause a pause. */
const MAX_FAILURES = 3;
const FAILURE_PAUSE_S = 300;

const SESSION_ENDED = "Ford ended this session; sign in to Ford again";
const BAD_LINK = "Ford's link isn't in what you pasted; copy the whole line from step 2 and paste it again";
const CUT_LINK = "the link you pasted is cut short; copy the whole line from step 2 again, up to its end";

const signIn = (why: string) => new FordError("sign_in", why);
const unavailable = (why: string) => new FordError("unavailable", why);

/** Starts a sign-in. PKCE S256 (RFC 7636). */
export async function begin(regionKey: string, now: number): Promise<Pending> {
  const home = findRegion(regionKey);
  if (!home) throw new FordError("refused", "that region is not supported");
  const verifier = randomText(96);
  const state = randomText(32);
  const query = form({
    redirect_uri: `${home.scheme}://userauthorized`,
    response_type: "code",
    max_age: "3600",
    code_challenge: await sha256(verifier),
    code_challenge_method: "S256",
    scope: ` ${CLIENT_ID} openid`,
    client_id: CLIENT_ID,
    ui_locales: home.locale,
    language_code: home.locale,
    ford_application_id: home.appId,
    country_code: home.country,
    state,
  });
  return { region: home.key, verifier, state, url: `${oauthUrl(home, "authorize")}?${query}`, startedAt: now };
}

/**
 * The query of Ford's link, wherever it is in the pasted text: on its own, or in quotes in a browser's message that
 * it can't open the link. The last one counts, because browsers add new messages at the bottom.
 *
 * A link that was visibly cut is refused here. Ford would refuse its code, and too many of those can lock an account.
 */
function queryIn(pasted: string, scheme: string): string {
  const link = new RegExp(`(['"“‘]?)(?<![\\w+.-])${scheme}://userauthorized/?\\?([^\\s'"“”‘’<>]*)(['"”’]?)`, "g");
  const [, opened, query = "", closed] = [...pasted.matchAll(link)].at(-1) ?? [];
  // Browsers show a long link with "…" in the middle, and links themselves are plain ASCII.
  if ((opened && !closed) || /[^!-~]/.test(query)) throw signIn(CUT_LINK);
  return query.split("#")[0]!;
}

/** The code in the pasted link, which must carry the `state` of this sign-in. */
export function codeFrom(pasted: string, scheme: string, state: string): string {
  const query = queryIn(pasted, scheme);
  let code = "";
  let stateSeen = false;
  for (const part of query.split("&")) {
    const eq = part.indexOf("=");
    const name = eq < 0 ? part : part.slice(0, eq);
    let value = "";
    try {
      value = eq < 0 ? "" : decodeURIComponent(part.slice(eq + 1));
    } catch {
      throw signIn(BAD_LINK);
    }
    if (name === "error") throw signIn("Ford reported that the login failed or was cancelled; start again");
    if (name === "state") {
      if (!sameText(value, state)) throw signIn("that link belongs to a different sign-in; start again from step 1");
      stateSeen = true;
    }
    if (name === "code") code = value;
  }
  if (!code || !stateSeen) throw signIn(BAD_LINK);
  return code;
}

function parseObject(body: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(body);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The useful part of a token answer. `refresh` is empty when the answer had none. */
interface Grant {
  access: string;
  refresh: string;
  expiresAt: number;
}

function grantFrom(body: string, now: number): Grant | null {
  const top = parseObject(body);
  const access = top["access_token"];
  const refresh = top["refresh_token"] ?? "";
  if (typeof access !== "string" || !access || typeof refresh !== "string") return null;
  return { access, refresh, expiresAt: now + lifetime(top["expires_in"]) };
}

/** `expires_in` in seconds, which may be missing, text or nonsense. */
function lifetime(value: unknown): number {
  const text = typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : value;
  const seconds = typeof text === "number" && Number.isFinite(text) ? text : DEFAULT_LIFETIME_S;
  return Math.min(Math.max(Math.trunc(seconds), 0), MAX_LIFETIME_S);
}

/** Ford's `errorCode`, sent as a number or as text. Anything long is not an error code. */
function errorCode(body: string): number | null {
  const raw = parseObject(body)["errorCode"];
  const code = typeof raw === "string" && /^\d{1,6}$/.test(raw) ? Number(raw) : raw;
  return typeof code === "number" && Number.isInteger(code) && code >= 0 && code < 100_000 ? code : null;
}

/** The only description of a failed answer that may reach an error. */
function failure(r: NetResponse): string {
  const code = errorCode(r.body);
  return code === null ? `HTTP ${r.status}` : `HTTP ${r.status}, Ford error ${code}`;
}

/** Whether Ford says the refresh token itself is dead, rather than that something went wrong. */
function isDeadToken(body: string): boolean {
  if (errorCode(body) === 460) return true;
  const message = parseObject(body)["message"];
  const low = typeof message === "string" ? message.toLowerCase() : "";
  return low.includes("invalid") || low.includes("expired token");
}

async function post(net: Net, url: string, headers: Record<string, string>, body: string): Promise<NetResponse> {
  try {
    return await net.send({ method: "POST", url, headers: { "User-Agent": USER_AGENT, ...headers }, body });
  } catch (e) {
    throw e instanceof NetError ? unavailable(`cannot reach the sign-in service: ${e.why}`) : e;
  }
}

const postForm = (net: Net, url: string, fields: Record<string, string>): Promise<NetResponse> =>
  post(net, url, { "Content-Type": "application/x-www-form-urlencoded" }, form(fields));

/** Who signed in, and the token to get this user's Ford tokens with. */
export interface SignedIn {
  fordUserId: string;
  idp: string;
}

/** Trades the login code for the user's identity. It sends the code once, so the caller must never call it twice for one code. */
export async function redeemCode(net: Net, p: Pending, code: string, now: number): Promise<SignedIn> {
  const home = findRegion(p.region);
  if (!home) throw new FordError("refused", "that region is not supported");
  const r = await postForm(net, oauthUrl(home, "token"), {
    scope: `${CLIENT_ID} openid`,
    client_id: CLIENT_ID,
    redirect_uri: `${home.scheme}://userauthorized`,
    grant_type: "authorization_code",
    resource: "",
    code,
    code_verifier: p.verifier,
  });
  // Ford does not always send 200 with a good answer, so only the body decides.
  const g = grantFrom(r.body, now);
  if (g) return { fordUserId: userIn(r.body, now), idp: g.access };
  if (r.status === 400 || r.status === 401) throw signIn(`Ford refused the login code (${failure(r)})`);
  throw unavailable(`the login service gave no token (${failure(r)})`);
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/**
 * The id of the user in Ford's directory, which is never changed or given to someone else. Accounts here
 * are found by it, so whatever is in doubt is refused: a value that two people share would let one of
 * them use the other's vehicle.
 *
 * The signature isn't checked, because the token comes straight from Ford over TLS (OpenID Connect
 * Core 3.1.3.7). Never call this with a token that came any other way.
 */
function userIn(body: string, now: number): string {
  const top = parseObject(body);
  const claims = claimsOf(top["id_token"] ?? top["access_token"]);
  const unknown = (why: string) => signIn(`Ford didn't say clearly who signed in (${why}), so nobody was signed in here`);
  if (!claims) throw unknown("no readable token");
  const { iss, aud, exp } = claims;
  if (!isFordIssuer(iss)) throw unknown("another issuer");
  if (aud !== CLIENT_ID && !(Array.isArray(aud) && aud.includes(CLIENT_ID))) throw unknown("another audience");
  if (typeof exp !== "number" || exp <= now) throw unknown("an expired token");
  // Microsoft's sign-in service, which Ford uses, can be set to put a fixed sentence into `sub` and the id into `oid`.
  // `oid` is always the id in the directory, so it goes first.
  for (const claim of [claims["oid"], claims["sub"]]) {
    const id = typeof claim === "string" ? claim.toLowerCase() : "";
    // Ids of the app or the directory, or only zeros, would be the same for everyone.
    if (UUID.test(id) && id !== CLIENT_ID && id !== DIRECTORY_ID && /[1-9a-f]/.test(id)) return id;
  }
  throw unknown("no user id");
}

/**
 * Whether `iss` is Ford's login service and Ford's directory. Microsoft documents that an issuer holds the login
 * domain and the directory id, but the rest of the path depends on settings of Ford's that nobody has seen.
 */
function isFordIssuer(iss: unknown): boolean {
  if (typeof iss !== "string" || !URL.canParse(iss)) return false;
  const { origin, pathname } = new URL(iss);
  return LOGIN_ORIGINS.has(origin) && pathname.toLowerCase().split("/").includes(DIRECTORY_ID);
}

/** What a JWT says, or null when it isn't one. */
function claimsOf(token: unknown): Record<string, unknown> | null {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) return null;
  try {
    return parseObject(new TextDecoder().decode(fromBase64(parts[1]!)));
  } catch {
    return null;
  }
}

/** Runs one task at a time, in order. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.catch(() => {});
    return result;
  }
}

export class FordAuth {
  constructor(
    private readonly net: Net,
    private readonly store: TokenStore,
    /** Two calls must never spend the same refresh token: Ford would refuse the second. */
    private readonly lock: Mutex,
    /** Unix seconds. */
    private readonly now: () => number,
  ) {}

  /**
   * Usable tokens, refreshed first when they are about to expire. `force` refreshes them regardless,
   * for when Ford answered 401 to a token that looked valid.
   */
  session(force: boolean): Promise<Session> {
    return this.lock.run(async () => {
      const t = await this.store.load();
      const home = t && findRegion(t.region);
      if (!t || !home) throw signIn("no Ford account is connected");
      if (t.ended) throw signIn(SESSION_ENDED);
      // Ford refused this token. If the refresh fails, that is saved with it, so that no later call tries it again.
      if (force) t.fordExpiresAt = 0;
      if (this.expiresSoon(t.fordExpiresAt)) await this.renewFord(home, t);
      if (!t.autonomic || this.expiresSoon(t.autonomicExpiresAt)) await this.renewAutonomic(t);
      return { region: home, ford: t.ford, autonomic: t.autonomic };
    });
  }

  /**
   * Ends the session after Ford refused `refused`, which was just refreshed, so nothing sends its tokens again.
   * False if other tokens took their place meanwhile, by a sign-in or another call's refresh: those stay.
   */
  endSession(refused: Session): Promise<boolean> {
    return this.lock.run(async () => {
      const t = await this.store.load();
      if (!t || t.ford !== refused.ford) return false;
      t.ended = true;
      await this.store.save(t);
      return true;
    });
  }

  private expiresSoon(at: number): boolean {
    return at - this.now() <= EXPIRY_MARGIN_S;
  }

  private postForm(url: string, fields: Record<string, string>): Promise<NetResponse> {
    return postForm(this.net, url, fields);
  }

  private postCat(home: Region, leaf: string, body: Record<string, string>): Promise<NetResponse> {
    return post(this.net, `${CAT_URL}/${leaf}`, { "Content-Type": "application/json", "Application-Id": home.appId }, JSON.stringify(body));
  }

  /** The tokens for a sign-in that `redeemCode` finished. The Autonomic token is fetched when it is first needed. */
  async firstTokens(home: Region, idp: string): Promise<Tokens> {
    const r = await this.postCat(home, "cat-with-b2c-access-token", { idpToken: idp });
    const g = grantFrom(r.body, this.now());
    if (!g?.refresh) throw unavailable(`Ford gave no token (${failure(r)})`);
    return {
      region: home.key, ford: g.access, fordRefresh: g.refresh, fordExpiresAt: g.expiresAt,
      autonomic: "", autonomicExpiresAt: 0,
      rejections: 0, fordFailures: 0, fordRetryAt: 0, autonomicRejections: 0, autonomicFailures: 0, autonomicRetryAt: 0, ended: false,
    };
  }

  /**
   * Saves the new tokens before returning: Ford replaces the refresh token each time, so losing the
   * new one would end the session. Every failure is counted in storage, like those in `renewAutonomic`.
   */
  private async renewFord(home: Region, t: Tokens): Promise<void> {
    if (this.now() < (t.fordRetryAt ?? 0)) {
      throw unavailable(`Ford failed to refresh the session ${MAX_FAILURES} times in a row, so it is left alone for a few minutes`);
    }
    let r: NetResponse;
    try {
      r = await this.postCat(home, "cat-with-refresh-token", { refresh_token: t.fordRefresh });
    } catch (e) {
      await this.countFordFailure(t);
      throw e;
    }
    if (r.status === 400 || r.status === 401 || r.status === 403) {
      t.rejections += 1;
      t.ended = t.rejections >= MAX_REJECTIONS || isDeadToken(r.body);
      await this.store.save(t);
      throw t.ended ? signIn(SESSION_ENDED) : unavailable(`Ford refused to refresh the session (${failure(r)})`);
    }
    const g = r.status === 200 ? grantFrom(r.body, this.now()) : null;
    if (!g) {
      await this.countFordFailure(t);
      throw unavailable(`Ford did not refresh the session (${failure(r)})`);
    }
    t.ford = g.access;
    if (g.refresh) t.fordRefresh = g.refresh;
    t.fordExpiresAt = g.expiresAt;
    t.autonomic = "";
    t.autonomicExpiresAt = 0;
    t.rejections = t.fordFailures = t.fordRetryAt = 0;
    await this.store.save(t);
  }

  /** Every failure is counted in storage, so an agent that keeps calling can't send the token over and over. */
  private async renewAutonomic(t: Tokens): Promise<void> {
    if (this.now() < t.autonomicRetryAt) {
      throw unavailable(`the vehicle service failed ${MAX_FAILURES} times in a row, so it is left alone for a few minutes`);
    }
    let r: NetResponse;
    try {
      r = await this.postForm(AUTONOMIC_URL, {
        subject_token: t.fordRefresh,
        subject_issuer: "fordpass",
        client_id: "fordpass-prod",
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      });
    } catch (e) {
      await this.countAutonomicFailure(t);
      throw e;
    }
    const g = r.status === 200 ? grantFrom(r.body, this.now()) : null;
    if (g) {
      t.autonomic = g.access;
      t.autonomicExpiresAt = g.expiresAt;
      t.autonomicRejections = t.autonomicFailures = t.autonomicRetryAt = 0;
      return this.store.save(t);
    }
    if (r.status === 400 || r.status === 401) {
      t.autonomicRejections += 1;
      t.ended = t.autonomicRejections >= MAX_REJECTIONS;
      await this.store.save(t);
      if (t.ended) throw signIn(SESSION_ENDED);
    } else {
      await this.countAutonomicFailure(t);
    }
    throw unavailable(`the vehicle service gave no token (HTTP ${r.status})`);
  }

  private countFordFailure(t: Tokens): Promise<void> {
    t.fordFailures = (t.fordFailures ?? 0) + 1;
    if (t.fordFailures >= MAX_FAILURES) t.fordRetryAt = this.now() + FAILURE_PAUSE_S;
    return this.store.save(t);
  }

  private countAutonomicFailure(t: Tokens): Promise<void> {
    t.autonomicFailures += 1;
    if (t.autonomicFailures >= MAX_FAILURES) t.autonomicRetryAt = this.now() + FAILURE_PAUSE_S;
    return this.store.save(t);
  }
}
