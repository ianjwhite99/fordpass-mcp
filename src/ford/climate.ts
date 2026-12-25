/**
 * The settings for remote climate control that Ford keeps for a vehicle: reading, changing and describing them.
 *
 * The names and values are from ha-fordpass (Apache-2.0, see ../../NOTICE) at commit
 * 03b00325f7601114abbf167cb6d3351da3619f7a: `fordpass_handler.py` (`get_rcc_state`, `set_rcc_int`), `const_shared.py`
 * (`RCC_SEAT_OPTIONS_FULL`, `RCC_TEMPERATURES_CELSIUS`) and `select.py`, which sends `HI` and `LO` in capitals.
 */
import { FordError } from "./auth";
import { get, type Json, textIn } from "./snapshot";

/** Each value as a tool takes it, and as Ford writes it. */
const SWITCH: Record<string, string> = { off: "Off", on: "On" };
const SEAT: Record<string, string> = {
  off: "Off", heat_1: "Heated1", heat_2: "Heated2", heat_3: "Heated3", cool_1: "Cooled1", cool_2: "Cooled2", cool_3: "Cooled3",
};

/** The settings by the name of their argument. `values` is null for the temperature. */
const SETTINGS = {
  temperature: { ford: "SetPointTemp_Rq", title: "cabin temperature", values: null },
  heated_windshield: { ford: "RccHeatedWindshield_Rq", title: "heated windshield", values: SWITCH },
  rear_defrost: { ford: "RccRearDefrost_Rq", title: "rear defrost", values: SWITCH },
  heated_steering_wheel: { ford: "RccHeatedSteeringWheel_Rq", title: "heated steering wheel", values: SWITCH },
  front_left_seat: { ford: "RccLeftFrontClimateSeat_Rq", title: "front left seat", values: SEAT },
  front_right_seat: { ford: "RccRightFrontClimateSeat_Rq", title: "front right seat", values: SEAT },
  rear_left_seat: { ford: "RccLeftRearClimateSeat_Rq", title: "rear left seat", values: SEAT },
  rear_right_seat: { ford: "RccRightRearClimateSeat_Rq", title: "rear right seat", values: SEAT },
} as const;
type Setting = keyof typeof SETTINGS;
const NAMES = Object.keys(SETTINGS) as Setting[];

/** The settings to change, with the values as Ford writes them. Always in the order of `SETTINGS`, so equal ones are equal as JSON. */
export type Changes = Partial<Record<Setting, string>>;

/** All of a vehicle's settings, as Ford sent them. Also those that nothing here knows, because a write replaces them all. */
export type Profile = Json[];

const MIN_C = 16;
const MAX_C = 30;
const TEMPERATURE_HELP = "a number with its unit, from 61 F to 86 F or 16 C to 30 C, such as `72 F` or `22.5 C`, or `low` or `high`";

/** The arguments of the tool that changes the settings. */
export const CLIMATE_ARGS = NAMES.map((name) => {
  const { title, values } = SETTINGS[name];
  return {
    name, required: false,
    about: values ? `The ${title}. Leave it out to keep it as it is.`
      : `The ${title}: ${TEMPERATURE_HELP}. Ford keeps steps of 0.5 C, so it is rounded to one. Leave it out to keep it as it is.`,
    ...(values && { values: Object.keys(values) }),
  };
});

/** As Ford writes it, or null if it isn't one that Ford takes. */
function temperature(text: string): string | null {
  if (text === "low" || text === "high") return text === "low" ? "LO" : "HI";
  const [, number, unit] = /^(\d{1,3}(?:\.\d+)?) ?°? ?([cf])$/.exec(text) ?? [];
  if (!number) return null;
  const celsius = Math.round((unit === "f" ? (Number(number) - 32) / 1.8 : Number(number)) * 2) / 2;
  return celsius >= MIN_C && celsius <= MAX_C ? celsius.toFixed(1).replace(".", "_") : null;
}

/** The changes that a tool call asks for, or what is wrong with it. An empty text counts as left out. */
export function readChanges(args: Record<string, string>): Changes | string {
  const changes: Changes = {};
  for (const name of NAMES) {
    const text = (args[name] ?? "").trim().toLowerCase();
    if (!text) continue;
    const { values } = SETTINGS[name];
    const value = !values ? temperature(text) : Object.hasOwn(values, text) ? values[text]! : null;
    if (value === null) return `\`${name}\` must be ${values ? `one of ${Object.keys(values).join(", ")}` : TEMPERATURE_HELP}`;
    changes[name] = value;
  }
  return Object.keys(changes).length > 0 ? changes : "name at least one setting to change";
}

/** One of Ford's values in words, or null for one that nothing here knows. */
function words(name: Setting, value: string): string | null {
  const { values } = SETTINGS[name];
  const lower = value.toLowerCase();
  if (values) return Object.keys(values).find((v) => values[v]!.toLowerCase() === lower)?.replace("_", " ") ?? null;
  if (lower === "lo" || lower === "hi") return lower === "lo" ? "low" : "high";
  if (!/^\d{1,2}([_.]\d)?$/.test(value)) return null;
  const celsius = Number(value.replace("_", "."));
  return `${celsius} °C (${Number((celsius * 1.8 + 32).toFixed(1))} °F)`;
}

const typeOf = (entry: Json): string => textIn(entry, "preferenceType");
const valueOf = (entry: Json): string => textIn(entry, "preferenceValue");
const find = (profile: Profile, name: Setting): Json | undefined => profile.find((e) => typeOf(e) === SETTINGS[name].ford);

/** The settings in Ford's answer. Throws if it has none, because what the vehicle's others should be is not for this server to make up. */
export function profileIn(body: string): Profile {
  let v: Json;
  try {
    v = JSON.parse(body) as Json;
  } catch {
    throw new FordError("unavailable", "Ford's climate settings are not JSON");
  }
  const profile = get(v, "rccUserProfiles") ?? [];
  if (!Array.isArray(profile)) throw new FordError("unavailable", "Ford's climate settings have an unknown form");
  if (profile.length === 0) {
    throw new FordError("refused", "Ford has no climate settings saved for this vehicle; if it supports them, the user can save some in the FordPass app first");
  }
  return profile;
}

/**
 * The whole profile with only `changes` changed. Throws for a setting that Ford doesn't list for the vehicle, or lists
 * with a value that isn't known here, because then what Ford would take for it isn't known either.
 */
export function merge(profile: Profile, changes: Changes): Profile {
  for (const name of Object.keys(changes) as Setting[]) {
    const entry = find(profile, name);
    const { title } = SETTINGS[name];
    if (entry === undefined) throw new FordError("refused", `Ford lists no ${title} among this vehicle's climate settings, so nothing was sent`);
    if (words(name, valueOf(entry)) === null) throw new FordError("refused", `Ford has a value for the ${title} that this server doesn't know, so nothing was sent`);
  }
  const values = new Map(Object.entries(changes).map(([name, value]) => [SETTINGS[name as Setting].ford as string, value]));
  return profile.map((entry) => {
    const value = values.get(typeOf(entry));
    return value === undefined ? entry : { ...(entry as { [key: string]: Json }), preferenceValue: value };
  });
}

/** What an agent sees of the settings: words from the lists above and numbers, and nothing else that Ford sent. */
export const climateJson = (profile: Profile): Record<string, string> =>
  Object.fromEntries(NAMES.flatMap((name) => {
    const entry = find(profile, name);
    return entry === undefined ? [] : [[name, words(name, valueOf(entry)) ?? "UNRECOGNIZED"]];
  }));

const listed = (settings: Record<string, string>): string =>
  Object.entries(settings).map(([name, value]) => `${SETTINGS[name as Setting].title} ${value}`).join(", ");

/** The changes in words, for the question to the user. */
export const changesInWords = (changes: Changes): string =>
  listed(Object.fromEntries(Object.entries(changes).map(([name, value]) => [name, words(name as Setting, value) ?? "UNRECOGNIZED"])));

/** What Ford shows after it accepted `changes`. That is Ford's copy, so it never says that the vehicle has them. */
export function report(changes: Changes, after: Profile): string {
  const shown = climateJson(after);
  const missing = (Object.keys(changes) as Setting[]).filter((name) => shown[name] !== words(name, changes[name]!));
  const result = missing.length === 0 ? "Ford accepted the change and now shows"
    : `Ford accepted the change but doesn't show it for the ${missing.map((name) => SETTINGS[name].title).join(", ")}. It now shows`;
  return `${result}: ${listed(shown)}. Ford doesn't tell whether the vehicle has applied it`;
}
