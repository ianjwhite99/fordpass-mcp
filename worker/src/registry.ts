import { DurableObject } from "cloudflare:workers";
import { randomText, sameSecret, sha256 } from "./crypto";
import type { Env } from "./env";

const DAY_S = 86_400;
const INVITE_MAX_AGE_S = 7 * DAY_S;
const ADMIN_SESSION_S = 12 * 3600;

export interface Invite {
  id: string;
  note: string;
  expiresAt: number;
}

export interface Member {
  userId: string;
  note: string;
  joinedAt: number;
}

const nowS = (): number => Math.floor(Date.now() / 1000);

/** The one object that knows who was invited and who joined. It holds nothing about Ford accounts. */
export class Registry extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, note TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS members (user_id TEXT PRIMARY KEY, note TEXT NOT NULL, joined_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS admin_sessions (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, resets_at INTEGER NOT NULL);
    `);
  }

  /** Counts one use of `key`. False once it was used `max` times within `windowS` seconds. */
  allow(key: string, max: number, windowS: number): boolean {
    const now = nowS();
    const row = this.sql.exec<{ count: number; resets_at: number }>("SELECT count, resets_at FROM hits WHERE key = ?", key).toArray()[0];
    if (row && row.resets_at > now) {
      // Nothing is written once the limit is reached, so a flood can't use up the free plan's writes.
      if (row.count >= max) return false;
      this.sql.exec("UPDATE hits SET count = count + 1 WHERE key = ?", key);
      return true;
    }
    this.sql.exec("DELETE FROM hits WHERE resets_at <= ?", now);
    this.sql.exec("INSERT INTO hits (key, count, resets_at) VALUES (?, 1, ?)", key, now + windowS);
    return true;
  }

  /** Returns the code, which is shown once: only its hash is kept. */
  async createInvite(note: string): Promise<string> {
    const code = `fpi_${randomText(24)}`;
    const hash = await sha256(code);
    this.sql.exec("DELETE FROM invites WHERE expires_at <= ?", nowS());
    this.sql.exec("INSERT INTO invites (id, code_hash, note, expires_at) VALUES (?, ?, ?, ?)", randomText(12), hash, note, nowS() + INVITE_MAX_AGE_S);
    return code;
  }

  cancelInvite(id: string): void {
    this.sql.exec("DELETE FROM invites WHERE id = ?", id);
  }

  /** Uses an invite up and records the new member. False when the code is wrong, used or expired. */
  async redeem(code: string, userId: string): Promise<boolean> {
    const hash = await sha256(code);
    // One statement takes the invite, so two people can't use the same code at once.
    const invite = this.sql.exec<{ note: string }>("DELETE FROM invites WHERE code_hash = ? AND expires_at > ? RETURNING note", hash, nowS()).toArray()[0];
    if (!invite) return false;
    this.sql.exec("INSERT INTO members (user_id, note, joined_at) VALUES (?, ?, ?)", userId, invite.note, nowS());
    return true;
  }

  removeMember(userId: string): void {
    this.sql.exec("DELETE FROM members WHERE user_id = ?", userId);
  }

  overview(): { invites: Invite[]; members: Member[] } {
    const invites = this.sql.exec<{ id: string; note: string; expires_at: number }>("SELECT id, note, expires_at FROM invites WHERE expires_at > ? ORDER BY expires_at DESC", nowS());
    const members = this.sql.exec<{ user_id: string; note: string; joined_at: number }>("SELECT user_id, note, joined_at FROM members ORDER BY joined_at DESC");
    return {
      invites: invites.toArray().map((r) => ({ id: r.id, note: r.note, expiresAt: r.expires_at })),
      members: members.toArray().map((r) => ({ userId: r.user_id, note: r.note, joinedAt: r.joined_at })),
    };
  }

  /** Returns a session secret, or null when the key is wrong. */
  async adminLogin(key: string): Promise<string | null> {
    if (!(await sameSecret(key.trim(), this.env.ADMIN_KEY.trim()))) return null;
    const secret = randomText(32);
    const hash = await sha256(secret);
    this.sql.exec("DELETE FROM admin_sessions WHERE expires_at <= ?", nowS());
    this.sql.exec("INSERT INTO admin_sessions (hash, expires_at) VALUES (?, ?)", hash, nowS() + ADMIN_SESSION_S);
    return secret;
  }

  async isAdmin(secret: string): Promise<boolean> {
    const hash = await sha256(secret);
    return this.sql.exec("SELECT 1 FROM admin_sessions WHERE hash = ? AND expires_at > ?", hash, nowS()).toArray().length > 0;
  }

  async adminLogout(secret: string): Promise<void> {
    this.sql.exec("DELETE FROM admin_sessions WHERE hash = ?", await sha256(secret));
  }
}
