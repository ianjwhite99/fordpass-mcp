# FordPass MCP server

A local [MCP](https://modelcontextprotocol.io) server, written in [Blood](https://github.com/anomalyco/blood), that lets an AI agent read your Ford's status through your own FordPass account. It can also lock, unlock, remote start and so on, but only the commands you allow, and only after you approve each one.

To run it for several people on Cloudflare instead, with a sign-in page and invites, see [`worker/`](worker/README.md).

> [!WARNING]
> **This uses Ford's private app API, not a supported one.** Ford can change or block it at any time, and using it may break FordPass's terms. ha-fordpass, the project this is based on, warns that Ford may lock an account that uses the API this way, which would lock you out of the FordPass app too. Don't let an agent poll it. ha-fordpass recommends using a separate FordPass account.
>
> **It has only been tested against a mock of Ford's servers,** never a real account or vehicle.
>
> **Blood 0.0.19 is an early pre-alpha.** Its authors advise against production use.

## Build

You need Linux x86-64, Clang 16 or newer, [Blood 0.0.19](https://github.com/anomalyco/blood/releases/tag/v0.0.19), and libcurl 8.11 or newer with its headers, built with websocket support. On Ubuntu 26.04:

```sh
sudo apt-get install clang libcurl4-openssl-dev
blood build fordpass.main -o fordpass-mcp
```

## Sign in

Run this in a terminal, so the sign-in link never passes through an agent:

```sh
./fordpass-mcp login
```

1. Open the printed URL in a desktop browser. A phone won't work.
2. Open the developer tools (F12) and choose the **Network** tab.
3. Log in. The page then keeps spinning, which is expected.
4. The last request in the list starts with `fordapp://userauthorized/?`. Right-click it, copy its whole URL, and paste it into the terminal. A link without its `state` part is refused.

An agent can do the same with `sign_in_start` and `sign_in_finish`. The link works once, and is useless without a secret that stays on your computer. For more help, see ha-fordpass's [guide with screenshots](https://github.com/marq24/ha-fordpass/blob/main/doc/OBTAINING_TOKEN.md).

Tokens are kept in `~/.local/state/fordpass-mcp`, readable only by you. They aren't encrypted. The server never logs them or returns them to the agent. To sign out, delete that folder.

## Connect your agent

For Claude Code:

```sh
claude mcp add fordpass -- /full/path/to/fordpass-mcp
```

For clients that use a JSON file:

```json
{
  "mcpServers": {
    "fordpass": { "command": "/full/path/to/fordpass-mcp" }
  }
}
```

The server supports MCP versions 2024-11-05 to 2025-11-25. Clients that support only 2026-07-28 or later, which dropped the `initialize` step, can't use it.

## Settings

Settings are optional, in `~/.config/fordpass-mcp/config.json`, or the file `$FORDPASS_MCP_CONFIG` names. Restart the server after a change. The server refuses a config file that other users can change, and one that is a symbolic link.

```json
{
  "region": "usa",
  "vin": "1FTFW1E50NFA00001",
  "commands": ["lock_vehicle", "refresh_vehicle"]
}
```

| Setting | Default | Meaning |
|---|---|---|
| `region` | `usa` | Where the account was registered: `usa`, `can`, `mex`, `gbr`, `deu`, `fra`, `ita`, `esp`, `nld`, `prt`, `dnk`, `nor`, `pol`, `rest_of_europe`, `aus`, `nzl`, `zaf` or `lincoln_usa` |
| `vin` | the only vehicle | Vehicle to use when a call doesn't name one |
| `commands` | `[]` | The commands the agent may ask for, by tool name. All others are hidden and refused |
| `command_wait_s` | `45` | Seconds to wait for the vehicle to answer a command, 1 to 120 |
| `data_dir` | `~/.local/state/fordpass-mcp` | Where tokens are kept. Not a symbolic link |

`test_server` and `test_ca_file` are for the tests, and only accept a server on this computer.

## Tools

| Tool | What it does |
|---|---|
| `sign_in_status`, `sign_in_start`, `sign_in_finish` | Sign-in |
| `list_vehicles` | Vehicles on the account |
| `vehicle_status` | Latest reported state. It doesn't wake the vehicle |
| `lock_vehicle`, `unlock_vehicle` | Doors |
| `remote_start`, `cancel_remote_start` | Remote start |
| `horn_and_lights` | Horn and lights for about 3 seconds |
| `refresh_vehicle` | Wakes the vehicle for fresh data, at most 24 times a day |
| `charge_start`, `charge_pause`, `charge_cancel` | EV charging |

Everything from `lock_vehicle` down is a command. The older setting `commands_enabled` is refused; list the commands in `commands` instead.

### Approving a command

The agent can't approve a command itself. For each one, the server asks you directly:

- **If your MCP client supports elicitation,** it shows you the command and the vehicle. Tick the box and accept within 5 minutes.
- **If it doesn't,** the command is refused. To approve it, run `./fordpass-mcp approve unlock_vehicle` in a terminal and give the agent the code. The code works once, for that command and vehicle, within 5 minutes. A wrong code cancels it.

This relies on your client really showing you the question, so don't set it to answer by itself. It also can't stop an agent that can run programs as you: such an agent can change the config file or read the saved tokens.

### Text from the vehicle

Nicknames and other text could hold instructions meant for the agent. `vehicle_status` returns only numbers, times and known status words; any other word becomes `UNRECOGNIZED`. Ford doesn't publish its status words, so a real one can end up as `UNRECOGNIZED` too. Vehicle names and error details are cut to 40 plain characters and marked as untrusted.

### Failures

A command is sent once. If no answer comes back, the result is reported as unknown instead of being sent again.

If Ford or its vehicle service refuses the saved sign-in three times in a row, the server stops using it and asks for a new one. After three other failures in a row, it leaves the vehicle service alone for 5 minutes.

## How it's built

HTTPS and websockets go through the system's libcurl and OpenSSL, called directly from Blood, because Blood's own TLS hasn't been audited. No C code is compiled. The PKCE step of the sign-in uses Blood's own SHA-256, which is also unaudited, and is checked against the RFC 7636 example.

| File | Role |
|---|---|
| `src/main.blood`, `src/mcp.blood`, `src/tools.blood` | Command line, protocol and tools |
| `src/auth.blood`, `src/store.blood` | Sign-in, token refresh and owner-only files |
| `src/approvals.blood` | One-time approval codes |
| `src/api.blood`, `src/snapshot.blood` | Vehicles, status and commands |
| `src/http.blood`, `src/curl.blood` | Network interface and its libcurl version |

## Test

```sh
blood check && blood test
blood build fordpass.main -o fordpass-mcp
python3 tests/session.py ./fordpass-mcp
```

The last command runs scripted MCP sessions against a mock Ford API on this computer, over real TLS. It needs Python 3 and the `openssl` command. No test contacts Ford.

## License

Apache-2.0. The protocol details come from [ha-fordpass](https://github.com/marq24/ha-fordpass), copyright 2025 Matthias Marquardt. See [LICENSE](LICENSE) and [NOTICE](NOTICE). This project isn't affiliated with Ford.
