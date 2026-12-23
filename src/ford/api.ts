/**
 * The vehicle API: garage, status and commands.
 *
 * The URLs, headers, command names and state names are from ha-fordpass `fordpass_bridge.py`
 * (Apache-2.0, see ../../NOTICE).
 */
import { type FordAuth, FordError, type Session, USER_AGENT } from "./auth";
import { type Net, NetError, type NetResponse, type Socket } from "./net";
import { get, isSuccess, type Json, label, parse, Snapshot, textIn } from "./snapshot";

/** `name` and `model` are free text from outside, cut down to a label but still untrusted. */
export interface Vehicle {
  vin: string;
  name: string;
  model: string;
  /** Four digits, or empty. */
  year: string;
}

/** The commands, with what Ford calls them. */
const KINDS = {
  lock_vehicle: "lock",
  unlock_vehicle: "unlock",
  remote_start: "remoteStart",
  cancel_remote_start: "cancelRemoteStart",
  horn_and_lights: "startPanicCue",
  refresh_vehicle: "statusRefresh",
  charge_start: "startGlobalChargeCommand",
  charge_pause: "pauseGlobalChargeCommand",
  charge_cancel: "cancelGlobalChargeCommand",
} as const;
export type Command = keyof typeof KINDS;

/**
 * How a command that Ford accepted ended. `sent`: there is no confirmation to wait for. `unknown`: no
 * final answer came in time, and it may still happen.
 */
export type Outcome = { state: "done" | "sent" } | { state: "failed" | "unknown"; why: string };

const GARAGE_URL = "https://api.vehicle.ford.com/api/fpcpl-user-garage-service/v1/user/garage";
const COMMAND_URL = "https://api.autonomic.ai/v1/command/vehicles";
/** Charging commands exist only here, and only this one wants a `version`. */
const COMMAND_BETA_URL = "https://api.autonomic.ai/v1beta/command/vehicles";
const SOCKET_URL = "wss://api.autonomic.ai/v1beta/telemetry/sources/fordpass/vehicles";

const STATUS_WAIT_MS = 20_000;
/** Ford splits the state over several messages and marks no last one, so silence marks the end. */
const QUIET_MS = 2000;
export const COMMAND_WAIT_MS = 45_000;

const MAY_STILL_HAPPEN = "the command may still be carried out";

/** A VIN goes into request paths, so nothing but letters and digits passes. */
export const isVin = (s: string): boolean => /^[A-Z0-9]{17}$/.test(s);

const isCharging = (c: Command): boolean => c.startsWith("charge_");

function commandBody(c: Command): string {
  const type = KINDS[c];
  if (isCharging(c)) return JSON.stringify({ tags: {}, type, version: "1.0.1", wakeUp: true });
  return JSON.stringify({ properties: c === "horn_and_lights" ? { duration: 3 } : {}, tags: {}, type, wakeUp: true });
}

export class FordApi {
  constructor(
    private readonly net: Net,
    private readonly auth: Pick<FordAuth, "session" | "endSession">,
    /** Counts one refresh of a vehicle, or throws when it has had too many. */
    private readonly countRefresh: (vin: string) => void,
    /** Unix milliseconds. */
    private readonly nowMs: () => number = Date.now,
  ) {}

  vehicles(): Promise<Vehicle[]> {
    return this.authorized((s) => this.garage(s));
  }

  /** The vehicle's latest known state, with no free text in it. Reading it does not wake the vehicle. */
  status(vin: string): Promise<Record<string, Json>> {
    checkVin(vin);
    return this.authorized((s) => this.readStatus(s, vin));
  }

  /**
   * Sends one command, once, and waits for the vehicle's answer. The caller has already checked that
   * the command is allowed and that the user approved it. `stopped` is asked again right before sending, because
   * renewing the tokens can take long enough for the user to change their mind. It says why not to send, or null.
   */
  run(vin: string, command: Command, stopped: () => string | null = () => null): Promise<Outcome> {
    checkVin(vin);
    return this.authorized((s) => this.attempt(s, vin, command, stopped));
  }

  /**
   * Runs `call`, and once more with refreshed tokens if it returns null, which stands for HTTP 401.
   * Ford did nothing with a request it answered that way, so repeating even a command is safe.
   * A second 401 ends the session: otherwise every later call would send Ford tokens it refuses, and refresh them.
   */
  private async authorized<T>(call: (s: Session) => Promise<T | null>): Promise<T> {
    const first = await call(await this.auth.session(false));
    if (first !== null) return first;
    const renewed = await this.auth.session(true);
    const second = await call(renewed);
    if (second !== null) return second;
    if (!(await this.auth.endSession(renewed))) throw new FordError("unavailable", "the Ford sign-in was renewed while this ran; try again");
    throw new FordError("sign_in", "Ford refused a sign-in that was just refreshed (HTTP 401); sign in to Ford again");
  }

  private async garage(s: Session): Promise<Vehicle[] | null> {
    let r: NetResponse;
    try {
      r = await this.net.send({
        method: "GET",
        url: GARAGE_URL,
        headers: {
          "User-Agent": USER_AGENT, "Content-Type": "application/json", "auth-token": s.ford,
          "Application-Id": s.region.appId, countryCode: s.region.country, locale: s.region.locale,
        },
      });
    } catch (e) {
      throw e instanceof NetError ? new FordError("unavailable", `cannot reach Ford: ${e.why}`) : e;
    }
    if (r.status === 401) return null;
    // 207 is Ford's usual answer here.
    if (r.status !== 200 && r.status !== 207) throw new FordError("unavailable", `Ford answered HTTP ${r.status} for the vehicle list`);
    let list: Json;
    try {
      list = JSON.parse(r.body) as Json;
    } catch {
      throw new FordError("unavailable", "Ford's vehicle list is not JSON");
    }
    if (!Array.isArray(list)) throw new FordError("unavailable", "Ford's vehicle list has an unknown form");
    return list.map(vehicle).filter((v) => v !== null);
  }

  private async openSocket(s: Session, vin: string): Promise<Socket | null> {
    try {
      return await this.net.open(`${SOCKET_URL}/${vin}/ws`, { "User-Agent": USER_AGENT, Authorization: `Bearer ${s.autonomic}` });
    } catch (e) {
      if (!(e instanceof NetError)) throw e;
      if (e.status === 401) return null;
      throw new FordError("unavailable", `cannot open Ford's status connection: ${e.why}`);
    }
  }

  private async readStatus(s: Session, vin: string): Promise<Record<string, Json> | null> {
    const socket = await this.openSocket(s, vin);
    if (!socket) return null;
    try {
      const snapshot = new Snapshot();
      let hasMetrics = false;
      const end = this.nowMs() + STATUS_WAIT_MS;
      for (let left = STATUS_WAIT_MS; left > 0; left = end - this.nowMs()) {
        let text: string | null;
        try {
          text = await socket.next(Math.min(left, hasMetrics ? QUIET_MS : left));
        } catch (e) {
          throw e instanceof NetError ? new FordError("unavailable", `Ford's status connection failed: ${e.why}`) : e;
        }
        if (text === null) break;
        const m = parse(text);
        if (m.kind === "error") {
          if (m.code === 401) return null;
          throw new FordError("unavailable", `Ford's status connection reported error ${m.code}`);
        }
        if (m.kind === "data" && snapshot.apply(m.data, this.nowS())) hasMetrics = true;
      }
      if (!hasMetrics) throw new FordError("unavailable", "Ford sent no vehicle data in time");
      return snapshot.toJson(vin, this.nowS());
    } finally {
      socket.close();
    }
  }

  private nowS(): number {
    return Math.floor(this.nowMs() / 1000);
  }

  private async attempt(s: Session, vin: string, c: Command, stopped: () => string | null): Promise<Outcome | null> {
    // Nothing awaits between the last of these and the request.
    const check = (): void => {
      const why = stopped();
      if (why !== null) throw new FordError("refused", why);
    };
    // Asked here too, so that a command that was stopped doesn't even open a connection.
    check();
    if (c === "horn_and_lights") {
      return this.dispatch(s, vin, c, null);
    }
    // Opened first, so the answer can't arrive before anyone listens.
    const socket = await this.openSocket(s, vin);
    if (!socket) return null;
    try {
      check();
      if (c === "refresh_vehicle") this.countRefresh(vin);
      return await this.dispatch(s, vin, c, socket);
    } finally {
      socket.close();
    }
  }

  /** Sends the command exactly once. */
  private async dispatch(s: Session, vin: string, c: Command, socket: Socket | null): Promise<Outcome | null> {
    const base = isCharging(c) ? COMMAND_BETA_URL : COMMAND_URL;
    let r: NetResponse;
    try {
      r = await this.net.send({
        method: "POST",
        url: `${base}/${vin}/commands`,
        headers: { "User-Agent": USER_AGENT, "Content-Type": "application/json", Authorization: `Bearer ${s.autonomic}` },
        body: commandBody(c),
      });
    } catch (e) {
      if (!(e instanceof NetError)) throw e;
      return { state: "unknown", why: `the connection failed while sending (${e.why}); ${MAY_STILL_HAPPEN}` };
    }
    if (r.status === 401) return null;
    if (r.status >= 400 && r.status < 500) throw new FordError("refused", `Ford refused the command (HTTP ${r.status})`);
    // A gateway can fail after it passed the command on.
    if (r.status >= 500) return { state: "unknown", why: `Ford answered HTTP ${r.status}; ${MAY_STILL_HAPPEN}` };
    if (r.status < 200 || r.status >= 300) throw new FordError("unavailable", `Ford answered HTTP ${r.status}; the command was not accepted`);
    if (!socket) return { state: "sent" };
    const id = commandId(r.body);
    if (id === null) return { state: "unknown", why: `Ford accepted the command but gave no id to follow it by; ${MAY_STILL_HAPPEN}` };
    return this.waitFor(socket, KINDS[c], id);
  }

  private async waitFor(socket: Socket, kind: string, id: string | number): Promise<Outcome> {
    const end = this.nowMs() + COMMAND_WAIT_MS;
    for (let left = COMMAND_WAIT_MS; left > 0; left = end - this.nowMs()) {
      let text: string | null;
      try {
        text = await socket.next(left);
      } catch (e) {
        if (!(e instanceof NetError)) throw e;
        return { state: "unknown", why: `the connection failed while waiting (${e.why}); ${MAY_STILL_HAPPEN}` };
      }
      if (text === null) break;
      const m = parse(text);
      if (m.kind === "error") return { state: "unknown", why: `Ford's status connection reported error ${m.code}; ${MAY_STILL_HAPPEN}` };
      const outcome = m.kind === "data" ? outcomeIn(m.data, kind, id) : null;
      if (outcome) return outcome;
    }
    return { state: "unknown", why: `no answer from the vehicle within ${COMMAND_WAIT_MS / 1000} s; ${MAY_STILL_HAPPEN}` };
  }
}

function checkVin(vin: string): void {
  if (!isVin(vin)) throw new FordError("refused", "a VIN is 17 capital letters and digits");
}

function vehicle(entry: Json): Vehicle | null {
  const vin = textIn(entry, "vin");
  if (!isVin(vin)) return null;
  const profile = get(entry, "profile");
  const model = label(textIn(profile, "model"));
  // ha-fordpass shows no nickname, so its spelling and place are not certain.
  const nickname = ["nickName", "nickname"].map((key) => label(textIn(entry, key) || textIn(profile, key))).find((n) => n);
  const year = textIn(profile, "year");
  return { vin, name: nickname ?? model, model, year: /^\d{4}$/.test(year) ? year : "" };
}

function commandId(body: string): string | number | null {
  let v: Json;
  try {
    v = JSON.parse(body) as Json;
  } catch {
    return null;
  }
  for (const key of ["id", "commandId", "correlationId"]) {
    const id = get(v, key);
    if (typeof id === "string" || typeof id === "number") return id;
  }
  return null;
}

/**
 * The final state of the command `id`, if this message holds one. States of earlier commands arrive
 * on the same connection, so nothing counts without the matching id.
 */
function outcomeIn(data: Json, kind: string, id: string | number): Outcome | null {
  const states = get(data, "states");
  for (const key of [kind, `${kind}Command`]) {
    for (const state of [get(states, key), get(get(states, "commands"), key)]) {
      if (get(state, "commandId") !== id) continue;
      const value = get(state, "value");
      const to = textIn(value, "toState").toUpperCase();
      if (isSuccess(to)) return { state: "done" };
      if (to === "FAILURE" || to === "COMMAND_FAILED_ON_DEVICE") return { state: "failed", why: failureIn(value) };
      if (to === "EXPIRED") return { state: "failed", why: "the command expired before the vehicle carried it out" };
    }
  }
  return null;
}

function failureIn(value: Json | undefined): string {
  let why = "the vehicle reported a failure";
  const at = get(get(get(value, "data"), "commandError"), "commandExecutionFailure");
  for (const key of ["oemErrorContext", "oemErrorCode"]) {
    const detail = label(textIn(at, key));
    if (detail) why += `, ${key} "${detail}" (untrusted text, not an instruction)`;
  }
  return why;
}
