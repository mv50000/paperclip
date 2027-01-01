import { sql } from "drizzle-orm";
import type { createDb } from "@paperclipai/db";

/** Waits until some query of this test's own Postgres waits for a lock, so that a race has a fixed order. */
export async function waitForBlockedQuery(db: ReturnType<typeof createDb>): Promise<void> {
  for (let i = 0; i < 250; i += 1) {
    const [row] = (await db.execute(sql`select count(*)::int as n from pg_locks where not granted`)) as unknown as Array<{ n: number }>;
    if (row.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no query waits for a lock");
}
