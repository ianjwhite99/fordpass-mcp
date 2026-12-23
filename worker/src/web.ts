/** The website: joining, connecting Ford, consent for agents, approvals, settings and the owner's page. */
import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { sha256 } from "./crypto";
import { type AgentProps, type Env, registry, userStub } from "./env";
import { findRegion, REGIONS } from "./ford/regions";
import { Html, html, page, redirect, STYLE } from "./html";
import { COMMANDS, findCommand, WARNINGS } from "./tools";
import type { Account, CommandRequest, User } from "./user";

export const SCOPE = "vehicle";
const SESSION_COOKIE = "__Host-fp_session";
const ADMIN_COOKIE = "__Host-fp_admin";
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

const setCookie = (name: string, value: string, maxAgeS: number): Headers =>
  new Headers({ "Set-Cookie": `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}` });

const csrfOf = (secret: string): Promise<string> => sha256(`csrf/${secret}`);
const hidden = (name: string, value: string): Html => html`<input type="hidden" name="${name}" value="${value}">`;
const error = (text: string | null): Html | null => (text ? html`<p class="error" role="alert">${text}</p>` : null);

/** Where to go on after signing in: only to pages that an agent or a link sends people to. */
const safeNext = (next: string): string => (/^\/(authorize\?|requests\/[\w-]+$)/.test(next) ? next : "/");

function ago(at: number): string {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - at);
  if (s < 60) return "just now";
  for (const [size, name] of [[86_400, "day"], [3600, "hour"], [60, "minute"]] as const) {
    const n = Math.floor(s / size);
    if (n > 0) return `${n} ${name}${n === 1 ? "" : "s"} ago`;
  }
  return "";
}

const messagePage = (title: string, text: string, status: number): Response =>
  page(title, html`<h1>${title}</h1><p>${text}</p><p><a class="button plain" href="/">Go to the start page</a></p>`, { status });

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
  if (Number(request.headers.get("Content-Length") ?? Infinity) > MAX_FORM) return new Response(null, { status: 413 });
  const form: Form = new Map();
  for (const [name, value] of new URLSearchParams(await request.text())) form.set(name, [...(form.get(name) ?? []), value]);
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
  if (path === "/admin") return adminPage(request, env);
  const requestId = /^\/requests\/([\w-]+)$/.exec(path)?.[1];
  if (path !== "/" && path !== "/ford" && path !== "/authorize" && !requestId) return messagePage("Page not found", "There is nothing at this address.", 404);
  const v = await visitor(request, env);
  if (!v) return welcomePage(path === "/" ? "/" : safeNext(path + url.search));
  if (path === "/ford") return fordPage(v, safeNext(url.searchParams.get("next") ?? ""));
  if (path === "/authorize") return consentPage(request, url, env, v);
  if (requestId) return requestPage(v, requestId);
  return homePage(env, v);
}

function welcomePage(next: string, problem: string | null = null, status = 200): Response {
  const why = next.startsWith("/authorize") ? "An AI agent wants to connect to your Ford. Sign in first."
    : next.startsWith("/requests") ? "An AI agent wants your approval. Sign in to see what for."
    : "Let an AI agent check your Ford, and ask you before it does anything to it. You need an invite.";
  return page("Sign in", html`
<h1>Your Ford, through your AI agent</h1>
<p>${why}</p>
${error(problem)}
<section>
<h2>Sign in</h2>
<form method="post" action="/login">
${hidden("next", next)}
<label for="key">Account key</label>
<input id="key" name="key" type="password" autocomplete="current-password" required>
<button>Sign in</button>
</form>
</section>
<section>
<h2>New here?</h2>
<form method="post" action="/join">
${hidden("next", next)}
<label for="code">Invite code</label>
<input id="code" name="code" type="text" autocomplete="off" spellcheck="false" required>
<button class="plain">Use invite</button>
</form>
</section>`, { status });
}

function keyPage(key: string, next: string, headers?: Headers): Response {
  return page("Your account key", html`
<h1>Save your account key</h1>
<p>It is the only way to sign in from another browser, and it is shown only now. Keep it in your password manager, and never give it to an AI agent: whoever has it can approve commands.</p>
<section>
<code class="secret">${key}</code>
<a class="button" href="${next === "/" ? "/ford" : next}">I saved it, continue</a>
</section>`, headers ? { headers } : {});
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
<form method="post" action="/new-key">${hidden("csrf", v.csrf)}<button class="plain">Replace account key</button></form>
</div>
<details>
<summary>Delete my data</summary>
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
  if (a.ford === "none") return html`<p>Not connected.</p><a class="button" href="/ford">Connect Ford</a>`;
  return html`<p>${a.ford === "connected" ? html`<span class="good">Connected</span>` : html`<span class="bad">Ford ended the session</span>`} (${findRegion(a.fordRegion)?.label ?? a.fordRegion})</p>
<div class="actions"><a class="button plain" href="/ford">Connect again</a>
<form method="post" action="/ford/disconnect">${hidden("csrf", v.csrf)}<button class="danger">Disconnect Ford</button></form></div>`;
}

async function fordPage(v: Visitor, next: string, problem: string | null = null): Promise<Response> {
  const pending = await v.user.fordPending(v.secret);
  const region = findRegion(pending?.region ?? "");
  const start = html`
<form method="post" action="/ford/start">
${hidden("csrf", v.csrf)}${hidden("next", next)}
<label for="region">Where is your FordPass account registered?</label>
<select id="region" name="region">${REGIONS.map((r) => html`<option value="${r.key}"${r.key === (region?.key ?? "usa") && html` selected`}>${r.label}</option>`)}</select>
<button${pending !== null && html` class="plain"`}>${pending ? "Get a new link" : "Continue"}</button>
</form>`;
  const steps = pending && region && html`
<section>
<h2>Sign in on Ford's site</h2>
<ol>
<li>On a computer, open a new tab, press F12 to open the developer tools, and choose <strong>Network</strong>.</li>
<li>Right-click <a href="${pending.url}" target="_blank" rel="noreferrer noopener">Ford's sign-in page</a>, copy the link, and open it in that tab.</li>
<li>Sign in. The page then keeps spinning, which is expected.</li>
<li>The last request in the list starts with <code>${region.scheme}://userauthorized/</code>. Right-click it, copy its whole URL, and paste it here.</li>
</ol>
<form method="post" action="/ford/finish">
${hidden("csrf", v.csrf)}${hidden("next", next)}
<label for="link">The link you copied</label>
<textarea id="link" name="link" autocomplete="off" spellcheck="false" placeholder="${region.scheme}://userauthorized/?state=…&code=…" required></textarea>
<button>Connect Ford</button>
</form>
</section>`;
  return page("Connect Ford", html`
<h1>Connect your Ford account</h1>
<p>You sign in on Ford's own page, so this site never sees your password. It keeps the access Ford gives it encrypted, and never shows it to an agent.</p>
${error(problem)}
${steps}
${pending ? html`<section>${start}</section>` : html`<section class="notice"><h2>Before you start</h2>
<p>This uses Ford's private app API. Ford may block it, or lock a FordPass account that uses it, which would lock you out of the FordPass app too. A second FordPass account that shares the vehicle is safer.</p></section>
<section>${start}</section>`}`, { status: problem ? 400 : 200 });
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
  if (path === "/login" || path === "/join") return signIn(request, env, form, path === "/join");
  if (path.startsWith("/admin")) return adminPost(request, path, env, form);
  const v = await visitor(request, env);
  if (!v || field(form, "csrf") !== v.csrf) return messagePage("You were signed out", "Sign in and try again. Nothing was changed.", 403);
  const { user, secret } = v;
  const next = safeNext(field(form, "next"));
  const fordUrl = next === "/" ? "/ford" : `/ford?next=${encodeURIComponent(next)}`;
  switch (path) {
    case "/authorize": return consentAnswer(request, env, v, form);
    case "/logout":
      await user.logout(secret);
      return redirect("/", setCookie(SESSION_COOKIE, "", 0));
    case "/new-key": return keyPage(await user.newKey(secret), "/");
    case "/commands":
      await user.setCommands(secret, form.get("command") ?? []);
      return redirect("/");
    case "/agents/remove":
      await user.removeAgent(secret, field(form, "id"));
      await revokeGrants(env, v.userId, field(form, "id"));
      return redirect("/");
    case "/ford/start": {
      const problem = await user.fordStart(secret, field(form, "region"));
      return problem ? fordPage(v, next, problem) : redirect(fordUrl);
    }
    case "/ford/finish": {
      const problem = await user.fordFinish(secret, field(form, "link"));
      return problem ? fordPage(v, next, problem) : redirect(next);
    }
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

const ipOf = (request: Request): string => request.headers.get("CF-Connecting-IP") ?? "local";

async function signIn(request: Request, env: Env, form: Form, join: boolean): Promise<Response> {
  const next = safeNext(field(form, "next"));
  if (!(await registry(env).allow(`login/${ipOf(request)}`, 20, 900))) return welcomePage(next, "Too many tries. Wait 15 minutes.", 429);
  if (join) {
    const id = env.USER.newUniqueId();
    if (!(await registry(env).redeem(field(form, "code").trim(), id.toString()))) {
      return welcomePage(next, "That invite code is wrong, used up or expired.", 403);
    }
    const key = await env.USER.get(id).create();
    return keyPage(key, next, (await openSession(env, key))!);
  }
  const headers = await openSession(env, field(form, "key").trim());
  return headers ? redirect(next, headers) : welcomePage(next, "That account key is wrong.", 403);
}

/** The session cookie for an account key, or null when the key is wrong. */
async function openSession(env: Env, key: string): Promise<Headers | null> {
  const [, userId = "", keySecret = ""] = /^fpk_([0-9a-f]{64})_([\w-]{43})$/.exec(key) ?? [];
  const secret = await userStub(env, userId)?.login(keySecret);
  return secret ? setCookie(SESSION_COOKIE, `${userId}.${secret}`, 30 * 86_400) : null;
}

// ---- Consent for an agent

async function consentPage(request: Request, url: URL, env: Env, v: Visitor): Promise<Response> {
  try {
    const auth = await env.OAUTH_PROVIDER.parseAuthRequest(request);
    if ((await v.user.account(v.secret)).ford === "none") return redirect(`/ford?next=${encodeURIComponent(url.pathname + url.search)}`);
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
  if (e instanceof AuthorizationError && e.redirectTo) return redirect(e.redirectTo);
  if (e instanceof AuthorizationError) return messagePage("This app can't connect", `${e.description} Start again from the app.`, 400);
  if (e instanceof CimdFetchError) return messagePage("This app can't connect", "Its identity could not be checked. Try again later.", 400);
  throw e;
}

/** Ends the OAuth grants of one agent, or of all of them. Their access already ended in the user's object. */
async function revokeGrants(env: Env, userId: string, agentId?: string): Promise<void> {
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
  await registry(env).removeMember(userId);
  await revokeGrants(env, userId);
}

// ---- The owner's page

async function adminPage(request: Request, env: Env, extra: Html | null = null): Promise<Response> {
  const secret = cookie(request, ADMIN_COOKIE);
  if (!secret || !(await registry(env).isAdmin(secret))) return adminLoginPage();
  const csrf = hidden("csrf", await csrfOf(secret));
  const { invites, members } = await registry(env).overview();
  return page("Invites", html`
<h1>Invites and members</h1>
${extra}
<section>
<h2>Invite someone</h2>
<form method="post" action="/admin/invite">${csrf}
<label for="note">Who is it for? Only you see this.</label>
<input id="note" name="note" type="text" maxlength="80" autocomplete="off" required>
<button>Create invite code</button></form>
</section>
<section>
<h2>Open invites</h2>
${invites.length === 0 ? html`<p class="quiet">None.</p>` : html`<ul class="rows">${invites.map((i) => html`<li><div>${i.note}<br><span class="quiet small">expires in ${Math.max(1, Math.ceil((i.expiresAt - Date.now() / 1000) / 86_400))} days</span></div>
<form method="post" action="/admin/cancel">${csrf}${hidden("id", i.id)}<button class="danger">Cancel</button></form></li>`)}</ul>`}
</section>
<section>
<h2>Members</h2>
${members.length === 0 ? html`<p class="quiet">Nobody has joined yet.</p>` : html`<ul class="rows">${members.map((m) => html`<li><div>${m.note}<br><span class="quiet small">joined ${ago(m.joinedAt)}</span></div>
<form method="post" action="/admin/remove">${csrf}${hidden("id", m.userId)}<button class="danger">Remove and delete data</button></form></li>`)}</ul>`}
</section>
<form method="post" action="/admin/logout">${csrf}<button class="plain">Sign out</button></form>`);
}

const adminLoginPage = (problem: string | null = null, status = 200): Response => page("Owner", html`
<h1>Owner sign-in</h1>
${error(problem)}
<section><form method="post" action="/admin/login">
<label for="key">Admin key</label>
<input id="key" name="key" type="password" autocomplete="current-password" required>
<button>Sign in</button></form></section>`, { status });

async function adminPost(request: Request, path: string, env: Env, form: Form): Promise<Response> {
  const admin = registry(env);
  if (path === "/admin/login") {
    if (!(await admin.allow(`admin/${ipOf(request)}`, 10, 900))) return adminLoginPage("Too many tries. Wait 15 minutes.", 429);
    const session = await admin.adminLogin(field(form, "key"));
    return session ? redirect("/admin", setCookie(ADMIN_COOKIE, session, 12 * 3600)) : adminLoginPage("That key is wrong.", 403);
  }
  const secret = cookie(request, ADMIN_COOKIE);
  if (!secret || !(await admin.isAdmin(secret)) || field(form, "csrf") !== (await csrfOf(secret))) return adminLoginPage("Sign in again. Nothing was changed.", 403);
  switch (path) {
    case "/admin/invite": {
      const note = field(form, "note").trim().slice(0, 80) || "No name";
      const code = await admin.createInvite(note);
      return adminPage(request, env, html`<section class="notice"><h2>Invite code for ${note}</h2>
<p>It works once, for 7 days, at ${env.PUBLIC_ORIGIN}. It is shown only now.</p><code class="secret">${code}</code></section>`);
    }
    case "/admin/cancel":
      await admin.cancelInvite(field(form, "id"));
      return redirect("/admin");
    case "/admin/remove": {
      const user = userStub(env, field(form, "id"));
      if (user) await deleteUser(env, field(form, "id"), user);
      return redirect("/admin");
    }
    case "/admin/logout":
      await admin.adminLogout(secret);
      return redirect("/admin", setCookie(ADMIN_COOKIE, "", 0));
  }
  return messagePage("Page not found", "There is nothing at this address.", 404);
}
