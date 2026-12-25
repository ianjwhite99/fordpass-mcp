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
| `vehicle_health` | Reads oil life, temperatures, diesel exhaust fluid and filter, 12 V battery, tire statuses and warning indicators, as far as the vehicle reports them. [What it can't tell](docs/how-it-works.md#vehicle-health) |
| `climate_settings` | Reads the settings Ford has saved for remote climate control: cabin temperature, heated windshield, rear defrost, heated steering wheel, seats |
| `guard_mode_status` | Reads whether guard mode is on. [Unverified](docs/how-it-works.md#trailer-lights-pro-power-and-guard-mode) |
| `sign_in_status` | Tells whether Ford is connected |
| `command_status` | Tells what became of a slow command |
| `lock_vehicle`, `unlock_vehicle` | Locks and unlocks the doors |
| `remote_start`, `cancel_remote_start` | Starts and stops the engine or climate |
| `set_climate_settings` | Changes one or more of those climate settings and keeps the others. [What Ford confirms](docs/how-it-works.md#climate-settings) |
| `horn_and_lights` | Sounds the horn and flashes the lights for 1, 3 or 5 seconds |
| `zone_lighting` | Turns the zone lights on, all of them or one zone, or off. [How](docs/how-it-works.md#horn-and-zone-lighting) |
| `refresh_vehicle` | Wakes the vehicle for fresh data |
| `charge_start`, `charge_pause`, `charge_cancel` | Controls charging on electric vehicles |
| `set_charging_settings` | Changes the charge limit and the charging current on electric and plug-in hybrid vehicles. [What else it changes](docs/how-it-works.md#charging-settings) |
| `trailer_light_check` | Starts or stops the trailer light check. [Unverified](docs/how-it-works.md#trailer-lights-pro-power-and-guard-mode) |
| `refresh_pro_power` | Asks the vehicle for 10 minutes of live Pro Power Onboard data. It doesn't switch outlets. [Unverified](docs/how-it-works.md#trailer-lights-pro-power-and-guard-mode) |
| `set_guard_mode` | Turns guard mode on or off. [Unverified](docs/how-it-works.md#trailer-lights-pro-power-and-guard-mode) |

Everything from `lock_vehicle` down is a command. The others only read. **Unverified** means that the source of the request says it doesn't work there, or has it switched off.

FordPass accounts from North America, Europe, Australia, New Zealand and South Africa can be chosen, and Lincoln accounts from the United States.

**What has been tried:** signing in and listing vehicles have worked with a real account from the United States. Everything else, including the other countries, has only been confirmed against a mock of Ford's servers. Try a harmless command such as `lock_vehicle` first.

## Get started

Use a computer with Chrome or Edge, because a phone can't show the link you need when you sign in. These steps use the server at `fordpass.ianwhite.workers.dev`. You can also [host your own](docs/deploy.md) and use its address instead.

### 1. Add it to your agent

Open the one you use. [The server's site](https://fordpass.ianwhite.workers.dev) has the same steps. The address is always:

```
https://fordpass.ianwhite.workers.dev/mcp
```

<details open>
<summary><strong>Claude app</strong></summary>

1. Open [Claude's connectors page](https://claude.ai/customize/connectors).
2. Select **Add**, then **Add custom connector**.
3. Paste the address, select **Continue**, then **Add**.
4. Select **Connect**. The server's site opens.

On a Team or Enterprise plan, an owner has to add it first. Then you only select **Connect**.

</details>

<details>
<summary><strong>Claude Code</strong></summary>

Run these two commands in a terminal. The second one opens the server's site.

```sh
claude mcp add --transport http --scope user fordpass https://fordpass.ianwhite.workers.dev/mcp
claude mcp login fordpass
```

</details>

<details>
<summary><strong>ChatGPT</strong></summary>

1. Open [ChatGPT's plugins page](https://chatgpt.com/plugins).
2. Select the plus button, then **Add custom MCP server**.
3. Enter a name, such as FordPass, and paste the address as the **Server URL**.
4. Choose **OAuth** for authentication. Tick **I understand and want to continue**, then select **Create as a plugin**.
5. Install the new plugin and connect it. The server's site opens.
6. In a chat, type `@` and choose the plugin.

OpenAI lists this for Business, Enterprise and Edu plans, on the web only. On Business, an admin or owner has to add it.

</details>

<details>
<summary><strong>Codex</strong></summary>

Run this command in a terminal. It opens the server's site by itself.

```sh
codex mcp add fordpass --url https://fordpass.ianwhite.workers.dev/mcp
```

Codex's editor extension and the ChatGPT desktop app on the same computer use it too.

</details>

<details>
<summary><strong>Cursor</strong></summary>

Cursor's desktop app is now called Grok Build. The steps work for both.

1. In your home folder, open the file `.cursor/mcp.json`, or create it.
2. Paste this. If the file lists other servers already, add only the `fordpass` part.

   ```json
   {
     "mcpServers": {
       "fordpass": {
         "url": "https://fordpass.ianwhite.workers.dev/mcp",
         "auth": {
           "CLIENT_ID": "https://cursor.com/oauth/mcp-client.json"
         }
       }
     }
   }
   ```

3. Save the file and restart the app.
4. Open **Customize**, then **MCPs**, and sign in to fordpass. The server's site opens.

Keep the `auth` part. Without it, signing in can get stuck in Chrome and Edge.

</details>

<details>
<summary><strong>VS Code</strong></summary>

This needs GitHub Copilot in VS Code.

1. Press Ctrl+Shift+P, or Cmd+Shift+P on a Mac, and run **Chat: Open Customizations**.
2. Select **MCP Servers**, then **Add Server** (+) in the **User** group.
3. Choose **HTTP** and paste the address.
4. Enter `fordpass` as the ID. Select **Global**, then **Copilot Global**.
5. When VS Code asks, trust the server and sign in. The server's site opens.

</details>

<details>
<summary><strong>Custom</strong></summary>

For any other agent that can use a remote MCP server. Enter these in its settings:

| Setting | Value |
|---|---|
| Address | `https://fordpass.ianwhite.workers.dev/mcp` |
| Transport | Streamable HTTP, often just called HTTP |
| Sign-in | OAuth. Leave the client ID and secret empty, because the app registers itself. There is no API key. |

If it uses a JSON file, this form is common. Check your app's help for the file's place and names.

```json
{
  "mcpServers": {
    "fordpass": {
      "type": "http",
      "url": "https://fordpass.ianwhite.workers.dev/mcp"
    }
  }
}
```

The app has to finish signing in at an `https://` address or on your own computer (`localhost`). The server refuses apps that only use a link of their own, such as `myapp://`. [How it works](docs/how-it-works.md#which-apps-can-connect) has the details.

</details>

### 2. Sign in with Ford

Ford has no public sign-in for this, so it takes a few steps. The site shows them too.

1. Select **Open Ford's sign-in page**. Don't sign in yet.
2. In Ford's tab, press Ctrl+Shift+J, or Cmd+Option+J on a Mac. In the panel that opens, choose **Network**.
3. Sign in. The page seems stuck afterwards, which is expected.
4. Near the end of the list, find the line with a name that starts with `?state=` or `?code=`. Right-click it and choose **Copy > Copy URL**.
5. Paste the link on the server's site and select **Sign in**.

The link holds a one-time code, which the server trades for a token from Ford. Never paste it anywhere else or give it to an agent. Your password is only ever typed on Ford's site.

Then check what the agent will be able to do, and select **Connect**.

### 3. Turn off what you don't want

Every command is allowed at first, unlocking and starting included. Open [the server's site](https://fordpass.ianwhite.workers.dev), find **Permissions**, choose **Off** for a command and select **Save permissions**. To do this before an agent connects, sign in on the site first.

A command that is added to the server later starts as **Off** in accounts that exist already. That applies to `set_climate_settings`, `zone_lighting`, `set_charging_settings`, `trailer_light_check`, `refresh_pro_power` and `set_guard_mode`: choose **Allow** or **Ask me** to use one. New accounts allow them.

### 4. Try it

Ask your agent "Is my Ford locked?"

The browser stays signed in for 30 days. An agent stays connected as long as it is used at least once every 30 days.

## Permissions

By default, every command works at once, and **your agent's app decides whether to ask you first**. The server marks `unlock_vehicle`, `remote_start` and `set_guard_mode` as sensitive and the reading tools as read-only, so that an app can ask about the right ones. It can't make an app ask. In an auto mode, an agent could unlock or start the vehicle, or turn off guard mode, without a question.

For a limit that holds for every agent, open your server's address in a browser and choose for each command:

| Choice | What happens |
|---|---|
| **Allow** | The command is sent as soon as the app sends it. This is the default. |
| **Ask me** | The server adds its own yes-or-no question each time, even if the app is set to always allow. |
| **Off** | The command is refused. |

"Ask me" is strongest in apps that can show the question themselves, such as Claude and Claude Code. In other apps the agent has to ask you in the chat, and the server can't check that it did. [How it works](docs/how-it-works.md#ask-me) has the details, including how to test your app.

## Security

- The saved Ford tokens are encrypted, and whoever runs the server can't decrypt them from what is stored. The key is held only by the user's signed-in browsers and connected agents.
- The server decrypts a token only when the user or an agent uses it. [How it works](docs/how-it-works.md#who-can-open-fords-tokens) says what that protects and what it doesn't.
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
| `src/connect.ts` | The steps for connecting each agent. A test keeps those above the same |
| `src/source.ts`, `scripts/publish-source.mjs` | The source code pages, and the copy for Git at `/source.git` |
| `src/ford/` | Ford's sign-in and vehicle service |

## Credits and license

[Apache-2.0](LICENSE). The details of Ford's protocol come from [ha-fordpass](https://github.com/marq24/ha-fordpass), copyright 2025 Matthias Marquardt. See [NOTICE](NOTICE).

Ford, FordPass and Lincoln are trademarks of Ford Motor Company, used here only to say what this works with.
