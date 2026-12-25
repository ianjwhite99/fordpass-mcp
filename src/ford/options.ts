/**
 * What the commands take besides a vehicle: reading it from a tool call, and saying it in words.
 *
 * The values are the ones that ha-fordpass offers (Apache-2.0, see ../../NOTICE) at commit
 * 03b00325f7601114abbf167cb6d3351da3619f7a: `const_shared.py` (`ZONE_LIGHTS_*`, `HONK_AND_FLASH`,
 * `ELVEH_TARGET_CHARGE_OPTIONS`) and `const_tags.py` (`GLOBAL_AC_CURRENT_LIMIT`).
 */
import type { Command } from "./api";
import { type Changes, changesInWords, CLIMATE_ARGS, readChanges } from "./climate";

/** A command's checked arguments. Always in the same order, so equal ones are equal as JSON. */
export type Options = Record<string, string>;

interface Arg {
  name: string;
  about: string;
  required: boolean;
  values?: string[];
}

interface Spec {
  args: Arg[];
  /** The options, or what is wrong with them. */
  read: (args: Record<string, string>) => Options | string;
  words: (o: Options) => string;
}

const MIN_AMPS = 5;
const MAX_AMPS = 48;

const textOf = (args: Record<string, string>, name: string): string => (args[name] ?? "").trim().toLowerCase();

/** A command with one argument that takes one of a few words. `otherwise` is what leaving it out means, if that is allowed. */
function choice(name: string, values: string[], about: string, words: (value: string) => string, otherwise?: string): Spec {
  return {
    args: [{ name, about, required: otherwise === undefined, values }],
    read: (args) => {
      const value = textOf(args, name) || otherwise;
      return value !== undefined && values.includes(value) ? { [name]: value } : `\`${name}\` must be one of ${values.join(", ")}`;
    },
    words: (o) => words(o[name] ?? ""),
  };
}

/** Below 80 % Ford takes only full tens. */
const LIMITS = ["50", "60", "70", "80", "85", "90", "95", "100"];

const CHARGING: Spec = {
  args: [
    { name: "charge_limit", required: false, values: LIMITS, about: "Where charging stops, in percent. It sets the limit for AC and DC charging and the reserve together. Leave it out to keep it as it is." },
    { name: "current_amps", required: false, about: `The most current to charge with on AC, in whole amperes from ${MIN_AMPS} to ${MAX_AMPS}. Leave it out to keep it as it is.` },
  ],
  read: (args) => {
    const limit = textOf(args, "charge_limit").replace(/ ?%$/, "");
    const amps = textOf(args, "current_amps").replace(/ ?a$/, "");
    if (limit && !LIMITS.includes(limit)) return `\`charge_limit\` must be one of ${LIMITS.join(", ")}`;
    if (amps && !(/^\d{1,2}$/.test(amps) && Number(amps) >= MIN_AMPS && Number(amps) <= MAX_AMPS)) return `\`current_amps\` must be a whole number from ${MIN_AMPS} to ${MAX_AMPS}`;
    if (!limit && !amps) return "name at least one setting to change";
    return { ...(limit && { charge_limit: limit }), ...(amps && { current_amps: String(Number(amps)) }) };
  },
  words: (o) => [
    o["charge_limit"] && `limit ${o["charge_limit"]} % for AC, DC and the reserve`, o["current_amps"] && `AC current at most ${o["current_amps"]} A`,
  ].filter(Boolean).join(", "),
};

const SPECS: Partial<Record<Command, Spec>> = {
  set_climate_settings: { args: CLIMATE_ARGS, read: (args) => readChanges(args) as Options | string, words: (o) => changesInWords(o as Changes) },
  horn_and_lights: choice("seconds", ["1", "3", "5"], "For how long, in seconds. 3 if you leave it out.", (v) => `${v} s`, "3"),
  zone_lighting: choice("zone", ["all", "front", "rear", "driver", "passenger", "off"], "Which lights to turn on: all of them, or only those at the front, the rear, the driver's side or the passenger's side. `off` turns all of them off.", (v) => v),
  set_charging_settings: CHARGING,
  trailer_light_check: choice("action", ["start", "stop"], "Whether to start or stop the check.", (v) => v),
  set_guard_mode: choice("state", ["on", "off"], "Whether to turn guard mode on or off.", (v) => v),
};

export const argsOf = (tool: Command): Arg[] => SPECS[tool]?.args ?? [];

/** What a call of this command asks for, nothing for a command without options, or what is wrong with it. */
export const readOptions = (tool: Command, args: Record<string, string>): Options | string => SPECS[tool]?.read(args) ?? {};

/** The options in words, for the question to the user. Empty for a command without any. */
export const optionsInWords = (tool: Command, o: Options): string => SPECS[tool]?.words(o) ?? "";

export const sameOptions = (a: Options, b: Options | string): boolean => JSON.stringify(a) === JSON.stringify(b);
