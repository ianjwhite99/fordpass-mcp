# How it works

What the server does to keep vehicles and accounts safe, and what it can't do.

## Who decides about a command

A command passes two gates:

1. **The agent's app.** Its own permission setting for each tool decides whether it asks you. The server only gives hints: `destructiveHint` for `unlock_vehicle`, `remote_start` and `set_guard_mode`, and `readOnlyHint` for the tools that only read. If the app doesn't ask, such as in an auto mode, nothing else does by default.
2. **Your choice on the server.** **Allow** adds nothing, **Ask me** adds a question, and **Off** refuses the command. It applies to every agent you connect.

Turning a command off or disconnecting an agent or Ford takes effect at once. It also stops a command that was started but not yet sent, and declines the ones that still wait for an answer. A command that has reached Ford can't be called back.

Each command is sent to the vehicle once. If no answer comes back, the result is reported as unknown, and the command may still be carried out.

## Ask me

**In the app.** If the agent's app supports MCP 2026-07-28 with form elicitation, the app itself shows the question, with a button to accept and one to decline. The command is sent only if the app says that you accepted, within 5 minutes, for the same agent, command and vehicle, and once. The model can't accept for you, because none of the tool's arguments approves anything.

[Claude's docs](https://claude.com/docs/connectors/building/elicitation) list where Claude shows such questions. Cursor and VS Code say that they can show questions too, but not whether they do so with this version of MCP, so expect to be asked in the chat there. The same goes for ChatGPT and Codex.

**In the chat.** Any other app can't show the question, so the agent has to ask you. Its first call sends nothing and returns the question with a one-time code. The agent calls again with the code after you say yes. **The server can't see the chat.** The code proves that there was a first call, not that you were asked.

Once an app has been able to show the question, a yes in the chat no longer counts for that connection. Connecting the agent again starts over.

**Test your app.** The question has no fields, and some apps handle that badly. OpenCode has [a reported bug](https://github.com/anomalyco/opencode/issues/63463) where it accepts such a question without showing it, and the server can't tell that from a real yes. Before you rely on "Ask me", set `lock_vehicle` to it, ask your agent to lock the doors, and check that the question appears.

For a command that no agent should ever use, choose **Off**.

## Climate settings

`climate_settings` and `set_climate_settings` read and change the profile that Ford saves for remote climate control. They don't start the climate. `remote_start` does.

- **A change keeps the rest.** Ford replaces the whole profile at once, so the server reads it, changes only what the agent named, and writes all of it back, including entries it doesn't know. Changes from this server run one after another, so they can't undo each other. One made in the FordPass app at the same moment can still be lost.
- **Nothing confirms that the vehicle has it.** Ford's answer to a change has no ID to follow. The server reads the profile again and reports what Ford shows then, even if that is still the old value.
- **It doesn't guess.** If Ford has no profile for the vehicle, doesn't list a setting, or holds a value for it that the server doesn't know, nothing is sent. Save the settings once in the FordPass app in the first case.
- **Values.** Ford keeps the temperature in steps of 0.5 °C, so 72 °F becomes 22 °C (71.6 °F). Seats take `off`, `heat_1` to `heat_3` and `cool_1` to `cool_3`. The server doesn't check whether a seat can cool.
- **Every change also sends `crccStateFlag: "On"`**, as both projects below do. What Ford does with it isn't documented.

None of this has been tried with a real vehicle. The requests come from these files:

| What | Source |
|---|---|
| `POST /api/rcc/profile/status`, `PUT /api/rcc/profile/update` and their headers | [ha-fordpass, `fordpass_bridge.py`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_bridge.py): `req_remote_climate`, `__request_command` |
| The body of a change, and the names of the settings | [ha-fordpass, `fordpass_handler.py`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_handler.py): `set_rcc_int` |
| Temperatures and seat levels | [ha-fordpass, `const_shared.py`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/const_shared.py), and `select.py` for `HI` and `LO` |
| The same two requests, as a second source | [pyfordpass, `sansio.py`](https://github.com/Tatsh/pyfordpass/blob/c032544347390d8ec5dbf6e91858d8c7566b8d57/fordpass/sansio.py): `get_remote_climate`, `set_remote_climate` |

The two disagree about seats: pyfordpass writes `Low`, `Medium` and `High`, and has no cooling. This server uses ha-fordpass's `Heated1` to `Heated3` and `Cooled1` to `Cooled3`.

## Vehicle health

`vehicle_health` reads what the vehicle last reported about its condition: oil life, the temperatures of the engine oil, the coolant and the air outside, diesel exhaust fluid, the diesel filter and its soot level, the 12 V battery, tire statuses and warning indicators. It doesn't wake the vehicle.

- **Missing isn't zero.** Only what the vehicle reports is shown. A reading that isn't there is unknown, not fine.
- **Most indicators have no fixed name.** No confirmed list of Ford's names is known. The three about diesel have fixed names. Any other that is on is shown under Ford's own name, as untrusted text.
- **The range left on diesel exhaust fluid is taken to be in kilometers.** The source gives no unit.

None of this has been tried with a real vehicle. The names of the readings come from ha-fordpass:

| What | Source |
|---|---|
| Oil life, oil and coolant temperature, filter status, fluid level | `const_tags.py`: [`OIL`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/const_tags.py#L319), [`COOLANT_TEMP`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/const_tags.py#L416), [`ENGINE_OIL_TEMP`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/const_tags.py#L421), [`DIESEL_SYSTEM_STATUS`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/const_tags.py#L382), [`EXHAUST_FLUID_LEVEL`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/const_tags.py#L385) |
| Outside temperature, soot level, fluid range, the three diesel indicators | `fordpass_handler.py`: [`get_outside_temp_attrs`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_handler.py#L1422), [`get_diesel_system_status_attrs`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_handler.py#L1306), [`get_exhaust_fluid_level_attrs`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_handler.py#L1328) |
| Other indicators, 12 V battery, tire statuses | `fordpass_handler.py`: [`get_indicators_attrs`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_handler.py#L1377), [`get_battery_attrs`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_handler.py#L251), [`get_tire_pressure_attrs`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_handler.py#L278) |

## Newer commands

`zone_lighting`, `set_charging_settings`, `trailer_light_check`, `refresh_pro_power` and `set_guard_mode` are first checked against the vehicle's entry in Ford's vehicle list. If Ford doesn't list what the command needs as available, nothing is sent.

| Command | What Ford has to list |
|---|---|
| `zone_lighting` | `zoneLighting`, and a `numberOfLightingZones` above 0 |
| `trailer_light_check` | `trailerLightCheck` |
| `refresh_pro_power` | `proPowerOnBoard` |
| `set_guard_mode` | `guardMode` |
| `set_charging_settings` | `engineType` `BEV` or `PHEV` |

ha-fordpass checks the same names in `__init__.py`: [`_check_if_veh_capability_supported`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/__init__.py#L1003), [`supportPureEvOrPluginEv`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/__init__.py#L876).

## Horn and zone lighting

`horn_and_lights` takes `seconds`: 1, 3 or 5, and 3 if it is left out. It isn't a new command, so it keeps the choice you made for it.

`zone_lighting` takes `zone`: `all`, `front`, `rear`, `driver`, `passenger` or `off`.

- **Turning on takes two requests.** ha-fordpass sends the first only if it knows that the lights are off. This server always sends it, because it often can't know. It turns the lights on, waits 5 seconds, then chooses the zone. If the second request fails, it says that the lights may be on without the zone you chose.
- **Nothing confirms that the vehicle did it.** Ford's answer only says that it took the request. `vehicle_status` shows `zone_lights` when Ford reports which ones are on.
- **It never says that the lights are off.** ha-fordpass reads that from the event `pttb-power-mode-change-event`, but the owner of a 2023 F-150 PowerBoost saw the same event change with Pro Power's generator mode ([issue 310](https://github.com/marq24/ha-fordpass/issues/310)). So `Off` there may be about the generator, and without `zone_lights` it isn't known whether the lights are on.
- **The two projects disagree about the address.** ha-fordpass uses `api.vehicle.ford.com` and says that version 6.27.0 of the FordPass app does too. pyfordpass uses other paths on `api.mps.ford.com`. This server follows ha-fordpass.

None of this has been tried with a real vehicle.

| What | Source |
|---|---|
| Horn and lights | ha-fordpass: [`honk_and_light`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_bridge.py#L3261), [`HONK_AND_FLASH`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/const_shared.py#L70). pyfordpass: [`honk_and_flash`](https://github.com/Tatsh/pyfordpass/blob/c032544347390d8ec5dbf6e91858d8c7566b8d57/fordpass/sansio.py#L2127) |
| Zone lighting | ha-fordpass: [`set_zone_lighting`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_bridge.py#L3107), [`__request_command`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_bridge.py#L3443), [`ZONE_LIGHTS_OPTIONS`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/const_shared.py#L67) |
| Which zone is on | ha-fordpass: [`get_zone_lighting_state`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_handler.py#L1157) |
| The other paths | pyfordpass: [`turn_zone_lights_on`](https://github.com/Tatsh/pyfordpass/blob/c032544347390d8ec5dbf6e91858d8c7566b8d57/fordpass/sansio.py#L2342), [`set_zone_lights_mode`](https://github.com/Tatsh/pyfordpass/blob/c032544347390d8ec5dbf6e91858d8c7566b8d57/fordpass/sansio.py#L2392) |

## Charging settings

`set_charging_settings` takes `charge_limit` (50, 60, 70, 80, 85, 90, 95 or 100 %), `current_amps` (a whole number from 5 to 48), or both.

- **Only for electric and plug-in hybrid vehicles.** It is also refused for a setting that the vehicle doesn't report now. `vehicle_status` shows the current values under `ev`.
- **The limit sets three values.** The limits for AC and DC charging and the reserve all get the same value, as in ha-fordpass. A reserve that you set separately is overwritten. pyfordpass does this only below 80 %.
- **Limits per location stay.** Those that the FordPass app saves for a place, such as your home, are a separate thing.
- **The vehicle confirms the change**, as it does for locking.

None of this has been tried with a real vehicle.

| What | Source |
|---|---|
| The command | ha-fordpass: [`set_charge_settings`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_bridge.py#L3148). pyfordpass: [`update_charge_settings`](https://github.com/Tatsh/pyfordpass/blob/c032544347390d8ec5dbf6e91858d8c7566b8d57/fordpass/sansio.py#L825), [`_apply_charge_soc_rule`](https://github.com/Tatsh/pyfordpass/blob/c032544347390d8ec5dbf6e91858d8c7566b8d57/fordpass/sansio.py#L105) |
| The values it takes | ha-fordpass: [`ELVEH_TARGET_CHARGE_OPTIONS`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/const_shared.py#L55), [`GLOBAL_AC_CURRENT_LIMIT`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/const_tags.py#L1610) |
| The current values | ha-fordpass: [`get_global_target_soc_state`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_handler.py#L1632), [`get_global_ac_current_limit_state`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_handler.py#L1602) |

## Trailer lights, Pro Power and guard mode

**These are unverified.** The requests come from ha-fordpass, and none has been tried with a real vehicle from this server.

- **`trailer_light_check`** takes `action`: `start` or `stop`. It sends `PUT` or `DELETE` to `/api/vehicles/{vin}/trailerlightcheckactivation` at `api.vehicle.ford.com`, which is what FordPass 6.27.0 has according to the description of ha-fordpass [pull request 321](https://github.com/marq24/ha-fordpass/pull/321). The code of ha-fordpass still sends the older `startTrailerLightCheck` and `stopTrailerLightCheck`, which its author says don't work for them. Nobody there has tried the newer request with a trailer. The description says only that it follows the pattern of zone lighting, so three things are taken from that: `PUT` starts, `DELETE` stops, and there is no body. Ford doesn't tell whether the vehicle did it.
- **`refresh_pro_power`** asks the vehicle once for live Pro Power Onboard data, which `vehicle_status` then shows under `pro_power`. It doesn't switch outlets. It sends `updatePTTBStatusCommand` with a `frequency` of 3 and a `duration` of 10, as ha-fordpass does since [pull request 317](https://github.com/marq24/ha-fordpass/pull/317). **The frequency is in seconds and the duration in minutes**: a reading every 3 seconds for 10 minutes. The owner of an F-150 Lightning reports there that it works like that, and the owner of a 2023 F-150 PowerBoost [saw the same](https://github.com/marq24/ha-fordpass/issues/319), with a reading that matched their own measurement of the load. Then the readings stop, and `vehicle_status` keeps showing the last one, so go by its `updated_at`. The server never repeats the request by itself, and each one counts toward the [limit](#limits) of 24 refreshes a day.
- **`guard_mode_status`** and **`set_guard_mode`** (`state`: `on` or `off`) read and change guard mode. ha-fordpass no longer reads the status regularly, and notes that turning it off was answered with an enrollment still in progress. ha-fordpass sends them to `api.vehicle.ford.com`, as this server does, and pyfordpass to `api.mps.ford.com`. The server reports success only if the `returnCode` in Ford's answer is 200. `set_guard_mode` is marked as sensitive, because turning it off can remove a protection.

| What | Source |
|---|---|
| Trailer light check | ha-fordpass: [pull request 321](https://github.com/marq24/ha-fordpass/pull/321), under "Additional 6.27.0 notes". The older request: [`trailer_light_check_enable`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_bridge.py#L3399), [`trailer_light_check_disable`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_bridge.py#L3406). pyfordpass: [`start_trailer_light_check`](https://github.com/Tatsh/pyfordpass/blob/c032544347390d8ec5dbf6e91858d8c7566b8d57/fordpass/sansio.py#L1901) |
| Pro Power refresh | ha-fordpass: [pull request 317](https://github.com/marq24/ha-fordpass/pull/317), [`ppo_refresh_continuous`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_bridge.py#L3423). The older name `ppoRefresh`, in pyfordpass: [`ppo_refresh`](https://github.com/Tatsh/pyfordpass/blob/c032544347390d8ec5dbf6e91858d8c7566b8d57/fordpass/sansio.py#L2045) |
| Pro Power data | ha-fordpass: [`get_pttb_state`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_handler.py#L1209), [`get_pttb_fault_status_attrs`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_handler.py#L1227) |
| Pro Power status words | `Ok`, `DcacbOvercurrent` (after overloading the bed outlets), `High` and `Off`: the F-150 Lightning in ha-fordpass [pull request 317](https://github.com/marq24/ha-fordpass/pull/317). `Low`: the 2023 F-150 PowerBoost in [issue 310](https://github.com/marq24/ha-fordpass/issues/310), in the event for a change of power mode. Any other fault word shows as `UNRECOGNIZED` |
| Pro Power limits and hardware | `bed_max_usage`, `cabin_and_frunk_max_usage` and `hardware` are `ab_combined_max_usage`, `frunk_cabin_max_usage` and `hardware_config` in [`get_pttb_fault_status_attrs`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_handler.py#L1227). The Lightning in [pull request 317](https://github.com/marq24/ha-fordpass/pull/317) reported 200, 2400 and `Dual_2400WAnd7200W`. Nobody names the unit of the first two. `preserved_range_setting` is left out, because its unit isn't known either |
| Pro Power mode change | `pro_power_mode_change` is the latest `pttb-power-mode-change-event`, which comes without a refresh: `High`, `Low` or `Off`, as in [issue 310](https://github.com/marq24/ha-fordpass/issues/310). `On` isn't shown there, because that is what ha-fordpass reads as the zone lights. `Off` may be about the lights too: the event doesn't say |
| Guard mode | ha-fordpass: [`get_guard_mode`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_bridge.py#L3224), [`set_guard_mode`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_bridge.py#L3230), [`del_guard_mode`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_bridge.py#L3234), and [`_update_others`](https://github.com/marq24/ha-fordpass/blob/03b00325f7601114abbf167cb6d3351da3619f7a/custom_components/fordpass/fordpass_bridge.py#L1643) for the reading that is switched off. pyfordpass: [`get_guard_mode`](https://github.com/Tatsh/pyfordpass/blob/c032544347390d8ec5dbf6e91858d8c7566b8d57/fordpass/sansio.py#L2219) |

**Not built:**

- **Switching Pro Power outlets or generator mode on or off.** No project has a request for it. According to a contributor in ha-fordpass [issue 319](https://github.com/marq24/ha-fordpass/issues/319), FordPass once had a switch for generator mode, but only over Bluetooth.
- **Refreshing Pro Power data for longer than 10 minutes.** Repeating the request by itself would keep waking the vehicle. The FordPass app always asks for 10 minutes, and nobody has tried longer.

## Which apps can connect

An app registers itself, either with a published ID (Client ID Metadata Document) or through dynamic client registration. It has to use the authorization code flow with PKCE (S256). The answer can go to:

| Where the app takes the answer | Accepted |
|---|---|
| An `https://` address that the app registered | Yes, if it matches exactly |
| `http://localhost`, `http://127.0.0.1` or `http://[::1]` | Yes, on any port |
| An app's own link type, such as `cursor://` or `myapp://` | No. An app can list one next to an address above, but can't use it |
| Any other `http://` address | No |

**A forwarding page can get stuck.** After you select **Connect**, Chrome and Edge let the page go on only to the address that the app registered. If that address forwards to another host or opens an app, the browser stops there and nothing seems to happen. This concerns two apps:

- **Cursor**, now called Grok Build, when it signs in through `www.cursor.com`. The `CLIENT_ID` in our steps is Cursor's own published ID. With an ID set, its desktop app takes the answer at `localhost` instead. Its website and its phone app can't connect this way.
- **VS Code**, but only when it can't use its usual port, 33418, and signs in through `vscode.dev`. Close what uses the port and try again.

**What has been tried,** in December 2026, against a copy of the server with a mock Ford: Codex 0.180.0 and Claude Code 2.1.357 connected with the commands in the README. For the Claude app, ChatGPT, Cursor and VS Code, only their registration and return address were tried, in Chrome, and not the apps themselves. Their steps come from their own help pages.

## Who is who

An account belongs to a user ID in Ford's directory. The server gets it from Ford's sign-in service, in the answer to the login code, and never from anything typed or pasted. The pasted link only carries the code. It works once, and only in the browser that started the sign-in, which holds the PKCE verifier and `state` in an encrypted cookie.

If Ford's answer has no such ID, was meant for another app, or has expired, nobody is signed in and nothing is stored.

People who share a FordPass account share the account here. Anyone who can sign in to your FordPass account, and any agent that controls your signed-in browser, can do whatever you can.

## What is stored

| Data | How |
|---|---|
| Ford's tokens | Encrypted with AES-256-GCM, with a key that whoever runs the server doesn't have. See [below](#who-can-open-fords-tokens) |
| Vehicle names and VINs, connected agents, the last 50 commands, with the options they asked for, such as a zone or a charge limit, and for climate settings what Ford showed then | In the user's own Durable Object, not encrypted by this server |
| Vehicle status, including location | Not stored |
| Your Ford password | Never reaches the server |

An agent's token leads to one user's object only. Ford's tokens go only to Ford and its vehicle service, Autonomic. **Delete my data** on the settings page erases the account. Text that comes from Ford is reduced to known words, numbers and short labels marked as untrusted before an agent sees it.

## Who can open Ford's tokens

Only a browser that is signed in, or an agent that is connected, and only together with the server's `TOKEN_KEY`:

- Each sign-in with Ford makes a new random key, and Ford's tokens are encrypted with it.
- Every browser and agent has a secret of its own. The browser's is in its session cookie, and the agent's is inside its access. The server keeps only a hash of the cookie's secret, and the agent's is stored encrypted with a key that only the agent's own OAuth tokens open.
- The key to Ford's tokens is stored once for each of them, encrypted so that only their secret opens it (X25519, HKDF and AES-256-GCM).

So the stored data and `TOKEN_KEY` together don't open the tokens. If every browser is signed out and every agent disconnected, nobody can open them any more, and the user signs in with Ford again.

**What this can't do.** The server has to use a token in the clear while it talks to Ford for you, so for that moment it is in the server's memory. Whoever runs the server could deploy changed code that catches it, or the browser's or agent's secret. The code at `/source` comes from the same build as the server, but a page can't prove that. If you want to rule that out, run your own copy.

What else is stored, such as VINs and the last commands, is not protected this way.

## Limits

They protect Ford accounts from being locked, the vehicle's 12 V battery, and the free plan's quotas. The numbers are in `src/limits.ts` and `src/user.ts`.

| What | Limit |
|---|---|
| Reading vehicle data | 30 an hour per user |
| Commands | 20 an hour per user, 5 waiting for an answer at a time |
| `refresh_vehicle` and `refresh_pro_power` together | 24 a day per vehicle |
| Ford sign-ins | 20 an hour and 50 a day per network, 300 a day in total, 10 an hour per Ford account |
| New agent registrations | 20 an hour and 50 a day per network, 200 a day in total |
| Pages that ask whether to connect an agent | 20 an hour and 40 a day per user, 200 a day in total |
| Token requests | 300 in 10 minutes and 600 a day per network, 20 a day per agent, 80 a day per user |
| Token requests that aren't from a connected agent | 2,000 a day in total |
| Size of a request | 64 KB, or 16 KB for registrations and token requests |

A network is one IPv4 address, or one IPv6 /64. Past a limit, the server answers with status 429 and says when to try again.

Some limits are shared, and that has a price:

- Someone with many addresses could use up a day's sign-ins or registrations, and a few accounts together could use up a day's connection pages. Nobody new could sign in or connect that day. Agents already connected keep working.
- Many accounts together could still use up the free plan's KV writes. Then connected agents can't renew their access either, and stop within 4 hours.
- Web-based agents may share their provider's addresses, so many of their users together can reach a limit for one network.
- Deleting an account also resets the limits that are counted in it.

## Protocol

The server speaks MCP versions 2025-03-26 to 2025-11-25 and 2026-07-28. Only the last one lets it have the app ask the user something.
