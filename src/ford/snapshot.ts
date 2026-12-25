/**
 * The vehicle state that Ford's websocket sends in pieces: merging the pieces, and summarising them.
 *
 * The merge rules and the metric names and units are from ha-fordpass (Apache-2.0, see ../../NOTICE).
 */

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A successful command state carries fresh metrics, but only for this long. */
const STATE_MAX_AGE_S = 600;
/** A time-to-full older than this belongs to an earlier charging session. */
const CHARGE_TIME_MAX_AGE_S = 7200;
const LABEL_MAX_CHARS = 40;
/** More warnings than this at once say no more than this many do. */
const MAX_OTHER_WARNINGS = 30;

/**
 * Words from Ford reach an AI agent only if they are on one of these lists; any other becomes
 * `UNRECOGNIZED`. Ford documents none of them: these are the ones ha-fordpass handles, plus likely
 * ones that nobody has confirmed.
 */
const OPEN_STATES = ["OPEN", "CLOSED", "AJAR", "PARTIALLY_OPEN", "UNKNOWN", "INVALID"];
const LOCK_STATES = ["LOCKED", "UNLOCKED", "DOUBLE_LOCKED", "PARTIALLY_LOCKED", "UNKNOWN", "INVALID"];
const IGNITION_STATES = ["OFF", "ON", "RUN", "START", "ACCESSORY", "UNKNOWN", "INVALID"];
const ALARM_STATES = ["ARMED", "DISARMED", "PREARMED", "ACTIVE", "TRIGGERED", "OFF", "UNKNOWN", "INVALID"];
const LEVEL_STATES = ["NORMAL", "LOW", "HIGH", "WARNING", "CRITICAL", "FAULT", "UNKNOWN", "INVALID"];
const PLUG_STATES = ["CONNECTED", "DISCONNECTED", "CHARGING", "CHARGINGAC", "UNKNOWN", "INVALID"];
const CHARGE_STATES = [
  "NOT_READY", "READY", "SCHEDULED", "IN_PROGRESS", "PAUSED", "STOPPED", "COMPLETED", "FAULT", "STATION_NOT_DETECTED",
  "NOT_CHARGING", "UNKNOWN", "INVALID",
];
const POWER_TYPES = ["AC_BASIC", "AC_SMART", "DC_FAST", "DC_COMBO", "NONE", "UNKNOWN", "INVALID"];
const DIESEL_FILTER_STATES = ["NORMAL_OPERATION", "CLEANING_IN_PROGRESS", "AT_LIMIT", "OVER_LIMIT", "OVERLOADED", "UNKNOWN", "INVALID"];
/** Owners saw `OK`, `DCACBOVERCURRENT` (the bed outlets were overloaded), `HIGH`, `LOW` and `OFF`: docs/how-it-works.md has the sources. */
const PRO_POWER_STATES = ["OK", "DCACBOVERCURRENT", "HIGH", "LOW", "ON", "OFF", "NONE", "NO_FAULT", "FAULT", "UNKNOWN", "INVALID"];
/** An F-150 Lightning reported `Dual_2400WAnd7200W`. */
const PRO_POWER_HARDWARE = ["DUAL_2400WAND7200W", "UNKNOWN", "INVALID"];

/** The warnings whose Ford name is known, so that they can be named outside `untrusted_text`. */
const WARNINGS = new Map([
  ["dieselExhaustFluidLow", "diesel_exhaust_fluid_low"],
  ["dieselExhaustFluidSystemFault", "diesel_exhaust_fluid_system_fault"],
  ["dieselExhaustOverTemp", "diesel_exhaust_over_temp"],
]);

/** Ford's custom events. The first one is about the work lights or about Pro Power, and doesn't say which. */
const POWER_MODE_EVENT = "pttb-power-mode-change-event";
const PRO_POWER_EVENT = "pttb-update-status-event";

/** Doors, windows and wheels. */
const PLACES = [
  "all_doors", "front_left", "front_right", "rear_left", "rear_right", "rear_left_inner", "rear_left_outer",
  "rear_right_inner", "rear_right_outer", "unspecified_front", "unspecified_rear", "tailgate", "inner_tailgate",
  "frunk", "trunk", "sunroof",
];
const SIDES = ["driver", "passenger", "unknown"];

/** An own property of an object, else undefined. */
export function get(v: Json | undefined, key: string): Json | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) && Object.hasOwn(v, key) ? v[key] : undefined;
}

const entriesOf = (v: Json | undefined): [string, Json][] =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? Object.entries(v) : [];

/** A number that JSON can hold again: `JSON.parse` turns `1e999` into Infinity. */
const finite = (v: Json | undefined): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** The text of a string or a number. Ford is not consistent about which one it sends. */
export function textIn(v: Json | undefined, key: string): string {
  const x = get(v, key);
  return typeof x === "number" ? String(x) : typeof x === "string" ? x : "";
}

/**
 * Text that a person or Ford wrote, cut down to a short label: letters, digits, spaces and `-_.&'`.
 * That keeps it from breaking out of quotes or adding lines, but it can still hold words, so whoever
 * shows it must mark it as untrusted.
 */
export function label(text: string): string {
  // À to ɏ, without × and ÷: every supported region writes with these letters.
  const kept = Array.from(text).filter((c) => /^[A-Za-z0-9 \-_.&'\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F]$/.test(c));
  return kept.slice(0, LABEL_MAX_CHARS).join("").trim();
}

/** `text` if it is on the list, in the list's spelling. */
function known(text: string, list: string[]): string {
  const upper = text.toUpperCase();
  return list.includes(upper) ? upper : "UNRECOGNIZED";
}

export type Message = { kind: "skip" } | { kind: "error"; code: number } | { kind: "data"; data: Json };

/** `error`: Ford ends the connection after this. `skip`: a heartbeat, a status code or something unreadable. */
export function parse(text: string): Message {
  let v: Json;
  try {
    v = JSON.parse(text) as Json;
  } catch {
    return { kind: "skip" };
  }
  if (get(v, "_httpStatus") !== undefined) return { kind: "skip" };
  const error = get(v, "_error");
  if (error !== undefined) {
    const code = get(error, "code");
    return { kind: "error", code: typeof code === "number" && Number.isInteger(code) && code >= 0 ? code : 0 };
  }
  const data = get(v, "_data");
  return data === undefined ? { kind: "skip" } : { kind: "data", data };
}

export const isSuccess = (toState: string): boolean => toState === "SUCCESS" || toState === "COMMAND_SUCCEEDED_ON_DEVICE";

function secondsIn(v: Json | undefined, key: string): number | null {
  const text = textIn(v, key);
  if (!/^\d{4}-\d\d-\d\d[Tt ]\d\d:\d\d:\d\d(\.\d+)?([Zz]|[+-]\d\d:\d\d)$/.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

const isoTime = (seconds: number): string => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

/**
 * `driver_front` for a door Ford calls `UNSPECIFIED_FRONT` on side `DRIVER`, else its own name.
 * `other` for a name or side that isn't on the lists.
 */
function place(entry: Json, key: string): string {
  const name = textIn(entry, key).toLowerCase();
  const side = textIn(entry, "vehicleSide").toLowerCase();
  if (!PLACES.includes(name) || (side && !SIDES.includes(side))) return "other";
  return side && name.startsWith("unspecified_") ? `${side}_${name.slice("unspecified_".length)}` : name;
}

type Group = Record<string, Json>;

const some = (g: Group): Group | undefined => (Object.keys(g).length > 0 ? g : undefined);

export class Snapshot {
  private readonly metrics = new Map<string, Json>();
  private readonly custom = new Map<string, Json>();
  private readonly events = new Map<string, Json>();
  /** Unix seconds. */
  private updatedAt: number | null = null;

  /** Merges one message's data. Returns whether it held metrics; events alone don't count. `now` is in Unix seconds. */
  apply(data: Json, now: number): boolean {
    const states = get(data, "states");
    this.applyStates(states, now);
    this.applyStates(get(states, "commands"), now);
    this.updatedAt = secondsIn(data, "updateTime") ?? this.updatedAt;
    for (const [name, event] of entriesOf(get(get(data, "events"), "customEvents"))) this.events.set(name, event);
    const metrics = get(data, "metrics");
    this.merge(metrics);
    return entriesOf(metrics).length > 0;
  }

  private applyStates(states: Json | undefined, now: number): void {
    for (const [, state] of entriesOf(states)) {
      const at = secondsIn(state, "timestamp");
      if (at !== null && now - at > STATE_MAX_AGE_S) continue;
      const value = get(state, "value");
      if (isSuccess(textIn(value, "toState").toUpperCase())) this.merge(get(value, "metrics"));
    }
  }

  /** A metric replaces its older self, but custom ones are merged entry by entry. */
  private merge(metrics: Json | undefined): void {
    for (const [key, value] of entriesOf(metrics)) {
      if (key === "customMetrics") for (const [k, v] of entriesOf(value)) this.custom.set(k, v);
      else this.metrics.set(key, value);
    }
  }

  private value(metric: string): Json | undefined {
    return get(this.metrics.get(metric), "value");
  }

  private number(metric: string): number | undefined {
    return finite(this.value(metric));
  }

  private word(metric: string, list: string[]): string | undefined {
    const v = this.value(metric);
    return typeof v === "string" ? known(v, list) : undefined;
  }

  /** ha-fordpass reads both names. */
  private outsideTemperature(): number | undefined {
    return this.number("ambientTemp") ?? this.number("outsideTemperature");
  }

  /** The entries of a per-door, per-window or per-wheel metric. */
  private entries(metric: string): Json[] {
    const m = this.metrics.get(metric);
    return Array.isArray(m) ? m : [];
  }

  private numbersByPlace(metric: string, key: string): Group {
    const out: Group = {};
    for (const e of this.entries(metric)) {
      const v = finite(get(e, "value"));
      if (v !== undefined) out[place(e, key)] = v;
    }
    return out;
  }

  private wordsByPlace(metric: string, key: string, list: string[]): Group {
    const out: Group = {};
    for (const e of this.entries(metric)) {
      const v = get(e, "value");
      if (typeof v === "string") out[place(e, key)] = known(v, list);
    }
    return out;
  }

  /**
   * Null when Ford reports no usable lock state. Doors with an unknown state or a mechanical latch
   * don't count, and a locked `ALL_DOORS` settles it.
   */
  private locked(): boolean | null {
    let result: boolean | null = null;
    for (const e of this.entries("doorLockStatus")) {
      const state = textIn(e, "value").toUpperCase();
      if (state === "LOCKED" || state === "DOUBLE_LOCKED") {
        if (textIn(e, "vehicleDoor").toUpperCase() === "ALL_DOORS") return true;
        result ??= true;
        continue;
      }
      const mechanical = textIn(get(e, "tags"), "DOOR_LATCH_TYPE").toUpperCase() === "MECHANICAL";
      if (state && state !== "UNKNOWN" && state !== "INVALID" && !mechanical) result = false;
    }
    return result;
  }

  /** A window is a range of how far it is open, and only 0 to 0 is closed. */
  private windows(): Group {
    const out = this.wordsByPlace("windowStatus", "vehicleWindow", OPEN_STATES);
    for (const e of this.entries("windowStatus")) {
      const range = get(get(e, "value"), "doubleRange");
      if (range === undefined) continue;
      const open = ["lowerBound", "upperBound"].some((bound) => {
        const b = get(range, bound);
        return typeof b === "number" && b !== 0;
      });
      out[place(e, "vehicleWindow")] = open ? "OPEN" : "CLOSED";
    }
    return out;
  }

  /**
   * Ford may never report the end of a remote start, so the countdown is run down from its own time.
   * ha-fordpass takes the countdown to be in seconds.
   */
  private remoteStart(now: number): Group {
    const v = this.number("remoteStartCountdownTimer");
    if (v === undefined) return {};
    const total = Math.max(Math.trunc(v), 0);
    const at = secondsIn(this.metrics.get("remoteStartCountdownTimer"), "updateTime");
    const left = at === null ? total : Math.min(Math.max(total - (now - at), 0), total);
    return { active: left > 0, remaining_s: left };
  }

  private battery12v(): Group {
    const primary = (metric: string) => ["", "PRIMARY_BATTERY"].includes(textIn(this.metrics.get(metric), "vehicleBattery").toUpperCase());
    return group({
      percent: this.number("batteryStateOfCharge"),
      voltage_v: primary("batteryVoltage") ? this.number("batteryVoltage") : undefined,
      load_status: primary("batteryLoadStatus") ? this.word("batteryLoadStatus", LEVEL_STATES) : undefined,
    });
  }

  private position(): Group {
    const at = get(this.value("position"), "location");
    const lat = finite(get(at, "lat"));
    const lon = finite(get(at, "lon"));
    return lat !== undefined && lon !== undefined ? { lat, lon } : {};
  }

  /** A custom metric's key has a prefix that differs between vehicles. */
  private customNumber(name: string): number | undefined {
    for (const [key, m] of this.custom) {
      const v = finite(get(m, "value"));
      if (key.includes(name) && v !== undefined) return v;
    }
    return undefined;
  }

  /** Whether the vehicle sent this custom metric as a number, which shows that it has the feature. */
  reports(customName: string): boolean {
    return this.customNumber(customName) !== undefined;
  }

  /** One entry of a custom event: `{stringValue}` or `{longValue}`. */
  private oem(event: string, key: string): Json | undefined {
    return get(get(this.events.get(event), "oemData"), key);
  }

  /**
   * Which work lights are on. Ford reports them only in an event, zone by zone, and leaves out zones.
   * Undefined when the zones don't add up to one of the choices, because a guess would look like a fact.
   * Never "off": the same event says `Off` when Pro Power's generator mode ends, whatever the lights do.
   */
  private zoneLights(): string | undefined {
    const mode = textIn(this.oem(POWER_MODE_EVENT, "current_power_mode"), "stringValue").toUpperCase();
    if (mode !== "ON") return undefined;
    const zones: boolean[] = [];
    for (const n of [1, 2, 3, 4]) {
      const zone = this.oem(POWER_MODE_EVENT, `zone_${n}_active_power_status`);
      const word = textIn(zone, "stringValue").toUpperCase();
      if (word !== "ON" && word !== "OFF" && get(zone, "stringValue") !== undefined) return undefined;
      zones.push(word === "ON");
    }
    const [front, rear, driver, passenger] = zones;
    if ((front || rear) && (driver || passenger)) return "all";
    const on = ["front", "rear", "driver", "passenger"].filter((_, i) => zones[i]);
    return on.length === 1 ? on[0] : undefined;
  }

  /**
   * The latest change of Pro Power's mode, which Ford sends without a refresh. `On` is left out, because that is what
   * the event says about the lights: the modes that owners saw are `High`, `Low` and `Off`.
   * An `Off` can still be about the lights.
   */
  private proPowerModeChange(): Group {
    const word = get(this.oem(POWER_MODE_EVENT, "current_power_mode"), "stringValue");
    const mode = typeof word === "string" ? known(word, PRO_POWER_STATES) : "ON";
    if (mode === "ON") return {};
    const at = secondsIn(this.events.get(POWER_MODE_EVENT), "updateTime");
    return group({ updated_at: at === null ? undefined : isoTime(at), mode });
  }

  private proPower(): Group {
    const state = (key: string): Json | undefined => {
      const entry = this.oem(PRO_POWER_EVENT, key);
      const v = get(entry, "stringValue") ?? get(entry, "longValue");
      return typeof v === "string" ? known(v, PRO_POWER_STATES) : finite(v);
    };
    // A 64-bit number may come as a string of digits, because JSON can't hold all of them.
    const amount = (key: string): number | undefined => {
      const v = get(this.oem(PRO_POWER_EVENT, key), "longValue");
      return typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : finite(v);
    };
    const hardware = get(this.oem(PRO_POWER_EVENT, "hardware_config"), "stringValue");
    const readings = group({
      fault_status: state("fault_status"),
      mode: state("current_power_mode"),
      bed_status: state("bed_power_status"),
      frunk_status: state("frunk_power_status"),
      outlet_a_w: amount("outlet_a_usage_status"),
      outlet_b_w: amount("outlet_b_usage_status"),
      cabin_and_frunk_w: amount("frunk_outlet_power_output"),
      // Nobody names the unit of these two.
      bed_max_usage: amount("ab_combined_max_usage"),
      cabin_and_frunk_max_usage: amount("frunk_cabin_max_usage"),
      hardware: typeof hardware === "string" ? known(hardware, PRO_POWER_HARDWARE) : undefined,
    });
    const at = secondsIn(this.events.get(PRO_POWER_EVENT), "updateTime");
    return some(readings) && at !== null ? { updated_at: isoTime(at), ...readings } : readings;
  }

  /** The warning lights by Ford's names. ha-fordpass finds them in the metric itself, pyfordpass under its `value`. */
  private indicators(): [string, Json][] {
    const inner = entriesOf(this.value("indicators"));
    return inner.length > 0 ? inner : entriesOf(this.metrics.get("indicators"));
  }

  private indicator(name: string): boolean | undefined {
    const v = get(this.indicators().find(([n]) => n === name)?.[1], "value");
    return typeof v === "boolean" ? v : undefined;
  }

  /** The warnings by a name from the list, and Ford's own names of the others that are on. */
  private warnings(): { warnings?: Group; other: string[] } {
    const on: string[] = [];
    const other: string[] = [];
    let off = 0;
    let unreadable = 0;
    let seen = false;
    for (const [name, indicator] of this.indicators()) {
      const v = get(indicator, "value");
      if (v === undefined) continue;
      seen = true;
      if (v === false) off++;
      else if (v !== true) unreadable++;
      else {
        const word = WARNINGS.get(name);
        if (word) on.push(word);
        else other.push(label(name));
      }
    }
    const names = other.filter(Boolean).slice(0, MAX_OTHER_WARNINGS);
    return seen ? { warnings: { on, off, ...(unreadable > 0 && { unreadable }) }, other: names } : { other: names };
  }

  private ev(): Group {
    const plug = this.word("xevPlugChargerStatus", PLUG_STATES);
    const plugged = plug === "DISCONNECTED" ? false : plug === "CONNECTED" || plug === "CHARGING" || plug === "CHARGINGAC" ? true : undefined;
    const measured = secondsIn(this.metrics.get("xevBatteryTimeToFullCharge"), "updateTime");
    const old = measured !== null && this.updatedAt !== null && this.updatedAt - measured > CHARGE_TIME_MAX_AGE_S;
    return group({
      soc_percent: this.number("xevBatteryStateOfCharge"),
      range_km: this.number("xevBatteryRange"),
      plugged,
      plug_status: plug,
      charging_status: this.word("xevBatteryChargeDisplayStatus", CHARGE_STATES),
      charging_type: this.word("xevChargeStationPowerType", POWER_TYPES),
      time_to_full_min: old ? undefined : this.number("xevBatteryTimeToFullCharge"),
      target_soc_ac_percent: this.customNumber("custom:global-ac-target-soc"),
      target_soc_dc_percent: this.customNumber("custom:global-dc-target-soc"),
      ac_current_limit_a: this.customNumber("custom:global-ac-current-limit"),
    });
  }

  /**
   * One object, holding only numbers, times and words from the lists above. Everything but `vin` and
   * `locked` is left out when Ford did not send it.
   */
  toJson(vin: string, now: number): Group {
    const hood = this.word("hoodStatus", OPEN_STATES);
    return group({
      vin,
      updated_at: this.updatedAt === null ? undefined : isoTime(this.updatedAt),
      locked: this.locked(),
      door_locks: some(this.wordsByPlace("doorLockStatus", "vehicleDoor", LOCK_STATES)),
      doors: some(group({ ...this.wordsByPlace("doorStatus", "vehicleDoor", OPEN_STATES), hood })),
      windows: some(this.windows()),
      ignition: this.word("ignitionStatus", IGNITION_STATES),
      remote_start: some(this.remoteStart(now)),
      odometer_km: this.number("odometer"),
      fuel_percent: this.number("fuelLevel"),
      fuel_range_km: this.number("fuelRange"),
      battery_12v: some(this.battery12v()),
      tyre_pressures_kpa: some(this.numbersByPlace("tirePressure", "vehicleWheel")),
      tyre_statuses: some(this.wordsByPlace("tirePressureStatus", "vehicleWheel", LEVEL_STATES)),
      outside_temperature_c: this.outsideTemperature(),
      alarm: this.word("alarmStatus", ALARM_STATES),
      position: some(this.position()),
      ev: some(this.ev()),
      zone_lights: this.zoneLights(),
      pro_power: some(this.proPower()),
      pro_power_mode_change: some(this.proPowerModeChange()),
    });
  }

  /**
   * How the vehicle itself is doing. Like `toJson`, but `untrusted_text` holds words that Ford chose:
   * the names of its warnings aren't documented, so one that isn't on the list can only be shown as it is.
   */
  healthJson(vin: string): Group {
    const { warnings, other } = this.warnings();
    return group({
      vin,
      updated_at: this.updatedAt === null ? undefined : isoTime(this.updatedAt),
      oil_life_percent: this.number("oilLifeRemaining"),
      engine_oil_temperature_c: this.number("engineOilTemp"),
      coolant_temperature_c: this.number("engineCoolantTemp"),
      outside_temperature_c: this.outsideTemperature(),
      diesel_exhaust_fluid: some(group({
        level_percent: this.number("dieselExhaustFluidLevel"),
        // Nobody names the unit. Ford's other ranges are in km, so this one is assumed to be too.
        range_km: this.number("dieselExhaustFluidLevelRangeRemaining"),
        low: this.indicator("dieselExhaustFluidLow"),
        system_fault: this.indicator("dieselExhaustFluidSystemFault"),
      })),
      diesel_filter: some(group({
        status: this.word("dieselExhaustFilterStatus", DIESEL_FILTER_STATES),
        soot_percent: this.number("dieselParticulateFilterSootLevel"),
        exhaust_too_hot: this.indicator("dieselExhaustOverTemp"),
      })),
      battery_12v: some(this.battery12v()),
      tyre_statuses: some(this.wordsByPlace("tirePressureStatus", "vehicleWheel", LEVEL_STATES)),
      warnings,
      untrusted_text: other.length > 0 ? { other_warnings_on: other } : undefined,
    });
  }
}

/** Leaves out what Ford did not send. */
function group(fields: Record<string, Json | undefined>): Group {
  return Object.fromEntries(Object.entries(fields).filter((f): f is [string, Json] => f[1] !== undefined));
}
