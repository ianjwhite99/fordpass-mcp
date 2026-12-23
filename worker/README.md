# FordPass MCP on Cloudflare Workers

An invite-only, hosted version of the server in this repository, for the free Workers plan. People connect their own Ford account at `https://fordpass.dorne.dev`, and their AI agents connect to `https://fordpass.dorne.dev/mcp`.

> [!WARNING]
> **Whoever runs this holds access that can unlock and start other people's vehicles.** Invite only people who trust you with that.
>
> **It uses Ford's private app API.** Ford can block it, or lock an account that uses it, which would lock its owner out of the FordPass app too.
>
> **It has only been tested against a mock of Ford's servers.** Nobody has checked whether Ford accepts requests from Cloudflare. Try your own account first.

## Deploy

You need Node 24 or newer, and the Cloudflare account that has the `dorne.dev` zone. If `fordpass.dorne.dev` already has a DNS record, delete that first.

1. Install, and sign in to Cloudflare:

   ```sh
   cd worker
   npm ci
   npx wrangler login
   ```

2. If your login has several accounts, choose the one with `dorne.dev`. `npx wrangler whoami` lists their IDs.

   ```sh
   export CLOUDFLARE_ACCOUNT_ID=the-account-id
   ```

3. Make the two secrets:

   ```sh
   umask 077
   echo "TOKEN_KEY=$(openssl rand -base64 32)" > secrets.env
   echo "ADMIN_KEY=$(openssl rand -hex 32)" >> secrets.env
   ```

   | Secret | Purpose |
   |---|---|
   | `TOKEN_KEY` | Encrypts Ford's tokens. If you lose or change it, everyone has to connect Ford again |
   | `ADMIN_KEY` | Opens `/admin`, where you invite and remove people |

4. Deploy. The first time, this also creates the KV namespace, the Durable Objects, the DNS record and the certificate:

   ```sh
   npx wrangler deploy --secrets-file secrets.env
   ```

   Wrangler writes the new namespace's `id` into `wrangler.jsonc`. Commit that; it isn't secret.

5. Save both secrets in your password manager, then delete `secrets.env`. Later deploys keep them, so `npm run deploy` is enough.

6. Open `https://fordpass.dorne.dev/admin`, sign in with `ADMIN_KEY`, and create an invite for yourself.

To use another domain, change `routes` and `PUBLIC_ORIGIN` in `wrangler.jsonc`.

## Use

1. Open the site and enter the invite code. Save the account key it shows: it is the only way to sign in from another browser. If someone loses theirs, remove them in `/admin` and invite them again.
2. Connect Ford. You sign in on Ford's own page, on a computer, and paste the link it ends at.
3. Add the address to your agent and approve it in the browser. For Claude Code:

   ```sh
   claude mcp add --transport http fordpass https://fordpass.dorne.dev/mcp
   ```

4. Commands are off. Tick the ones agents may ask for on the settings page.

## How it stays safe

- **Approval.** A command tool only returns a link. The command is sent when its user, signed in on the website, presses "Allow once" within 5 minutes. Agents can't do that with their token. MCP's own way of asking (elicitation) isn't used, because the answer would come through the agent's client, which could make it up.
- **Its limit.** An agent that controls your signed-in browser, or knows your account key, can do whatever you can.
- **Ford's tokens** are encrypted with AES-256-GCM, with a separate key for each user, and are sent only to Ford and its vehicle service, Autonomic. The owner has `TOKEN_KEY` and could decrypt them.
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
| New agent registrations | 200 a day in total, 20 an hour per IP address |

The free plan also allows only 1,000 KV writes a day, which connecting agents and renewing their access use up. A stranger could use up the registrations, so that no new agent can connect that day; agents already connected keep working. The free plan's limit of 10 ms of CPU time a request hasn't been checked on Cloudflare.

The server speaks MCP versions 2025-03-26 to 2025-11-25. Clients that support only 2026-07-28 or later can't use it.

## Test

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
| `src/registry.ts` | Invites, members, the owner's sessions, rate limits |
| `src/web.ts`, `src/html.ts` | The website |
| `src/ford/` | Ford's sign-in and vehicle API, ported from `../src` |
