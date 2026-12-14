import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { drizzle } from 'drizzle-orm/d1'

export function testD1(sqlite: DatabaseSync) {
  // Exercise real Drizzle D1 queries against SQLite, including conditional writes.
  const prepare = (query: string) => {
    let values: SQLInputValue[] = []
    const statement = {
      bind(...args: SQLInputValue[]) { values = args; return statement },
      async all() { return { results: sqlite.prepare(query).all(...values) } },
      async raw() { const s = sqlite.prepare(query); s.setReturnArrays(true); return s.all(...values) },
      async run() { return { meta: { changes: Number(sqlite.prepare(query).run(...values).changes) } } },
    }
    return statement
  }
  const batch = async (statements: ReturnType<typeof prepare>[]) => {
    sqlite.exec('BEGIN')
    try {
      const results = await Promise.all(statements.map((s) => s.run()))
      sqlite.exec('COMMIT')
      return results
    } catch (err) {
      sqlite.exec('ROLLBACK')
      throw err
    }
  }
  return drizzle({ prepare, batch } as unknown as D1Database)
}
