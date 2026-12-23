# FordPass MCP server

An [MCP](https://modelcontextprotocol.io) server that lets an AI agent read your Ford's status through your own FordPass account. It can also lock, unlock, remote start and so on, but only the commands you allow, and only after you approve each one.

It is written in TypeScript, runs on Cloudflare Workers' free plan, and is open to anyone. People create an account and connect their own Ford account at `https://fordpass.dorne.dev`, and their AI agents connect to `https://fordpass.dorne.dev/mcp`.

> [!WARNING]
> **Whoever runs this holds access that can unlock and start other people's vehicles.** Anyone can sign up, so expect strangers among them. The site tells them this before they connect Ford.
>
> **It uses Ford's private app API.** Ford can block it, or lock an account that uses it, which would lock its owner out of the FordPass app too.
>
> **It has only been tested against a mock of Ford's servers.** Nobody has checked whether Ford accepts requests from Cloudflare. Try your own account first.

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

There is one, `TOKEN_KEY`, which encrypts Ford's tokens. Make it in a password manager: 64 random letters and digits. The server refuses anything under 32 characters. Keep it there, because Cloudflare never shows a secret again, and if you lose or change it, everyone has to connect Ford again. Don't paste it into a chat or commit it.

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
2. Select **Create account**, and go on as described under [Use](#use). Connect Ford from a computer.
3. Ask your agent for the vehicle's status, and check it before you turn on any command.

If connecting Ford or reading the status fails, stop. Trying again and again could get the Ford account locked.

### If something goes wrong

- **The build fails:** read its log in the Worker's **Deployments** tab, under **View build history**.
- **"This server is not set up yet." doesn't go away:** `TOKEN_KEY` is missing or too short. The Worker's logs say so.
- **A merge doesn't start a build:** check the production branch and the build watch paths.
- **A release is bad:** roll back to the previous version under **Deployments**. This doesn't undo changes to stored data.
- **You have to stop it now:** remove `fordpass.dorne.dev` under **Settings > Domains & Routes**. The next deploy would add it back, so disconnect the repository under **Settings > Build** too. There is no way to remove just one person.

To use another domain, change `routes` and `PUBLIC_ORIGIN` in `wrangler.jsonc`. For another Cloudflare account, create a KV namespace there and put its ID in `kv_namespaces`.

The free plan includes 3,000 build minutes a month, one build at a time.

Cloudflare's docs: [builds](https://developers.cloudflare.com/workers/ci-cd/builds/), [build settings](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/), [secrets](https://developers.cloudflare.com/workers/configuration/secrets/), [custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).

## Use

1. Open the site and select **Create account**. Save the account key it shows: it is the only way to sign in from another browser. If you lose it, create a new account. If a browser is still signed in to the old one, delete that account there, or replace its key.
2. Connect Ford. You sign in on Ford's own page, on a computer, and paste the link it ends at.
3. Add the address to your agent and approve it in the browser. For Claude Code:

   ```sh
   claude mcp add --transport http fordpass https://fordpass.dorne.dev/mcp
   ```

4. Commands are off. Tick the ones agents may ask for on the settings page.

## Tools

| Tool | What it does |
|---|---|
| `sign_in_status` | Whether Ford is connected, and where to connect it |
| `list_vehicles` | Vehicles on the account |
| `vehicle_status` | Latest reported state. It doesn't wake the vehicle |
| `command_status` | What became of a command the agent asked for |
| `lock_vehicle`, `unlock_vehicle` | Doors |
| `remote_start`, `cancel_remote_start` | Remote start |
| `horn_and_lights` | Horn and lights for about 3 seconds |
| `refresh_vehicle` | Wakes the vehicle for fresh data |
| `charge_start`, `charge_pause`, `charge_cancel` | EV charging |

Everything from `lock_vehicle` down is a command.

## How it stays safe

- **Approval.** A command tool only returns a link. The command is sent when its user, signed in on the website, presses "Allow once" within 5 minutes. Agents can't do that with their token. MCP's own way of asking (elicitation) isn't used, because the answer would come through the agent's client, which could make it up.
- **Its limit.** An agent that controls your signed-in browser, or knows your account key, can do whatever you can.
- **Ford's tokens** are encrypted with AES-256-GCM, with a separate key for each user, and are sent only to Ford and its vehicle service, Autonomic. Whoever runs the server has `TOKEN_KEY` and could decrypt them.
- **Each user** has a separate Durable Object. An agent's token leads to one user's object only.
- **Disconnecting** an agent takes effect at once, and so does deleting an account.
- **Each command is sent once.** If no answer comes back, the result is reported as unknown.
- **Text from Ford** is reduced to known words, numbers and short labels marked as untrusted.

What is stored besides the tokens: vehicle names and VINs, connected agents, and each user's last 50 commands. Vehicle status, including location, isn't stored. These other data aren't encrypted by this server.

## Limits

| What | Limit |
|---|---|
| Reading vehicle data | 30 an hour per user |
| Asking for commands | 20 an hour per user, 5 waiting at a time |
| `refresh_vehicle` | 24 a day per vehicle |
| Ford sign-in | 10 starts and tries an hour per user |
| Finishing a Ford sign-in | 20 an hour per network |
| New accounts | 5 an hour and 10 a day per network, 100 a day in total |
| Signing in with an account key | 20 tries in 15 minutes per network |
| New agent registrations | 20 an hour and 50 a day per network, 200 a day in total |
| Pages that ask whether to connect an agent | 20 an hour and 40 a day per user, 200 a day in total |
| Token requests | 300 in 10 minutes and 600 a day per network, 40 a day per connected agent |
| Token requests that aren't from a connected agent | 2,000 a day in total |

A network is one IPv4 address, or one IPv6 /64. Past a limit, the server answers with status 429 and says when to try again. The numbers are in `src/limits.ts`.

Someone with many addresses could use up a day's new accounts, registrations or token requests for unknown agents, so that nobody new can join or connect an agent that day. Agents already connected keep working, because their token requests don't count toward that total. A request that is refused for its limit is not counted and writes nothing.

Requests are also limited in size: 64 KB for `/mcp` and the website's forms, and 16 KB for registrations and token requests. Anything longer gets status 413.

The free plan also allows only 1,000 KV writes a day in total. Connecting an agent takes a few, and one that is in use all day takes about 12 to renew its access, so expect trouble at about 80 such agents. The paid plan has no daily limit. The free plan's limit of 10 ms of CPU time a request hasn't been checked on Cloudflare.

The server speaks MCP versions 2025-03-26 to 2025-11-25. Clients that support only 2026-07-28 or later can't use it.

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
| `src/web.ts`, `src/html.ts` | The website |
| `src/ford/` | Ford's sign-in and vehicle API |

## License

Apache-2.0. The protocol details come from [ha-fordpass](https://github.com/marq24/ha-fordpass), copyright 2025 Matthias Marquardt. See [LICENSE](LICENSE) and [NOTICE](NOTICE). This project isn't affiliated with Ford.
