import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { PENDING_MAX_AGE_S } from "./ford/auth";

const HOUR_S = 3600;
const DAY_S = 86_400;

/** At most `max` uses of `key` within `windowS` seconds. */
export interface Limit {
  key: string;
  max: number;
  windowS: number;
}

/**
 * What anyone on the internet may do. `from` is the sender's network. The totals protect the free
 * plan's daily quotas, and each network's share is well below them.
 */
export const LIMITS = {
  /** Tries to finish a Ford sign-in. Strangers must not get this server blocked by Ford. */
  ford: (from: string): Limit[] => [
    { key: `ford/hour/${from}`, max: 20, windowS: HOUR_S },
    { key: `ford/day/${from}`, max: 50, windowS: DAY_S },
    { key: "ford", max: 300, windowS: DAY_S },
  ],
  /** Ford sees each login code once, however often or fast its link is sent here. `state` is the hash of the link's. */
  link: (state: string): Limit[] => [{ key: `link/${state}`, max: 1, windowS: PENDING_MAX_AGE_S }],
  register: (from: string): Limit[] => [
    { key: `register/hour/${from}`, max: 20, windowS: HOUR_S },
    { key: `register/day/${from}`, max: 50, windowS: DAY_S },
    { key: "register", max: 200, windowS: DAY_S },
  ],
  /** The part of `token` that is known before the connection is looked up. */
  tokenNetwork: (from: string): Limit[] => [
    { key: `token/${from}`, max: 300, windowS: 600 },
    { key: `token/day/${from}`, max: 600, windowS: DAY_S },
  ],
  /**
   * `grant` is the existing connection that the request is about, or null. A normal agent renews its
   * access about 6 times a day. The total counts only requests about no connection. Connected agents
   * have none, because one user could connect enough agents to use it up for everyone. Each renewal costs KV
   * writes, though, so all agents of one user share a limit.
   */
  token: (from: string, grant: string | null): Limit[] => [
    ...LIMITS.tokenNetwork(from),
    ...(grant
      ? [{ key: `grant/${grant}`, max: 20, windowS: DAY_S }, { key: `grants/${grant.split(":")[0]}`, max: 80, windowS: DAY_S }]
      : [{ key: "token/unknown", max: 2000, windowS: DAY_S }]),
  ],
  /** Ending a disconnected agent's grant lists KV keys, which the free plan allows 1,000 times a day. Its app may go on calling for a while. */
  revoke: (agent: string): Limit[] => [{ key: `revoke/${agent}`, max: 3, windowS: DAY_S }],
  /** Every consent page costs a KV write, and the free plan has 1,000 a day for everything. */
  consent: (userId: string): Limit[] => [
    { key: `consent/hour/${userId}`, max: 20, windowS: HOUR_S },
    { key: `consent/day/${userId}`, max: 40, windowS: DAY_S },
    { key: "consent", max: 200, windowS: DAY_S },
  ],
};

/** The sender's address, or its /64 for IPv6, where one customer has at least that many addresses. */
export function networkOf(request: Request): string {
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];
  const last = tail ? tail.split(":") : [];
  if (tail !== undefined) while (groups.length + last.length < 8) groups.push("0");
  return [...groups, ...last].slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

/** The one object that counts what strangers do. It holds nothing about accounts. */
export class Limiter extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS hits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, resets_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS hits_by_reset ON hits (resets_at);
    `);
  }

  /** The seconds to wait until none of the limits is reached, or 0. Counts nothing. */
  waitFor(limits: Limit[]): number {
    const now = Math.floor(Date.now() / 1000);
    let wait = 0;
    for (const { key, max } of limits) {
      const row = this.sql.exec<{ count: number; resets_at: number }>("SELECT count, resets_at FROM hits WHERE key = ? AND resets_at > ?", key, now).toArray()[0];
      if (row && row.count >= max) wait = Math.max(wait, row.resets_at - now);
    }
    return wait;
  }

  /** Counts one use against all the limits and returns 0, or counts nothing and returns the seconds to wait. */
  take(limits: Limit[]): number {
    const now = Math.floor(Date.now() / 1000);
    const wait = this.waitFor(limits);
    // Nothing is written or deleted once a limit is reached, so a flood can't use up the free plan's writes.
    if (wait > 0) return wait;
    this.sql.exec("DELETE FROM hits WHERE resets_at <= ?", now);
    for (const { key, windowS } of limits) {
      this.sql.exec("INSERT INTO hits (key, count, resets_at) VALUES (?, 1, ?) ON CONFLICT (key) DO UPDATE SET count = count + 1", key, now + windowS);
    }
    return 0;
  }
}
