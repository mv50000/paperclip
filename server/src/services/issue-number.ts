// --- RK9 Custom (RK9-998): one place that mints issue identifiers ---
import { eq, sql } from "drizzle-orm";
import { companies, issues } from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import { notFound } from "../errors.js";

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Reserves the company's next issue number. Call it in the transaction that
 * inserts the issue: the UPDATE locks the company row until commit, so two
 * concurrent inserts cannot get the same number, and a rollback gives it back.
 */
export async function allocateIssueIdentifier(
  tx: Tx,
  companyId: string,
): Promise<{ issueNumber: number; identifier: string }> {
  // Self-correcting counter: use MAX(issue_number) + 1 if the counter
  // has drifted below the actual max, preventing identifier collisions.
  const [maxRow] = await tx
    .select({
      maxNum: sql<number>`coalesce(max(${issues.issueNumber}), 0)`,
    })
    .from(issues)
    .where(eq(issues.companyId, companyId));
  const currentMax = maxRow?.maxNum ?? 0;

  const [company] = await tx
    .update(companies)
    .set({
      issueCounter: sql`greatest(${companies.issueCounter}, ${currentMax}) + 1`,
    })
    .where(eq(companies.id, companyId))
    .returning({
      issueCounter: companies.issueCounter,
      issuePrefix: companies.issuePrefix,
    });
  if (!company) throw notFound("Company not found");

  const issueNumber = company.issueCounter;
  return { issueNumber, identifier: `${company.issuePrefix}-${issueNumber}` };
}
// --- /RK9 Custom ---
