# FordPass MCP server

An [MCP](https://modelcontextprotocol.io) server that lets an AI agent read your Ford's status through your own FordPass account. It can also lock, unlock, remote start and so on. Your agent's app decides when to ask you first, by its own permission setting for each tool. You can also have this server ask, or turn a command off.

It is written in TypeScript, runs on Cloudflare Workers' free plan, and is open to anyone. People add `https://fordpass.dorne.dev/mcp` to their AI agent and sign in with their FordPass account. There is no other account or password.

> [!WARNING]
> **Whoever runs this holds access that can unlock and start other people's vehicles.** Anyone with a FordPass account can sign in, so expect strangers among them. The site tells them this before they do.
>
> **It uses Ford's private app API.** Ford can block it, or lock an account that uses it, which would lock its owner out of the FordPass app too.
>
> **It has only been tested against a mock of Ford's servers.** Nobody has checked whether Ford accepts requests from Cloudflare, or whether its answer names the user in the way this server expects (see [Who is who](#who-is-who)). Try your own account first.

## Deploy

Cloudflare builds and deploys this from GitHub, so you don't need anything on your own computer. The menus were checked against Cloudflare's docs on December 23, 2026, but nobody has run these steps yet.

Before you start:

- Use the Cloudflare account that has the `dorne.dev` zone and the `fordpass-mcp-oauth` KV namespace. `wrangler.jsonc` refers to that namespace by its ID, which isn't secret.
- `fordpass.dorne.dev` must not have a CNAME record yet. Look under **dorne.dev > DNS > Records**, and delete it if it is there and unused. The deploy creates the DNS record and the certificate.

### 1. Connect the repository

1. In the Cloudflare dashboard, open **Workers & Pages** and select **Create application**, then **GitHub**.
2. If GitHub asks, install the **Cloudflare Workers & Pages** app. Choose **Only select repositories** and pick `fordpass-mcp`.
3. Select the `fordpass-mcp` repository and enter:

   | Setting | Value |
   |---|---|
   | Project name | `fordpass-mcp`, the same as `name` in `wrangler.jsonc` |
   | Production branch | `main` |
   | Build command | Leave empty |
   | Deploy command | `npx wrangler deploy` |
   | Root directory | Leave as it is, the top of the repository |
   | API token | Let Cloudflare create one |

4. Turn off builds for other branches if the page offers it.
5. Select **Save and Deploy** and wait for the build to finish.

The site is now live, but it answers every request with "This server is not set up yet." (status 503) until it has its secret.

### 2. Add the secret

There is one, `TOKEN_KEY`, which encrypts Ford's tokens. Make it in a password manager: 64 random letters and digits. The server refuses anything under 32 characters. Keep it there, because Cloudflare never shows a secret again, and if you lose or change it, everyone has to sign in with Ford again. Don't paste it into a chat or commit it.

1. Open the `fordpass-mcp` Worker, then **Settings > Variables and Secrets > Add**. Don't use **Build variables and secrets**: the running Worker can't see those.
2. Choose the type **Secret**, enter `TOKEN_KEY` as the name, and paste the value.
3. Select **Deploy**. Later deploys keep the secret.

### 3. Limit what starts a deploy

Under **Settings > Build**:

- **Branch control:** the production branch is `main`, and **Enable Preview Builds** is off.
- **Build watch paths:** leave them as they are, so that any change counts.

From then on, every merge to `main` is deployed.

### 4. Check it

1. Open `https://fordpass.dorne.dev`. A certificate error in the first few minutes usually means that the certificate is still being issued.
2. Add the MCP to your agent as described under [Use](#use), on a computer.
3. Ask your agent for the vehicle's status, and check it before you use any command.
4. If you can, sign in from a second browser with a different FordPass account, and check that its settings page doesn't show your agent.

If signing in or reading the status fails, stop. Trying again and again could get the Ford account locked.

### If something goes wrong

- **The build fails:** read its log in the Worker's **Deployments** tab, under **View build history**.
- **"This server is not set up yet." doesn't go away:** `TOKEN_KEY` is missing or too short. The Worker's logs say so.
- **A merge doesn't start a build:** check the production branch and the build watch paths.
- **A release is bad:** roll back to the previous version under **Deployments**. This doesn't undo changes to stored data, such as commands that were set to **Allow**. The versions that still had account keys can't read the accounts of later ones.
- **You have to stop it now:** remove `fordpass.dorne.dev` under **Settings > Domains & Routes**. The next deploy would add it back, so disconnect the repository under **Settings > Build** too. There is no way to remove just one person.

To use another domain, change `routes` and `PUBLIC_ORIGIN` in `wrangler.jsonc`. For another Cloudflare account, create a KV namespace there and put its ID in `kv_namespaces`.

The free plan includes 3,000 build minutes a month, one build at a time.

Cloudflare's docs: [builds](https://developers.cloudflare.com/workers/ci-cd/builds/), [build settings](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/), [secrets](https://developers.cloudflare.com/workers/configuration/secrets/), [custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).

## Use

1. Add the address to your agent. For Claude Code:

   ```sh
   claude mcp add --transport http fordpass https://fordpass.dorne.dev/mcp
   ```

2. The agent opens a page in your browser with three steps:
   1. Open Ford's sign-in page from there. It opens in a new tab. Don't sign in yet.
   2. In Ford's tab, open the browser's developer tools (Ctrl+Shift+J, or Cmd+Option+J on a Mac), choose **Network**, then sign in. The page seems stuck afterwards. Near the end of the list is a line with a name that starts with `?state=` or `?code=`. Right-click it and choose **Copy > Copy URL**.
   3. Paste it on the first page and select **Sign in**.

   This takes a computer, because a phone's browser can't show that link. The steps are for Chrome and Edge. They were checked in Chrome 159 with a stand-in for Ford's page, not with the real one. A whole Console line with the link in it ("Failed to launch 'fordapp://userauthorized/...'") can be pasted too, but Chrome 159 no longer shows the link there.
3. Approve the agent on the page that follows.

That's all. In a new account, commands work at once, and your app's own permission setting for each tool decides whether it asks you first. In Claude, "Needs approval" asks each time and "Always allow" doesn't. The server marks only `unlock_vehicle` and `remote_start` as sensitive (`destructiveHint: true`), and the tools that only read as read-only (`readOnlyHint: true`). An app can go by these hints when it decides whether to ask, but nothing makes it. **The server can't see or check what your app does: if the app doesn't ask, such as in an auto mode, nothing does.**

If you want a limit that holds for every agent, whatever its app is set to, you can change a command on the settings page, `https://fordpass.dorne.dev`:

- **Allow:** the server sends it as soon as the app does. In a new account, every command starts with this.
- **Ask me:** the server adds its own question, even if the app is set to always allow. Your agent's app shows you a question with two buttons each time, and the command is sent only if you accept. In Claude's phone app they are **Accept** and **Decline**. If the app can't show one, the agent is told to ask you in the chat, and the server relies on it to really do so.
- **Off:** agents can't use it.

If you open `https://fordpass.dorne.dev/mcp` in a browser, you get to the same sign-in page, or to the settings if you are signed in.

A browser stays signed in for 30 days, so another agent in the same browser only needs step 3. After that, signing in takes the same steps again. In another browser, sign in with the same FordPass account and you reach the same settings, agents and commands. Approving a command doesn't need the website.

### Apps that can ask you

This is only about commands you set to "Ask me". The app itself shows the question if it supports MCP 2026-07-28 with form elicitation. [Claude's docs](https://claude.com/docs/connectors/building/elicitation) say that Claude does in chat on the web, desktop and mobile, and in Claude Code. They say it doesn't in Cowork or in runs that nobody watches. The question has no fields to fill in, only the app's two buttons. MCP's schema allows that, but neither MCP's nor Claude's docs say how an app shows it. It has been tested with the official MCP client, and Claude's phone app has shown it with **Accept** and **Decline**.

**Some apps handle a question without fields badly.** OpenCode has [a reported bug](https://github.com/anomalyco/opencode/issues/63463) where it accepts one by itself and never shows it, so "Ask me" would not protect you there. The server can't tell that from a real yes. Before you rely on "Ask me" in an app, set `lock_vehicle` to it, ask for the doors to be locked, and check that the question appears.

In any other app, the agent has to ask you in the chat. Its first call sends nothing. The server answers with the question, which names the command and the vehicle, and a confirmation code, and tells the agent to call again with the code only after you say yes. **The server can't see the chat, so it relies on the agent to really ask you.** An agent that ignores this, or runs with nobody there, could confirm the command itself. If that is too much trust for a command, turn it off, or use an app that shows the question.

Once your agent's app has told the server that it can show the question, a yes in the chat no longer counts for that connection. Where the same connection can't show it, perhaps in another kind of chat, commands set to "Ask me" are refused. Connecting the agent again starts over.

The settings page shows for each recent command whether you approved it in the popup or, by the agent's word, in the chat.

If an app where the agent asks in the chat says that it doesn't know `confirmation_code`, it still has an old list of tools. Reconnect it.

### Accounts from before

Commands used to be off until you turned them on, and **Ask me** was the careful way to do that. The first time an account is used after the update, each command that was set to **Ask me** changes to **Allow**. Commands that were off stay off, so turn on the ones you want. This happens once. What you choose after that stays.

Agents stay connected through this, and the change applies to their next call. An app that keeps an old list of tools doesn't see which commands are sensitive until it loads the list again. If it still treats all of them alike, start a new session or reconnect it.

Earlier versions had an account key. Those accounts can't be matched to a Ford user, so they are not carried over. After the update, an agent that was connected to one gets "unauthorized" the next time it is used, and that erases the old account, with its Ford tokens, settings and history. Connect the agent again and sign in with Ford. The Ford account and the vehicle aren't affected. The data of an old account that nothing ever contacts again stays, with its Ford tokens encrypted.

## Tools

| Tool | What it does |
|---|---|
| `sign_in_status` | Whether Ford is connected, and where to connect it |
| `list_vehicles` | Vehicles on the account |
| `vehicle_status` | Latest reported state. It doesn't wake the vehicle |
| `command_status` | What became of a command, if the vehicle took over 20 seconds to answer |
| `lock_vehicle`, `unlock_vehicle` | Doors |
| `remote_start`, `cancel_remote_start` | Remote start |
| `horn_and_lights` | Horn and lights for about 3 seconds |
| `refresh_vehicle` | Wakes the vehicle for fresh data |
| `charge_start`, `charge_pause`, `charge_cancel` | EV charging |

Everything from `lock_vehicle` down is a command.

## How it stays safe

- **The app's permission setting.** By default it is the only thing between an agent and a command, so check what your app does before you rely on it. This server only limits how many commands are sent.
- **"Ask me", in the app.** For a command set to "Ask me", the server answers the call with a question, which the agent's app shows. The command is sent only when the app calls again and says that you accepted, within 5 minutes, from the same agent and for the same command and vehicle. It works once. The model can't accept for you, because it only fills in the tool's arguments, and none of them approves anything.
- **"Ask me", in the chat.** In an app that can't show the question, the agent asks instead. The first call never sends. It returns a random code that works once, within 5 minutes, for the same user, agent connection, command and vehicle. The code proves that there was a first call, not that you were asked: the model has the code, so here the server relies on the agent. Once an app has said that it can show the question, that agent connection gets no code and can't use an older one.
- **Turning a command off** declines the requests for it that are still waiting, and disconnecting Ford declines all of them. Turning it on again doesn't bring them back.
- **The app's limit.** The answer comes through the agent's app, so the server has to trust that the app really asked you. A dishonest or faulty app could accept without asking. Connect only apps you trust, and turn off commands that no agent should ever use.
- **Browsers.** An agent that controls your signed-in browser can do whatever you can. So can anyone who can sign in to your FordPass account, and people who share one share the account here.
- **Ford's tokens** are encrypted with AES-256-GCM, with a separate key for each user, and are sent only to Ford and its vehicle service, Autonomic. Whoever runs the server has `TOKEN_KEY` and could decrypt them.
- **Each user** has a separate Durable Object. An agent's token leads to one user's object only.
- **Disconnecting** an agent takes effect at once, and so does deleting an account. "Sign out in every browser" on the settings page ends all sessions.
- **Each command is sent once.** If no answer comes back, the result is reported as unknown.
- **Text from Ford** is reduced to known words, numbers and short labels marked as untrusted.

What is stored besides the tokens: vehicle names and VINs, connected agents, and each user's last 50 commands. Vehicle status, including location, isn't stored. These other data aren't encrypted by this server.

### Who is who

An account belongs to a user id in Ford's directory. The server gets it from Ford's login service, in the answer to the login code, and uses nothing that was typed or pasted. The pasted link only carries the code. It works only in the browser that started the sign-in, which holds the PKCE verifier and `state` in an encrypted cookie, and the server sends each code to Ford once.

The id is the `oid` of the ID token, or `sub` when `oid` holds no id. Microsoft documents both for the sign-in service that Ford uses, but nobody has seen Ford's real answer yet. If it has no such id, was meant for another app, or has expired, nobody is signed in and nothing is stored. The page then says "Ford didn't say clearly who signed in", with the reason. Don't try again in that case: the code in `src/ford/auth.ts` has to change first.

## Limits

| What | Limit |
|---|---|
| Reading vehicle data | 30 an hour per user |
| Commands, sent or asked about | 20 an hour per user, 5 waiting for an answer at a time |
| `refresh_vehicle` | 24 a day per vehicle |
| Ford sign-ins | 20 an hour and 50 a day per network, 300 a day in total, 10 an hour per Ford account |
| New agent registrations | 20 an hour and 50 a day per network, 200 a day in total |
| Pages that ask whether to connect an agent | 20 an hour and 40 a day per user, 200 a day in total |
| Token requests | 300 in 10 minutes and 600 a day per network, 40 a day per connected agent |
| Token requests that aren't from a connected agent | 2,000 a day in total |

A network is one IPv4 address, or one IPv6 /64. Past a limit, the server answers with status 429 and says when to try again. The numbers are in `src/limits.ts`.

Someone with many addresses could use up a day's Ford sign-ins, registrations or token requests for unknown agents, so that nobody can sign in or connect a new agent that day. Agents already connected keep working, because their token requests don't count toward that total. A request that is refused for its limit is not counted and writes nothing.

Requests are also limited in size: 64 KB for `/mcp` and the website's forms, and 16 KB for registrations and token requests. Anything longer gets status 413.

The free plan also allows only 1,000 KV writes a day in total. Connecting an agent takes a few, and one that is in use all day takes about 12 to renew its access, so expect trouble at about 80 such agents. The paid plan has no daily limit. The free plan's limit of 10 ms of CPU time a request hasn't been checked on Cloudflare.

The server speaks MCP versions 2025-03-26 to 2025-11-25 and 2026-07-28. Only the last one lets it have the app ask the user something.

## Test

You need Node 24 or newer. Run `npm ci` first.

```sh
npm run check    # types
npm test         # unit tests
npm run e2e      # the whole flow in `wrangler dev`, with a mock Ford
npm run dry-run  # builds what would be deployed
```

None of them contacts Ford or needs a Cloudflare account.

## Files

| File | Role |
|---|---|
| `src/index.ts`, `src/env.ts` | Entry point, OAuth setup, settings check |
| `src/mcp.ts`, `src/tools.ts` | MCP protocol and tool list |
| `src/user.ts` | One user's account, agents, command requests and tokens |
| `src/limits.ts`, `src/body.ts` | Rate and size limits for what anyone can reach |
| `src/signin.ts` | Signing in with Ford, up to knowing who it is |
| `src/web.ts`, `src/html.ts` | The website |
| `src/ford/` | Ford's sign-in and vehicle API |

## License

Apache-2.0. The protocol details come from [ha-fordpass](https://github.com/marq24/ha-fordpass), copyright 2025 Matthias Marquardt. See [LICENSE](LICENSE) and [NOTICE](NOTICE). This project isn't affiliated with Ford.
