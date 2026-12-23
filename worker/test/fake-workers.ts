/** Stands in for `cloudflare:workers` in the unit tests, with SQLite from Node. */
import { DatabaseSync } from "node:sqlite";

export class DurableObject {
  constructor(protected readonly ctx: unknown, protected readonly env: unknown) {}
}

/** Imported by the OAuth library; the tests never create one. */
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
    waitUntil: (p: Promise<unknown>) => void background.push(p),
    background,
    storage: {
      sql: { exec },
      transactionSync: (f: () => unknown) => f(),
      deleteAll: async () => void (db = new DatabaseSync(":memory:")),
    },
  };
}
