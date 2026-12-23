/** The website: signing in with Ford, consent for agents, and settings. */
import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { readBody } from "./body";
import { sameText, sha256 } from "./crypto";
import { type AgentProps, type Env, takeLimits, userStub } from "./env";
import { PENDING_MAX_AGE_S } from "./ford/auth";
import { findRegion, REGIONS } from "./ford/regions";
import { Html, html, page, redirect, STYLE } from "./html";
import { LIMITS } from "./limits";
import { finishSignIn, PENDING_COOKIE, readSignIn, type Started, startSignIn } from "./signin";
import { sourcePage } from "./source";
import { COMMANDS, type CommandTool, findCommand, type Mode, MODES, WARNINGS } from "./tools";
import { type Account, type CommandRequest, type Modes, SESSION_S, type User } from "./user";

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
const error = (text: string | null): Html | null => (text ? html`<p class="message error" role="alert">${text}</p>` : null);

/** Where to go on after signing in: only to the page that an agent sends people to, in printable ASCII. */
const safeNext = (next: string): string => (/^\/authorize\?[!-~]*$/.test(next) ? next : "/");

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
  page(title, html`<p>${text}</p><p><a class="button plain" href="/">Go to the start page</a></p>`, headers ? { status, headers } : { status });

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
  if (request.method === "GET" && /^\/source(\.git)?(\/|$)/.test(url.pathname)) return sourcePage(url.pathname, env);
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
  if (path !== "/" && path !== "/ford" && path !== "/authorize") return messagePage("Page not found", "There is nothing at this address.", 404);
  const v = await visitor(request, env);
  if (path === "/ford") return signInPage(request, env, safeNext(url.searchParams.get("next") ?? ""));
  if (!v) return signInPage(request, env, safeNext(path + url.search), { guide: path === "/" });
  if (path === "/authorize") return consentPage(request, url, env, v);
  return homePage(env, v, url.searchParams.has("saved") ? html`<p class="message done" role="status">Your permissions are saved.</p>` : null);
}

interface SignInOptions {
  problem?: string;
  status?: number;
  headers?: Headers;
  /** The sign-in to show. Without it, the one in the browser's cookie or else a new one. */
  started?: Started | null;
  /** Whether to show first how to connect an agent. Not when an agent sent the user here, or after a mistake in the form. */
  guide?: boolean;
}

/** How to add this server to an agent. The names of the buttons are those in Claude's own help pages. */
const addToAgent = (env: Env): Html => html`<details open>
<summary>Claude app or website</summary>
<ol>
<li>Open <a href="https://claude.ai/customize/connectors" target="_blank" rel="noreferrer noopener">Claude's connectors page</a>.</li>
<li>Select <strong>Add</strong>, then <strong>Add custom connector</strong>.</li>
<li>Paste the address, select <strong>Continue</strong>, then <strong>Add</strong>.</li>
<li>Select <strong>Connect</strong>. This site opens.</li>
</ol>
<p class="quiet small">On a Team or Enterprise plan, an owner has to add it first. Then you only select Connect.</p>
</details>
<details>
<summary>Claude Code</summary>
<p>Run these two commands in a terminal. The second one opens this site.</p>
<code class="secret">claude mcp add --transport http --scope user fordpass ${env.PUBLIC_ORIGIN}/mcp</code>
<code class="secret">claude mcp login fordpass</code>
</details>
<details>
<summary>Another agent</summary>
<p>Add the address as a remote MCP server (HTTP) that signs in with OAuth.</p>
</details>`;

const connectGuide = (env: Env): Html => html`<h2>Connect your agent</h2>
<p>Do this on a computer, with Chrome or Edge. Already connected? <a href="#sign-in">Sign in below</a> to change your settings.</p>
<ol class="steps">
<li>
<h3>Copy this address</h3>
<code class="secret">${env.PUBLIC_ORIGIN}/mcp</code>
</li>
<li>
<h3>Add it to your agent</h3>
<p>Open the one you use.</p>
${addToAgent(env)}
</li>
<li>
<h3>Sign in and select Connect</h3>
<p>Your agent opens this site. Sign in with Ford by following the steps on the page. Then check what the agent will be able to do, and select <strong>Connect</strong>.</p>
</li>
<li>
<h3>Turn off what you don't want</h3>
<p>Every command is allowed at first, unlocking and starting included. Open this site again, find <strong>Permissions</strong>, choose <strong>Off</strong> for a command and select <strong>Save permissions</strong>.</p>
<p class="quiet">To do this before an agent connects, <a href="#sign-in">sign in below</a> first.</p>
</li>
<li>
<h3>Try it</h3>
<p>Ask your agent “Is my Ford locked?”</p>
</li>
</ol>
<h2 id="sign-in">Sign in here</h2>
<p>For changing your settings, or for signing in before you add an agent.</p>`;

/**
 * The only way in: the user signs in on Ford's site and pastes the link it ends at. The page works the same
 * whether they are new, back, or signed in already and connecting Ford again.
 */
async function signInPage(request: Request, env: Env, next: string, { problem, status = 200, headers = new Headers(), started, guide = false }: SignInOptions = {}): Promise<Response> {
  // Opening the page again, or in a second tab, must not break the sign-in that is already under way. An older
  // one is replaced, because it could run out while the user is on Ford's site.
  const s = started ?? (await readSignIn(env, cookie(request, PENDING_COOKIE), PENDING_MAX_AGE_S / 2)) ?? (await startSignIn(env, REGIONS[0]!.key))!;
  setCookie(PENDING_COOKIE, s.sealed, PENDING_MAX_AGE_S, headers);
  const csrf = hidden("csrf", await csrfOf(s.sealed));
  const { scheme, label } = findRegion(s.region)!;
  const lede = next.startsWith("/authorize") ? "An AI agent wants to use your Ford. Sign in with your FordPass account first. Then you decide about the agent."
    : "Let your AI agent check your Ford and send it commands, such as locking the doors or starting the climate.";
  return page("Sign in with Ford", html`
${error(problem ?? null)}
${guide && connectGuide(env)}
<div class="columns sign-in">
<section>
<h2>Before you start</h2>
<dl>
<dt>Use a computer, with Chrome or Edge</dt>
<dd class="quiet">A phone can't show the link you need to copy.</dd>
<dt>Your password stays with Ford</dt>
<dd class="quiet">You type it only on Ford's site. This site saves the token Ford gives it, encrypted with a key that only your browser and your agents hold. It decrypts the token only when you or an agent use it. <a href="/source/docs/how-it-works.md">How it works</a></dd>
<dt>Ford could lock your account</dt>
<dd class="quiet">This uses Ford's private app service. If Ford blocks it or locks your account, the FordPass app stops working for you too. A second FordPass account that shares the vehicle is safer.</dd>
<dt>Your agent's app decides when to ask you</dt>
<dd class="quiet">Commands work at once, unlocking and starting included. You can limit them after you sign in.</dd>
</dl>
</section>
<div>
<h2>How to sign in</h2>
<p class="quiet">You sign in on Ford's site, copy the link it ends at, and paste it here. The link holds a one-time code that lets this site reach your vehicle.</p>
<ol class="steps">
<li>
<h3>Open Ford's sign-in page</h3>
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
<h3>Sign in there and copy the link</h3>
<ol>
<li>In Ford's tab, press <span class="keys"><kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>J</kbd></span>. On a Mac, press <span class="keys"><kbd>Cmd</kbd> + <kbd>Option</kbd> + <kbd>J</kbd></span>. A panel opens.</li>
<li>At the top of the panel, choose <strong>Network</strong>. If you don't see it, it's under <strong>»</strong>. Keep the panel open.</li>
<li>Now sign in. Afterwards the page keeps loading and seems stuck. That's expected.</li>
<li>Near the end of the list, find the line with a name that starts with <span class="keys"><code>?state=</code></span> or <span class="keys"><code>?code=</code></span>. It may be red and say “(canceled)”. That's expected too.</li>
<li>Right-click that line, then choose <strong>Copy</strong> and <strong>Copy URL</strong>.</li>
</ol>
<figure>
<div class="panel" aria-hidden="true">
<p class="tabs"><span>Elements</span><span>Console</span><span class="on">Network</span><span>»</span></p>
<ul>
<li><span>authorize?redirect_uri=…</span><span>200</span></li>
<li><span>confirmed?rememberMe=…</span><span>302</span></li>
<li class="hit"><span>?state=…</span><span>(canceled)</span><span class="menu"><span>Copy</span><span class="on">Copy URL</span></span></li>
</ul>
</div>
<figcaption>An example of the panel. Yours has more lines.</figcaption>
</figure>
<p><strong>Paste it only here.</strong> Don't send it to anyone, or to an AI agent.</p>
<details>
<summary>Can't find that line?</summary>
<ul>
<li>The list only shows what happens while the panel is open. If it's empty, keep the panel open and do step 1 again in that tab: right-click the button, copy the link, and open it there.</li>
<li>If the list is long, type <code>userauthorized</code> into the <strong>Filter</strong> box above it.</li>
<li>Some browsers show the link in the panel's <strong>Console</strong> instead, in a red line with <code>${scheme}://userauthorized</code> in it. You can copy and paste that whole line.</li>
</ul>
</details>
</li>
<li>
<h3>Paste it here</h3>
<form method="post" action="/ford/finish">
${csrf}${hidden("next", next)}
<label for="link">The link you copied</label>
<textarea id="link" name="link" autocomplete="off" spellcheck="false" aria-describedby="link-help" placeholder="${scheme}://userauthorized/?…" required></textarea>
<p id="link-help" class="quiet small">It starts with <code>${scheme}://userauthorized</code>. Paste all of it.</p>
<button>Sign in</button>
</form>
</li>
</ol>
<p class="quiet"><strong>Been here before?</strong> The steps are the same every time. This browser then stays signed in for ${SESSION_S / 86_400} days.</p>
</div>
</div>`, { status, headers, lede, wide: true });
}

async function homePage(env: Env, v: Visitor, message: Html | null = null): Promise<Response> {
  const a = await v.user.account(v.secret);
  const recent = a.requests.slice(0, 10);
  return page("Settings", html`
${message}
<div class="columns settings">
<div>
<section>
<h2>Ford account</h2>
${fordSummary(a, v)}
</section>
<section>
<h2>Agents</h2>
<p>To connect one, copy this address and follow the steps for your agent:</p>
<code class="secret">${env.PUBLIC_ORIGIN}/mcp</code>
${addToAgent(env)}
<p class="quiet">This browser is signed in already, so on the page that opens you only select <strong>Connect</strong>.</p>
${a.agents.length > 0 && html`<ul class="rows">${a.agents.map((g) => html`
<li><div>${g.name}<br><span class="quiet small">${g.host}, connected ${ago(g.connectedAt)}, ${g.usedAt ? `used ${ago(g.usedAt)}` : "not used yet"}</span></div>
<form method="post" action="/agents/remove">${hidden("csrf", v.csrf)}${hidden("id", g.id)}<button class="danger">Disconnect</button></form></li>`)}</ul>`}
</section>
</div>
<div class="main">
<section>
<h2>Permissions</h2>
<p>Your agent's app has its own permission setting for each command, and that decides whether it asks you first. What you choose here applies to every agent you connect.</p>
<dl class="modes-help">
<div><dt>Allow</dt>
<dd class="quiet">Sent as soon as the app does. If the app doesn't ask you, such as in an auto mode, nothing else will, and an agent could unlock or start your vehicle by mistake.</dd></div>
<div><dt>Ask me</dt>
<dd class="quiet">This site adds a yes-or-no question each time, even if the app is set to always allow.</dd></div>
<div><dt>Off</dt>
<dd class="quiet">Refused, whatever the app allows.</dd></div>
</dl>
<details>
<summary>What “Ask me” can't promise</summary>
<p>If the app can't show the question, the agent is told to ask you in the chat. This site can't check that it really did, so it relies on the agent there. Once an app has been able to show the question, a yes in its chat no longer counts.</p>
</details>
<form method="post" action="/commands">
${hidden("csrf", v.csrf)}
${[...new Set(COMMANDS.map((c) => c.group))].map((group) => html`<fieldset>
<legend>${group}</legend>
${COMMANDS.filter((c) => c.group === group).map((c) => permission(c, a.commands[c.name]))}
</fieldset>`)}
<button>Save permissions</button>
</form>
</section>
${recent.length > 0 && html`<section>
<h2>Recent commands</h2>
<ul class="rows">${recent.map((r) => html`<li><div>${findCommand(r.tool)?.title}<br><span class="quiet small">${r.agentName}, ${ago(r.createdAt)}${APPROVAL_WORDS[r.approval]}${r.detail && `: ${r.detail}`}</span></div><span>${STATE_WORDS[r.state]}</span></li>`)}</ul>
</section>`}
</div>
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
</section>
</div>`, { lede: "Connect your agents, and choose what they may do with your vehicle.", wide: true });
}

/** One command with a choice of its modes, as radio buttons that look like a switch. */
const permission = (c: CommandTool, now: Mode): Html => html`<div class="choice">
<div><span id="${c.name}">${c.title}</span>${c.sensitive && html` <span class="pill warn">Sensitive</span>`}${WARNINGS[c.name] && html`<br><span class="quiet small" id="${c.name}-note">${WARNINGS[c.name]}</span>`}</div>
<div class="modes" role="radiogroup" aria-labelledby="${c.name}"${WARNINGS[c.name] && html` aria-describedby="${c.name}-note"`}>${MODES.map((m) => html`<label><input type="radio" name="${c.name}" value="${m}"${m === now && html` checked`}>${MODE_WORDS[m]}</label>`)}</div>
</div>`;

const MODE_WORDS: Record<Mode, string> = { allow: "Allow", ask: "Ask me", off: "Off" };

const STATE_WORDS: Record<CommandRequest["state"], string> = {
  waiting: "Waiting for your answer", waiting_in_chat: "Waiting for your answer", declined: "Declined", expired: "Not answered", running: "Running", done: "Done", sent: "Sent", failed: "Failed", unknown: "Result unknown",
};

const APPROVAL_WORDS: Record<CommandRequest["approval"], string> = { "": "", popup: ", approved in the popup", chat: ", approved in the chat, says the agent" };

function fordSummary(a: Account, v: Visitor): Html {
  if (a.ford === "none") return html`<p>Not connected.</p><a class="button" href="/ford">Sign in with Ford</a>`;
  return html`<p>${a.ford === "connected" ? html`<span class="pill good">Connected</span>` : html`<span class="pill bad">Ford ended the session</span>`} ${findRegion(a.fordRegion)?.label ?? a.fordRegion}</p>
<div class="actions"><a class="button plain" href="/ford">Sign in with Ford again</a>
<form method="post" action="/ford/disconnect">${hidden("csrf", v.csrf)}<button class="danger">Disconnect Ford</button></form></div>`;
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
      await user.setCommands(secret, Object.fromEntries(COMMANDS.map((c) => [c.name, field(form, c.name)])));
      return redirect("/?saved");
    case "/agents/remove":
      // Listing the grants of an agent that never was would use up the free plan's KV lists.
      if (await user.removeAgent(secret, field(form, "id"))) await revokeGrants(env, v.userId, field(form, "id"));
      return redirect("/");
    case "/ford/disconnect":
      await user.fordDisconnect(secret);
      return redirect("/");
    case "/delete":
      if (field(form, "sure") !== "yes") return homePage(env, v, error("Tick the box to delete your data."));
      await deleteUser(env, v.userId, user);
      return page("Your data is deleted", html`<p>Every agent is disconnected and the saved Ford sign-in is gone.</p>`, { headers: setCookie(SESSION_COOKIE, "", 0) });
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
    const { ford, commands } = await v.user.account(v.secret);
    if (ford === "none") return redirect(`/ford?next=${encodeURIComponent(url.pathname + url.search)}`);
    const wait = await takeLimits(env, LIMITS.consent(v.userId));
    if (wait > 0) return messagePage("Too many agents at once", waitText(wait), 429, retryAfter(wait));
    const auth = await env.OAUTH_PROVIDER.parseAuthRequest(request);
    const about = await env.OAUTH_PROVIDER.describeConsent(auth);
    const target = new URL(about.redirectUri).origin;
    if (!isPlainOrigin(target)) return messagePage("This app can't connect", "It wants its answer at an address that this site doesn't accept.", 400);
    const consent = await env.OAUTH_PROVIDER.beginConsent(auth);
    const name = clientName(about.clientName);
    return page(`Connect ${name}`, html`
<p>${about.clientDomain ? html`Published by <strong>${about.clientDomain}</strong>.` : "This app chose its own name, so it isn't verified."} Access goes to <strong>${about.redirectHost}</strong>.</p>
${about.redirectIsLoopback && html`<section class="notice"><p>That is an app on your own computer. Continue only if you just started connecting it.</p></section>`}
<section>
<h2>It will be able to</h2>
<ul>
<li>See your vehicles, with their VINs, state and location</li>
${commandLines(commands)}
</ul>
<p class="quiet">It never sees your Ford sign-in. You can disconnect it, or turn commands off, at any time in this site's settings.</p>
</section>
<form method="post" action="/authorize">
${hidden("csrf", v.csrf)}${hidden("handle", consent.handle)}
<div class="actions wide"><button name="answer" value="deny" class="plain">Don't connect</button><button name="answer" value="approve">Connect</button></div>
</form>`, { heading: `Let ${name} use your Ford?`, headers: consent.headers, formTarget: target });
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
    const { id: agentId, key: agentKey } = await v.user.addAgent(v.secret, about.clientId, clientName(about.clientName), about.redirectHost, !shared);
    const props: AgentProps = { userId: v.userId, agentId, agentKey };
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request, userId: v.userId, metadata: { agentId }, scope: [SCOPE], props, revokeExistingGrants: !shared,
    });
    return redirect(redirectTo, approved.headers);
  } catch (e) {
    return consentProblem(e);
  }
}

/**
 * Whether an origin can go into the Content-Security-Policy as it is. A registered host can hold `;` or `*`, which would
 * change the policy. An app's own scheme has the origin "null", which allows nothing.
 */
const isPlainOrigin = (origin: string): boolean => origin === "null" || /^https?:\/\/([a-z0-9.-]+|\[[0-9a-f:]+\])(:\d+)?$/.test(origin);

/** What a new agent may do at once, because the choices apply to all of a user's agents. */
function commandLines(commands: Modes): Html {
  const titles = (mode: Mode): string => COMMANDS.filter((c) => commands[c.name] === mode).map((c) => c.title.toLowerCase()).join(", ");
  const [ask, allow] = [titles("ask"), titles("allow")];
  if (!ask && !allow) return html`<li>Use no commands, because they are all off. You can allow them later in the settings.</li>`;
  return html`${allow && html`<li><strong>Send these commands:</strong> ${allow}. Its own permission setting decides whether it asks you first. This site doesn't ask</li>`}${ask && html`<li>Send these after you say yes in its app, or to the agent in the chat if the app can't ask: ${ask}</li>`}`;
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
