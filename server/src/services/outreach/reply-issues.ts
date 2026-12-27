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
 * Reasons that say by themselves that the person said no. A bounce means a dead
 * address, and `manual` can mean anything (RK9-1367): an open question from the
 * prospect still needs a human.
 */
const REFUSAL_REASONS: ReadonlySet<OutreachSuppressionReason> = new Set(["unsubscribe", "complaint"]);

/**
 * `rk9-reply-watch` posts each refusal as `manual` and signs the note like
 * this. Remove the check when the watcher sends `prospectRefused` (RK9-1365).
 */
const REPLY_WATCH_NOTE_SUFFIX = "(rk9-reply-watch)";

const CLOSED_COMMENT =
  "Suljettu automaattisesti: prospekti kieltäytyi, ja osoite on estolistalla. Avaa tiketti uudelleen, jos viesti vaatii silti vastauksen.";

export interface CloseRefusedReplyIssuesInput {
  companyId: string;
  email: string;
  reason: OutreachSuppressionReason;
  note?: string | null;
  /** The caller's own word on whether the prospect said no. It wins over the reason. */
  prospectRefused?: boolean | null;
  actor: Pick<LogActivityInput, "actorType" | "actorId" | "agentId" | "runId">;
}

function isRefusal({ reason, note, prospectRefused }: CloseRefusedReplyIssuesInput): boolean {
  if (typeof prospectRefused === "boolean") return prospectRefused;
  if (REFUSAL_REASONS.has(reason)) return true;
  return reason === "manual" && (note ?? "").trimEnd().endsWith(REPLY_WATCH_NOTE_SUFFIX);
}

/**
 * Marks the prospect's open reply issues `done`. Never throws: the opt-out is
 * already stored when this runs, and it must not look failed to the caller.
 * An issue that could not be closed stays open and visible in the digest.
 */
export async function closeRefusedReplyIssues(db: Db, input: CloseRefusedReplyIssuesInput): Promise<string[]> {
  if (!isRefusal(input)) return [];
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
        const [comment] = await db
          .insert(issueComments)
          .values({ companyId, issueId: issue.id, body: CLOSED_COMMENT })
          .returning({ id: issueComments.id });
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
        await logActivity(db, {
          ...actor,
          companyId,
          action: "issue.comment_added",
          entityType: "issue",
          entityId: issue.id,
          details: {
            commentId: comment.id,
            bodySnippet: CLOSED_COMMENT.slice(0, 120),
            identifier: issue.identifier,
            source: "outreach.refusal",
          },
        });
      } catch (err) {
        logger.warn(
          { err, companyId, issueId: issue.id },
          closed.includes(issue.id)
            ? "outreach refusal: closed the reply issue, but its comment or activity log entry failed"
            : "outreach refusal: could not close the reply issue",
        );
      }
    }
  } catch (err) {
    logger.warn({ err, companyId }, "outreach refusal: could not look up the reply issues");
  }
  return closed;
}
