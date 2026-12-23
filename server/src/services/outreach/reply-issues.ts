// RK9-1023: closes the issues of a prospect who refused. An outreach reply
// opens an `email_inbound` issue whose `origin_id` is the prospect id
// (email/inbound-router.ts). Not exported from `./index.ts`: it pulls in the
// whole issue service, which the other outreach modules do not need.
import { and, eq, notInArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueComments, issues, outreachProspects } from "@paperclipai/db";
import type { OutreachSuppressionReason } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { logActivity, type LogActivityInput } from "../activity-log.js";
import { visibleIssueCondition } from "../issue-visibility.js";
import { issueService } from "../issues.js";
import { normalizeEmail } from "./logic.js";

/**
 * A bounce says that the address is dead, not that the person said no: an
 * open question from them still needs a human.
 */
const REFUSAL_REASONS: ReadonlySet<OutreachSuppressionReason> = new Set(["manual", "unsubscribe", "complaint"]);

export interface CloseRefusedReplyIssuesInput {
  companyId: string;
  email: string;
  reason: OutreachSuppressionReason;
  actor: Pick<LogActivityInput, "actorType" | "actorId" | "agentId" | "runId">;
}

/**
 * Marks the prospect's open reply issues `done`. Never throws: the opt-out is
 * already stored when this runs, and it must not look failed to the caller.
 * An issue that could not be closed stays open and visible in the digest.
 */
export async function closeRefusedReplyIssues(db: Db, input: CloseRefusedReplyIssuesInput): Promise<string[]> {
  if (!REFUSAL_REASONS.has(input.reason)) return [];
  const { companyId, actor } = input;
  const closed: string[] = [];
  try {
    const [prospect] = await db
      .select({ id: outreachProspects.id })
      .from(outreachProspects)
      .where(and(eq(outreachProspects.companyId, companyId), eq(outreachProspects.email, normalizeEmail(input.email))));
    if (!prospect) return [];

    const open = await db
      .select({ id: issues.id, identifier: issues.identifier, status: issues.status })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, "email_inbound"),
          eq(issues.originId, prospect.id),
          notInArray(issues.status, ["done", "cancelled"]),
          visibleIssueCondition(),
        ),
      );
    const svc = issueService(db);
    for (const issue of open) {
      try {
        const updated = await svc.update(issue.id, {
          status: "done",
          companyGuard: companyId,
          actorUserId: actor.actorType === "user" ? actor.actorId : null,
        });
        if (!updated) continue;
        closed.push(issue.id);
        await db.insert(issueComments).values({
          companyId,
          issueId: issue.id,
          body: "Suljettu automaattisesti: prospekti kieltäytyi, ja osoite on estolistalla. Avaa tiketti uudelleen, jos viesti vaatii silti vastauksen.",
        });
        await logActivity(db, {
          ...actor,
          companyId,
          action: "issue.updated",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            status: "done",
            source: "outreach.refusal",
            prospectId: prospect.id,
            _previous: { status: issue.status },
          },
        });
      } catch (err) {
        logger.warn({ err, companyId, issueId: issue.id }, "outreach refusal: could not close the reply issue");
      }
    }
  } catch (err) {
    logger.warn({ err, companyId }, "outreach refusal: could not look up the reply issues");
  }
  return closed;
}
