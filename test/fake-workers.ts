/** Stands in for `cloudflare:workers` in the unit tests, with SQLite from Node. */
import { DatabaseSync } from "node:sqlite";

export class DurableObject {
  constructor(protected readonly ctx: unknown, protected readonly env: unknown) {}
}

/** Imported by the OAuth library, which the tests use without one. */
export class WorkerEntrypoint extends DurableObject {}

export function fakeState(id: string) {
  let db = new DatabaseSync(":memory:");
  const background: Promise<unknown>[] = [];
  const exec = (query: string, ...values: (string | number | null)[]) => {
    let rows: unknown[] = [];
    // `prepare` runs only the first of several statements.
    if (values.length === 0 && query.includes(";")) db.exec(query);
    else rows = db.prepare(query).all(...values);
    return {
      toArray: () => rows,
      one: () => {
        if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
        return rows[0];
      },
    };
  };
  return {
    id: { toString: () => id },
    blockConcurrencyWhile: (f: () => Promise<unknown>) => f(),
    waitUntil: (p: Promise<unknown>) => void background.push(p),
    background,
    storage: {
      sql: { exec },
      transactionSync: (f: () => unknown) => f(),
      deleteAll: async () => void (db = new DatabaseSync(":memory:")),
    },
  };
}

/** As much of Workers KV as the OAuth library uses, without expiry. */
export function fakeKv() {
  const items = new Map<string, { value: string; metadata: unknown }>();
  return {
    items,
    get: async (key: string, options?: string | { type?: string }) => {
      const value = items.get(key)?.value ?? null;
      const type = typeof options === "string" ? options : options?.type;
      return value !== null && type === "json" ? JSON.parse(value) : value;
    },
    put: async (key: string, value: string, options?: { metadata?: unknown }) => void items.set(key, { value, metadata: options?.metadata }),
    delete: async (key: string) => void items.delete(key),
    list: async ({ prefix = "" } = {}) => ({
      keys: [...items].filter(([name]) => name.startsWith(prefix)).map(([name, { metadata }]) => ({ name, metadata })),
      list_complete: true,
    }),
  };
}
