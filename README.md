# FordPass MCP server

Let an AI agent check your Ford and send it commands, through your own FordPass account.

This is an [MCP](https://modelcontextprotocol.io) server that you can also host yourself. Ask your agent "Is the truck locked?" or "Start charging", and it uses your vehicle's data and commands to answer. It is written in TypeScript and runs on Cloudflare Workers' free plan.

> [!IMPORTANT]
> **This is not an official Ford service.** It isn't made by, affiliated with or endorsed by Ford Motor Company. It uses the private service behind the FordPass app, which Ford can change or block at any time. Ford could also lock an account that uses it, and then the FordPass app stops working for that account too. Use it at your own risk.

## What it can do

| Tool | What it does |
|---|---|
| `list_vehicles` | Lists the vehicles on the account |
| `vehicle_status` | Reads the latest reported state: locks, doors, fuel or battery, range, tires, position |
| `sign_in_status` | Tells whether Ford is connected |
| `command_status` | Tells what became of a slow command |
| `lock_vehicle`, `unlock_vehicle` | Locks and unlocks the doors |
| `remote_start`, `cancel_remote_start` | Starts and stops the engine or climate |
| `horn_and_lights` | Sounds the horn and flashes the lights for about 3 seconds |
| `refresh_vehicle` | Wakes the vehicle for fresh data |
| `charge_start`, `charge_pause`, `charge_cancel` | Controls charging on electric vehicles |

Everything from `lock_vehicle` down is a command. The others only read.

FordPass accounts from North America, Europe, Australia, New Zealand and South Africa can be chosen, and Lincoln accounts from the United States.

**What has been tried:** signing in and listing vehicles have worked with a real account from the United States. Everything else, including the other countries, has only been confirmed against a mock of Ford's servers. Try a harmless command such as `lock_vehicle` first.

## Get started

1. **Choose a server.** Use the one at `https://fordpass-mcp.ianwhite.workers.dev` if you [trust whoever runs it](#security), or [host your own](docs/deploy.md) and use its address instead.
2. **Add it to your agent.** The address is `https://fordpass-mcp.ianwhite.workers.dev/mcp`. For Claude Code:

   ```sh
   claude mcp add --transport http fordpass https://fordpass-mcp.ianwhite.workers.dev/mcp
   ```

3. **Sign in with Ford.** Your agent opens a page that takes you through it. [The steps are below](#sign-in-with-ford).
4. **Approve the agent** on the page that follows.

## Sign in with Ford

Ford has no public sign-in for this, so the first time takes a few steps. Use a computer with Chrome or Edge, because a phone can't show the link you need.

1. On the server's page, select **Open Ford's sign-in page**. Don't sign in yet.
2. In Ford's tab, open the developer tools with Ctrl+Shift+J, or Cmd+Option+J on a Mac, and choose **Network**.
3. Sign in. The page seems stuck afterwards, which is expected.
4. Near the end of the list, find the line with a name that starts with `?state=` or `?code=`. Right-click it and choose **Copy > Copy URL**.
5. Paste the link on the server's page and select **Sign in**.

The link holds a one-time code, which the server trades for a token from Ford. Never paste it anywhere else or give it to an agent. Your password is only ever typed on Ford's site.

The browser stays signed in for 30 days. An agent stays connected as long as it is used at least once every 30 days.

## Permissions

By default, every command works at once, and **your agent's app decides whether to ask you first**. The server marks `unlock_vehicle` and `remote_start` as sensitive and the reading tools as read-only, so that an app can ask about the right ones. It can't make an app ask. In an auto mode, an agent could unlock or start the vehicle without a question.

For a limit that holds for every agent, open your server's address in a browser and choose for each command:

| Choice | What happens |
|---|---|
| **Allow** | The command is sent as soon as the app sends it. This is the default. |
| **Ask me** | The server adds its own yes-or-no question each time, even if the app is set to always allow. |
| **Off** | The command is refused. |

"Ask me" is strongest in apps that can show the question themselves. In other apps the agent has to ask you in the chat, and the server can't check that it did. [How it works](docs/how-it-works.md#ask-me) has the details, including how to test your app.

## Security

Whoever runs a server could change it so that it takes over the vehicles of everyone who uses it. Sign in only to a server whose owner you trust, or run your own.

- Whoever runs the server can't decrypt the saved Ford tokens. The key is held only by the user's signed-in browsers and connected agents. You still have to trust them to run this code unchanged, because the server uses a token in the clear while it talks to Ford.
- Ford's tokens are sent only to Ford and its vehicle service.
- Each user's data is kept apart from every other user's.
- You can disconnect an agent, disconnect Ford or delete your data at any time.
- Vehicle status, including location, is never stored.

Every server shows the code it was built from at `/source`. To get a copy:

```sh
git clone https://github.com/ianjwhite99/fordpass-mcp.git
```

[How it works](docs/how-it-works.md) covers the design and its limits. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Develop

You need Node 24 or newer, and Git.

```sh
npm ci
npm run check    # types
npm test         # unit tests
npm run e2e      # the whole flow in `wrangler dev`, with a mock Ford
npm run dry-run  # builds what would be deployed
```

None of these contacts Ford or needs a Cloudflare account.

| File | Role |
|---|---|
| `src/index.ts`, `src/env.ts` | Entry point, OAuth setup, settings check |
| `src/mcp.ts`, `src/tools.ts` | MCP protocol and tool list |
| `src/crypto.ts` | Encryption, and who can open what |
| `src/user.ts` | One user's account, agents, commands and tokens |
| `src/limits.ts`, `src/body.ts` | Rate and size limits |
| `src/signin.ts` | Signing in with Ford |
| `src/web.ts`, `src/html.ts` | The website |
| `src/source.ts`, `scripts/publish-source.mjs` | The source code pages, and the copy for Git at `/source.git` |
| `src/ford/` | Ford's sign-in and vehicle service |

## Credits and license

[Apache-2.0](LICENSE). The details of Ford's protocol come from [ha-fordpass](https://github.com/marq24/ha-fordpass), copyright 2025 Matthias Marquardt. See [NOTICE](NOTICE).

Ford, FordPass and Lincoln are trademarks of Ford Motor Company, used here only to say what this works with.
