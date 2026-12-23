/** The website: signing in with Ford, consent for agents, approvals and settings. */
import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { readBody } from "./body";
import { sameText, sha256 } from "./crypto";
import { type AgentProps, type Env, takeLimits, userStub } from "./env";
import { PENDING_MAX_AGE_S } from "./ford/auth";
import { findRegion, REGIONS } from "./ford/regions";
import { Html, html, page, redirect, STYLE } from "./html";
import { LIMITS } from "./limits";
import { finishSignIn, PENDING_COOKIE, readSignIn, type Started, startSignIn } from "./signin";
import { COMMANDS, findCommand, WARNINGS } from "./tools";
import { type Account, type CommandRequest, SESSION_S, type User } from "./user";

export const SCOPE = "vehicle";
const SESSION_COOKIE = "__Host-fp_session";
const MAX_FORM = 64 * 1024;

/** A signed-in browser. */
interface Visitor {
  userId: string;
  user: DurableObjectStub<User>;
  secret: string;
  /** Goes into every form, so another site can't submit one. */
  csrf: string;
}

type Form = Map<string, string[]>;
const field = (form: Form, name: string): string => form.get(name)?.[0] ?? "";

function cookie(request: Request, name: string): string {
  for (const part of (request.headers.get("Cookie") ?? "").split(/; */)) {
    if (part.startsWith(`${name}=`)) return part.slice(name.length + 1);
  }
  return "";
}

/** Adds a cookie to `headers`. A `maxAgeS` of 0 removes it. */
function setCookie(name: string, value: string, maxAgeS: number, headers = new Headers()): Headers {
  headers.append("Set-Cookie", `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}`);
  return headers;
}

/** `secret` is a cookie that no page or script can read. */
const csrfOf = (secret: string): Promise<string> => sha256(`csrf/${secret}`);
const hidden = (name: string, value: string): Html => html`<input type="hidden" name="${name}" value="${value}">`;
const error = (text: string | null): Html | null => (text ? html`<p class="error" role="alert">${text}</p>` : null);

/** Where to go on after signing in: only to pages that an agent or a link sends people to, in printable ASCII. */
const safeNext = (next: string): string => (/^\/(authorize\?[!-~]*|requests\/[\w-]+)$/.test(next) ? next : "/");

function ago(at: number): string {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - at);
  if (s < 60) return "just now";
  for (const [size, name] of [[86_400, "day"], [3600, "hour"], [60, "minute"]] as const) {
    const n = Math.floor(s / size);
    if (n > 0) return `${n} ${name}${n === 1 ? "" : "s"} ago`;
  }
  return "";
}

const messagePage = (title: string, text: string, status: number, headers?: Headers): Response =>
  page(title, html`<h1>${title}</h1><p>${text}</p><p><a class="button plain" href="/">Go to the start page</a></p>`, headers ? { status, headers } : { status });

const retryAfter = (waitS: number): Headers => new Headers({ "Retry-After": String(waitS) });

/** When to try again, in words. */
function waitText(waitS: number): string {
  const [n, unit] = waitS > 5400 ? [Math.ceil(waitS / 3600), "hour"] : [Math.ceil(waitS / 60), "minute"];
  return `Try again in ${n} ${unit}${n === 1 ? "" : "s"}.`;
}

export async function handleWeb(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/style.css") {
    return new Response(STYLE, { headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" } });
  }
  if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n");
  if (request.method === "GET") return get(request, url, env);
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  // Browsers send Origin with every form, so this alone stops other sites, sibling subdomains included.
  if (request.headers.get("Origin") !== env.PUBLIC_ORIGIN) return messagePage("That didn't come from this site", "Go back and try again.", 403);
  const body = await readBody(request, MAX_FORM);
  if (body === null) return new Response(null, { status: 413 });
  const form: Form = new Map();
  for (const [name, value] of new URLSearchParams(body)) {
    const values = form.get(name);
    if (values) values.push(value);
    else form.set(name, [value]);
  }
  return post(request, url, env, form);
}

async function visitor(request: Request, env: Env): Promise<Visitor | null> {
  const [userId = "", secret = ""] = cookie(request, SESSION_COOKIE).split(".");
  const user = secret ? userStub(env, userId) : null;
  return user && (await user.hasSession(secret)) ? { userId, user, secret, csrf: await csrfOf(secret) } : null;
}

// ---- Pages

async function get(request: Request, url: URL, env: Env): Promise<Response> {
  const path = url.pathname;
  const requestId = /^\/requests\/([\w-]+)$/.exec(path)?.[1];
  if (path !== "/" && path !== "/ford" && path !== "/authorize" && !requestId) return messagePage("Page not found", "There is nothing at this address.", 404);
  const v = await visitor(request, env);
  if (path === "/ford") return signInPage(request, env, safeNext(url.searchParams.get("next") ?? ""));
  if (!v) return signInPage(request, env, safeNext(path + url.search));
  if (path === "/authorize") return consentPage(request, url, env, v);
  if (requestId) return requestPage(v, requestId);
  return homePage(env, v);
}

interface SignInOptions {
  problem?: string;
  status?: number;
  headers?: Headers;
  /** The sign-in to show. Without it, the one in the browser's cookie or else a new one. */
  started?: Started | null;
}

/**
 * The only way in: the user signs in on Ford's site and pastes the link it ends at. The page works the same
 * whether they are new, back, or signed in already and connecting Ford again.
 */
async function signInPage(request: Request, env: Env, next: string, { problem, status = 200, headers = new Headers(), started }: SignInOptions = {}): Promise<Response> {
  // Opening the page again, or in a second tab, must not break the sign-in that is already under way. An older
  // one is replaced, because it could run out while the user is on Ford's site.
  const s = started ?? (await readSignIn(env, cookie(request, PENDING_COOKIE), PENDING_MAX_AGE_S / 2)) ?? (await startSignIn(env, REGIONS[0]!.key))!;
  setCookie(PENDING_COOKIE, s.sealed, PENDING_MAX_AGE_S, headers);
  const csrf = hidden("csrf", await csrfOf(s.sealed));
  const { scheme, label } = findRegion(s.region)!;
  const why = next.startsWith("/authorize") ? "An AI agent wants to use your Ford. Sign in with your FordPass account first. Then you decide about the agent."
    : next.startsWith("/requests") ? "An AI agent wants your approval. Sign in with your FordPass account to see what for."
    : "Let an AI agent check your Ford, and ask you before it does anything to it. Sign in with your FordPass account.";
  return page("Sign in with Ford", html`
<h1>Sign in with Ford</h1>
<p>${why}</p>
${error(problem ?? null)}
<p><strong>Use a computer, with Chrome or Edge.</strong> A phone can't show the link you need to copy.</p>
<section class="notice">
<h2>Before you start</h2>
<p>This uses Ford's private app service. Ford may block it or lock your FordPass account, and then the FordPass app stops working for you too. A second FordPass account that shares the vehicle is safer.</p>
<p>You type your password only on Ford's site. This site keeps the access Ford gives it, encrypted, and whoever runs this site could use it. Go on only if you trust them.</p>
</section>
<ol class="steps">
<li>
<h2>Open Ford's sign-in page</h2>
<p>It opens in a new tab. <strong>Don't sign in yet.</strong></p>
<a href="${s.url}" class="button" target="_blank" rel="noreferrer noopener">Open Ford's sign-in page</a>
<details>
<summary>Account country: ${label} (change)</summary>
<form method="post" action="/ford/start" class="inline">
${csrf}${hidden("next", next)}
<label for="region">Where your FordPass account is registered</label>
<select id="region" name="region">${REGIONS.map((r) => html`<option value="${r.key}"${r.key === s.region && html` selected`}>${r.label}</option>`)}</select>
<button class="plain">Change</button>
</form>
</details>
</li>
<li>
<h2>Sign in there and copy the link</h2>
<ol>
<li>In Ford's tab, press <span class="keys"><kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>J</kbd></span>. On a Mac, press <span class="keys"><kbd>Cmd</kbd> + <kbd>Option</kbd> + <kbd>J</kbd></span>. A panel called Console opens.</li>
<li>Now sign in. Afterwards the page keeps loading and seems stuck. That's expected.</li>
<li>In the Console, find the red line that starts with “Failed to launch” and has <code>${scheme}://userauthorized</code> in it. Select the whole line and copy it.</li>
</ol>
<p>Paste it only here. Don't send it to anyone, or to an AI agent.</p>
<details>
<summary>No red line? Find the link another way</summary>
<ol>
<li>In the same panel, choose <strong>Network</strong> at the top. In other browsers, <kbd>F12</kbd> usually opens the panel.</li>
<li>Look at the end of the list for a line that starts with <code>${scheme}://userauthorized</code>. If the list is empty, keep the panel open and do step 1 again in that tab: right-click the button, copy the link, and open it there.</li>
<li>Right-click that line and copy its URL.</li>
</ol>
</details>
</li>
<li>
<h2>Paste it here</h2>
<form method="post" action="/ford/finish">
${csrf}${hidden("next", next)}
<label for="link">The line you copied</label>
<textarea id="link" name="link" autocomplete="off" spellcheck="false" aria-describedby="link-help" placeholder="Failed to launch '${scheme}://userauthorized/?…" required></textarea>
<p id="link-help" class="quiet small">Paste all of it. We find the link in it.</p>
<button>Sign in</button>
</form>
</li>
</ol>
<p class="quiet"><strong>Been here before?</strong> The steps are the same every time. This browser then stays signed in for ${SESSION_S / 86_400} days.</p>`, { status, headers });
}

async function homePage(env: Env, v: Visitor, problem: string | null = null): Promise<Response> {
  const a = await v.user.account(v.secret);
  const waiting = a.requests.filter((r) => r.state === "waiting");
  const past = a.requests.filter((r) => r.state !== "waiting").slice(0, 10);
  return page("Settings", html`
<h1>Settings</h1>
${error(problem)}
${waiting.map((r) => html`
<section class="notice">
<h2>${findCommand(r.tool)?.title}?</h2>
<p>${r.agentName} asked ${ago(r.createdAt)}.</p>
<a class="button" href="/requests/${r.id}">Review</a>
</section>`)}
<section>
<h2>Ford account</h2>
${fordSummary(a, v)}
</section>
<section>
<h2>Agents</h2>
<p>To connect one, give it this address:</p>
<code class="secret">${env.PUBLIC_ORIGIN}/mcp</code>
${a.agents.length > 0 && html`<ul class="rows">${a.agents.map((g) => html`
<li><div>${g.name}<br><span class="quiet small">${g.host}, connected ${ago(g.connectedAt)}, ${g.usedAt ? `used ${ago(g.usedAt)}` : "not used yet"}</span></div>
<form method="post" action="/agents/remove">${hidden("csrf", v.csrf)}${hidden("id", g.id)}<button class="danger">Disconnect</button></form></li>`)}</ul>`}
</section>
<section>
<h2>Commands</h2>
<p>Agents can ask only for the commands you tick. Each time, you still have to approve it on this website within 5 minutes.</p>
<form method="post" action="/commands">
${hidden("csrf", v.csrf)}
${COMMANDS.map((c) => html`<label class="check"><input type="checkbox" name="command" value="${c.name}"${a.commands.includes(c.name) && html` checked`}> ${c.title}</label>`)}
<button>Save commands</button>
</form>
</section>
${past.length > 0 && html`<section>
<h2>Recent commands</h2>
<ul class="rows">${past.map((r) => html`<li><div>${findCommand(r.tool)?.title}<br><span class="quiet small">${r.agentName}, ${ago(r.createdAt)}</span></div><a href="/requests/${r.id}">${STATE_WORDS[r.state]}</a></li>`)}</ul>
</section>`}
<section>
<h2>Your account</h2>
<div class="actions">
<form method="post" action="/logout">${hidden("csrf", v.csrf)}<button class="plain">Sign out</button></form>
<form method="post" action="/logout/everywhere">${hidden("csrf", v.csrf)}<button class="plain">Sign out in every browser</button></form>
</div>
<details>
<summary class="bad">Delete my data</summary>
<p>This disconnects every agent and deletes your account here, with the saved Ford sign-in and the command history. It doesn't change your Ford account.</p>
<form method="post" action="/delete">${hidden("csrf", v.csrf)}
<label class="check"><input type="checkbox" name="sure" value="yes" required> I want to delete everything</label>
<button class="danger">Delete my data</button></form>
</details>
</section>`);
}

const STATE_WORDS: Record<CommandRequest["state"], string> = {
  waiting: "Waiting for you", declined: "Declined", expired: "Expired", running: "Running", done: "Done", sent: "Sent", failed: "Failed", unknown: "Result unknown",
};

function fordSummary(a: Account, v: Visitor): Html {
  if (a.ford === "none") return html`<p>Not connected.</p><a class="button" href="/ford">Sign in with Ford</a>`;
  return html`<p>${a.ford === "connected" ? html`<span class="good">Connected</span>` : html`<span class="bad">Ford ended the session</span>`} (${findRegion(a.fordRegion)?.label ?? a.fordRegion})</p>
<div class="actions"><a class="button plain" href="/ford">Sign in with Ford again</a>
<form method="post" action="/ford/disconnect">${hidden("csrf", v.csrf)}<button class="danger">Disconnect Ford</button></form></div>`;
}

async function requestPage(v: Visitor, id: string): Promise<Response> {
  const r = await v.user.request(v.secret, id);
  const c = r && findCommand(r.tool);
  if (!r || !c) return messagePage("No such request", "It may belong to another account, or be too old.", 404);
  const plate = html`<div class="plate">${r.vehicleName && html`<strong>${r.vehicleName}</strong>`}<span>${r.vin}</span></div>`;
  if (r.state === "waiting") {
    const warning = WARNINGS[r.tool];
    return page(c.title, html`
<h1>${c.title}?</h1>
<p><strong>${r.agentName}</strong> asked for this ${ago(r.createdAt)}.</p>
${plate}
${warning && html`<section class="notice"><p>${warning}</p></section>`}
<form method="post" action="/requests/${r.id}">
${hidden("csrf", v.csrf)}
<div class="actions wide"><button name="answer" value="decline" class="plain">Don't allow</button><button name="answer" value="approve">Allow once</button></div>
</form>
<p class="quiet small after">If you didn't ask for this, don't allow it.</p>`);
  }
  const text: Record<Exclude<CommandRequest["state"], "waiting">, string> = {
    running: "Sent. Waiting for the vehicle to answer, which can take a minute.",
    done: "The vehicle confirmed it.",
    sent: "Ford accepted it. The vehicle does not confirm this command.",
    declined: "Nothing was sent.",
    expired: "You didn't answer within 5 minutes, so nothing was sent. The agent can ask again.",
    failed: `It didn't work: ${r.detail}.`,
    unknown: `Check the vehicle before you try again: ${r.detail}.`,
  };
  const options = r.state === "running" ? { refreshS: 3 } : {};
  return page(c.title, html`
<h1>${c.title}: ${STATE_WORDS[r.state].toLowerCase()}</h1>
${plate}
<p>${text[r.state]}</p>
<p><a class="button plain" href="/">Back to settings</a></p>`, options);
}

// ---- Forms

async function post(request: Request, url: URL, env: Env, form: Form): Promise<Response> {
  const path = url.pathname;
  if (path === "/ford/start" || path === "/ford/finish") return signIn(request, path, env, form);
  const v = await visitor(request, env);
  if (!v || !sameText(field(form, "csrf"), v.csrf)) return messagePage("You were signed out", "Sign in and try again. Nothing was changed.", 403);
  const { user, secret } = v;
  switch (path) {
    case "/authorize": return consentAnswer(request, env, v, form);
    case "/logout":
    case "/logout/everywhere":
      await user.logout(secret, path !== "/logout");
      return redirect("/", setCookie(SESSION_COOKIE, "", 0));
    case "/commands":
      await user.setCommands(secret, form.get("command") ?? []);
      return redirect("/");
    case "/agents/remove":
      await user.removeAgent(secret, field(form, "id"));
      await revokeGrants(env, v.userId, field(form, "id"));
      return redirect("/");
    case "/ford/disconnect":
      await user.fordDisconnect(secret);
      return redirect("/");
    case "/delete":
      if (field(form, "sure") !== "yes") return homePage(env, v, "Tick the box to delete your data.");
      await deleteUser(env, v.userId, user);
      return page("Deleted", html`<h1>Your data is deleted</h1><p>Every agent is disconnected and the saved Ford sign-in is gone.</p>`, { headers: setCookie(SESSION_COOKIE, "", 0) });
  }
  const requestId = /^\/requests\/([\w-]+)$/.exec(path)?.[1];
  const answer = field(form, "answer");
  if (requestId && (answer === "approve" || answer === "decline")) {
    await user.decide(secret, requestId, answer === "approve");
    return redirect(path);
  }
  return messagePage("Page not found", "There is nothing at this address.", 404);
}

/** The two forms of the sign-in page. Nobody is signed in yet, so the cookie of the started sign-in takes the session's place. */
async function signIn(request: Request, path: string, env: Env, form: Form): Promise<Response> {
  const next = safeNext(field(form, "next"));
  const sealed = cookie(request, PENDING_COOKIE);
  if (!sealed || !sameText(field(form, "csrf"), await csrfOf(sealed))) {
    return signInPage(request, env, next, { problem: "That page was out of date, or belongs to another browser. Start again from step 1.", status: 403 });
  }
  if (path === "/ford/start") {
    const started = await startSignIn(env, field(form, "region"));
    return started ? signInPage(request, env, next, { started }) : signInPage(request, env, next, { problem: "That region is not supported.", status: 400 });
  }
  const done = await finishSignIn(request, env, sealed, field(form, "link"));
  if (!("secret" in done)) {
    const same = await readSignIn(env, sealed);
    if ("waitS" in done) return signInPage(request, env, next, { problem: `Too many Ford sign-ins. ${waitText(done.waitS)}`, status: 429, headers: retryAfter(done.waitS), started: same });
    if (done.again) return signInPage(request, env, next, { problem: done.problem, status: 400, started: same });
    const started = await startSignIn(env, same?.region ?? REGIONS[0]!.key);
    return signInPage(request, env, next, { problem: `${done.problem} Start again from step 1.`, status: 400, started });
  }
  // This browser may have been signed in already, perhaps as someone else.
  const before = await visitor(request, env);
  await before?.user.logout(before.secret);
  return redirect(next, setCookie(SESSION_COOKIE, `${done.userId}.${done.secret}`, SESSION_S, setCookie(PENDING_COOKIE, "", 0)));
}

// ---- Consent for an agent

async function consentPage(request: Request, url: URL, env: Env, v: Visitor): Promise<Response> {
  try {
    // Before anything is fetched or stored for the agent, so that takes a Ford account.
    if ((await v.user.account(v.secret)).ford === "none") return redirect(`/ford?next=${encodeURIComponent(url.pathname + url.search)}`);
    const wait = await takeLimits(env, LIMITS.consent(v.userId));
    if (wait > 0) return messagePage("Too many agents at once", waitText(wait), 429, retryAfter(wait));
    const auth = await env.OAUTH_PROVIDER.parseAuthRequest(request);
    const about = await env.OAUTH_PROVIDER.describeConsent(auth);
    const consent = await env.OAUTH_PROVIDER.beginConsent(auth);
    const name = clientName(about.clientName);
    return page(`Connect ${name}`, html`
<h1>Let ${name} use your Ford?</h1>
<p>${about.clientDomain ? html`Published by <strong>${about.clientDomain}</strong>.` : "This app chose its own name, so it isn't verified."} Access goes to <strong>${about.redirectHost}</strong>.</p>
${about.redirectIsLoopback && html`<section class="notice"><p>That is an app on your own computer. Continue only if you just started connecting it.</p></section>`}
<section>
<h2>It will be able to</h2>
<ul>
<li>See your vehicles, with their VINs, state and location</li>
<li>Ask for the commands you turned on, each of which you approve on this website</li>
</ul>
<p class="quiet">It never sees your Ford sign-in, and you can disconnect it at any time.</p>
</section>
<form method="post" action="/authorize">
${hidden("csrf", v.csrf)}${hidden("handle", consent.handle)}
<div class="actions wide"><button name="answer" value="deny" class="plain">Don't connect</button><button name="answer" value="approve">Connect</button></div>
</form>`, { headers: consent.headers, formTarget: new URL(about.redirectUri).origin });
  } catch (e) {
    return consentProblem(e);
  }
}

async function consentAnswer(request: Request, env: Env, v: Visitor, form: Form): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const handle = field(form, "handle");
  try {
    if (field(form, "answer") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return redirect(denied.redirectTo, denied.headers);
    }
    const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
    const about = await oauth.describeConsent(approved.request);
    // A client with a published ID is shared by all its installations, so an earlier connection stays.
    const shared = about.clientDomain !== undefined;
    const agentId = await v.user.addAgent(v.secret, about.clientId, clientName(about.clientName), about.redirectHost, !shared);
    const props: AgentProps = { userId: v.userId, agentId };
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request, userId: v.userId, metadata: { agentId }, scope: [SCOPE], props, revokeExistingGrants: !shared,
    });
    return redirect(redirectTo, approved.headers);
  } catch (e) {
    return consentProblem(e);
  }
}

/** The name an app chose for itself, without line breaks or characters that change the text around it. */
const clientName = (name: string): string => name.replace(/[\p{C}\p{Z}]+/gu, " ").trim().slice(0, 60) || "An unnamed app";

function consentProblem(e: unknown): Response {
  if (e instanceof AuthorizationError) {
    // Never on to `redirectTo`: anyone can register an app, so a link to this site could lead anywhere.
    // Errors that have one can also quote the link, so their text isn't shown.
    const why = e.redirectTo ? `It asked in a way that this site doesn't support (${e.code}).` : e.description;
    return messagePage("This app can't connect", `${why} Start again from the app.`, 400);
  }
  if (e instanceof CimdFetchError) return messagePage("This app can't connect", "Its identity could not be checked. Try again later.", 400);
  throw e;
}

/** Ends the OAuth grants of one agent, or of all of them. Their access already ended in the user's object. */
export async function revokeGrants(env: Env, userId: string, agentId?: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const found = await env.OAUTH_PROVIDER.listUserGrants(userId, cursor ? { cursor } : {});
    for (const grant of found.items) {
      if (agentId === undefined || grant.metadata?.agentId === agentId) await env.OAUTH_PROVIDER.revokeGrant(grant.id, userId);
    }
    cursor = found.cursor;
  } while (cursor);
}

async function deleteUser(env: Env, userId: string, user: DurableObjectStub<User>): Promise<void> {
  await user.destroy();
  await revokeGrants(env, userId);
}
