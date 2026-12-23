import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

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
  login: (from: string): Limit[] => [{ key: `login/${from}`, max: 20, windowS: 900 }],
  join: (from: string): Limit[] => [
    { key: `join/hour/${from}`, max: 5, windowS: HOUR_S },
    { key: `join/day/${from}`, max: 10, windowS: DAY_S },
    { key: "join", max: 100, windowS: DAY_S },
  ],
  /** Someone with many accounts here must not get this server blocked by Ford. */
  ford: (from: string): Limit[] => [{ key: `ford/${from}`, max: 20, windowS: HOUR_S }],
  register: (from: string): Limit[] => [
    { key: `register/hour/${from}`, max: 20, windowS: HOUR_S },
    { key: `register/day/${from}`, max: 50, windowS: DAY_S },
    { key: "register", max: 200, windowS: DAY_S },
  ],
  token: (from: string): Limit[] => [{ key: `token/${from}`, max: 300, windowS: 600 }],
  /** One connection's renewals. Each costs KV writes, and a normal agent needs about 6 a day. */
  grant: (grant: string): Limit[] => [{ key: `grant/${grant}`, max: 40, windowS: DAY_S }],
  /** Every consent page costs a KV write. */
  consent: (userId: string): Limit[] => [{ key: `consent/${userId}`, max: 20, windowS: HOUR_S }],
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

  /** Counts one use against all the limits and returns 0, or counts nothing and returns the seconds to wait. */
  take(limits: Limit[]): number {
    const now = Math.floor(Date.now() / 1000);
    this.sql.exec("DELETE FROM hits WHERE resets_at <= ?", now);
    let wait = 0;
    for (const { key, max } of limits) {
      const row = this.sql.exec<{ count: number; resets_at: number }>("SELECT count, resets_at FROM hits WHERE key = ?", key).toArray()[0];
      if (row && row.count >= max) wait = Math.max(wait, row.resets_at - now);
    }
    // Nothing is written once a limit is reached, so a flood can't use up the free plan's writes.
    if (wait > 0) return wait;
    for (const { key, windowS } of limits) {
      this.sql.exec("INSERT INTO hits (key, count, resets_at) VALUES (?, 1, ?) ON CONFLICT (key) DO UPDATE SET count = count + 1", key, now + windowS);
    }
    return 0;
  }
}
