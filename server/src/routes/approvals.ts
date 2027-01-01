import { Router, type Request } from "express";
import { eq } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import {
  addApprovalCommentSchema,
  createApprovalSchema,
  requestApprovalRevisionSchema,
  resolveApprovalSchema,
  resubmitApprovalSchema,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { logger } from "../middleware/logger.js";
import {
  approvalService,
  accessService,
  heartbeatService,
  issueApprovalService,
  logActivity,
  secretService,
} from "../services/index.js";
import { assertBoard, assertCompanyAccess, getAccessibleResource, getActorInfo, hasCompanyAccess } from "./authz.js";
import { forbidden, unprocessable } from "../errors.js";
import { HUMAN_PROXY_ADAPTER_TYPE } from "../services/human-proxy.js";
import { redactEventPayload } from "../redaction.js";
import { assertHirePayloadVisibleInApprovalView } from "../lib/hire-approval-visibility.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createEmailService } from "../services/email/index.js";
import type { EmailSendApprovalPayload } from "./rk9-email.js";
import { issueService } from "../services/issues.js";
import { approvalReadSqlCondition, canActorReadApproval } from "../services/authorization.js";
import { REVIEW_PATH_RECOVERY_INSTRUCTION } from "../services/recovery/review-path-recovery.js";
import {
  executeVoiceAction,
  resolveVoiceAction,
  VOICE_ACTION_APPROVAL_TYPE,
  voiceActionPayloadToPersist,
} from "../services/rk9-voice-action.js";
import { createVoiceActionDeps } from "../services/rk9-voice-action-deps.js";

// --- RK9 Custom (RK9-436): only a board user may put an agent on human_proxy. A runless
// human_proxy write skips the cross-issue run cap, so an agent cannot ask for a
// human_proxy hire in an approval payload, on create or on resubmit. ---
function assertAgentHireApprovalNotHumanProxy(req: Request, type: string, payload: unknown) {
  if (req.actor.type !== "agent" || type !== "hire_agent") return;
  const adapterType =
    payload && typeof payload === "object" ? (payload as Record<string, unknown>).adapterType : undefined;
  // Approval creates the agent with String(payload.adapterType), so compare the same way:
  // ["human_proxy"] must not slip past as a non-string.
  if (adapterType == null || String(adapterType).trim() !== HUMAN_PROXY_ADAPTER_TYPE) return;
  throw forbidden("Only a board user can put an agent on the human_proxy adapter", {
    code: "human_proxy_switch_board_only",
  });
}
// --- end RK9 Custom ---

// --- RK9 Custom (RK9-1296): a hire approval with `agentId` activates an
// existing pending agent. Only the server's own hire paths (agent-hires,
// built-in agents, plugin-managed agents, invitations) may bind an approval
// to an agent; they store the agent's config in the same payload. A raw
// approval may not name an agent, and a resubmit may not rebind one. ---
function readHireApprovalAgentId(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return undefined;
  return (payload as Record<string, unknown>).agentId;
}

function assertRawHireApprovalHasNoAgentId(type: string, payload: unknown) {
  if (type !== "hire_agent") return;
  const agentId = readHireApprovalAgentId(payload);
  if (agentId === undefined || agentId === null) return;
  throw unprocessable(
    "A hire approval cannot name an existing agent. Use POST /companies/:companyId/agent-hires to request a hire.",
    { code: "hire_payload_agent_id_reserved" },
  );
}

function bindResubmittedHirePayloadToExistingAgent(
  existingPayload: Record<string, unknown>,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const existingAgentId = readHireApprovalAgentId(existingPayload);
  const nextAgentId = readHireApprovalAgentId(payload);
  const bound = typeof existingAgentId === "string" ? existingAgentId : null;
  if (nextAgentId !== undefined && nextAgentId !== null && nextAgentId !== bound) {
    throw unprocessable("A resubmitted hire approval cannot change its agentId", {
      code: "hire_payload_agent_id_reserved",
    });
  }
  if (bound === null) return payload;
  return { ...payload, agentId: bound };
}
// --- end RK9 Custom ---

// --- RK9 Custom (RK9-1433): an agent asks for an approval only in its own name.
// The requester gets the wakeups, may resubmit, and pays an approved mail from its
// daily quota. `payload.agentId` of an email_send names the sender to the approver. ---
function assertAgentRequestsInOwnName(
  req: Request,
  input: { type: string; requestedByAgentId?: string | null; payload?: Record<string, unknown> },
) {
  if (req.actor.type !== "agent") return;
  const claimed = [input.requestedByAgentId, input.type === "email_send" ? input.payload?.agentId : undefined];
  const own = req.actor.agentId?.toLowerCase();
  const isOwn = (id: unknown) => id == null || (typeof id === "string" && id.toLowerCase() === own);
  if (claimed.every(isOwn)) return;
  throw forbidden("An agent can request an approval only in its own name", { code: "approval_requester_mismatch" });
}
// --- end RK9 Custom ---

function redactApprovalPayload<T extends { payload: Record<string, unknown> }>(approval: T): T {
  return {
    ...approval,
    payload: redactEventPayload(approval.payload) ?? {},
  };
}

function isStatusOnlyRecoveryContext(contextSnapshot: unknown) {
  if (!contextSnapshot || typeof contextSnapshot !== "object" || Array.isArray(contextSnapshot)) return false;
  const context = contextSnapshot as Record<string, unknown>;
  return context.recoveryIntent === "status_only" &&
    context.allowDeliverableWork === false &&
    context.allowDocumentUpdates === false &&
    context.resumeRequiresNormalModel === true;
}

export function approvalRoutes(
  db: Db,
  options: { pluginWorkerManager?: PluginWorkerManager } = {},
) {
  const router = Router();
  router.param("id", async (req, res, next, id) => {
    try {
      if (!(await canActorReadApproval(db, req.actor, id))) {
        res.status(404).json({ error: "Approval not found" });
        return;
      }
      next();
    } catch (error) { next(error); }
  });
  const svc = approvalService(db);
  // RK9-490: built on first use; most approvals are not voice actions.
  let voiceActionDepsCache: ReturnType<typeof createVoiceActionDeps> | null = null;
  const voiceActionDeps = () =>
    (voiceActionDepsCache ??= createVoiceActionDeps(db, { pluginWorkerManager: options.pluginWorkerManager }));
  const access = accessService(db);
  const heartbeat = heartbeatService(db, {
    pluginWorkerManager: options.pluginWorkerManager,
  });
  const issueApprovalsSvc = issueApprovalService(db);
  const issuesSvc = issueService(db);
  const secretsSvc = secretService(db);
  const strictSecretsMode = process.env.PAPERCLIP_SECRETS_STRICT_MODE === "true";

  async function lostReviewPathIssueIds(
    companyId: string,
    linkedIssues: Awaited<ReturnType<typeof issueApprovalsSvc.listIssuesForApproval>>,
  ) {
    const attention = await issuesSvc.listReviewAttention(companyId, linkedIssues);
    return new Set(linkedIssues
      .filter((issue) => attention.get(issue.id)?.state === "stalled")
      .map((issue) => issue.id));
  }

  function approvalReviewPathContext(approvalId: string) {
    return {
      reviewPathLost: true,
      reviewPathConsumedRef: approvalId,
      reviewPathInstruction: REVIEW_PATH_RECOVERY_INSTRUCTION,
    };
  }

  async function queueAdditionalApprovalReviewPathWakes(input: {
    approvalId: string;
    approvalStatus: string;
    companyId: string;
    linkedIssues: Awaited<ReturnType<typeof issueApprovalsSvc.listIssuesForApproval>>;
    lostIssueIds: Set<string>;
    alreadyWoken?: { agentId: string; issueId: string } | null;
    requestedByUserId: string;
  }) {
    for (const issue of input.linkedIssues) {
      if (!input.lostIssueIds.has(issue.id) || !issue.assigneeAgentId) continue;
      if (
        input.alreadyWoken?.agentId === issue.assigneeAgentId
        && input.alreadyWoken.issueId === issue.id
      ) continue;

      const wakeReason = `approval_${input.approvalStatus}`;
      try {
        const wakeRun = await heartbeat.wakeup(issue.assigneeAgentId, {
          source: "automation",
          triggerDetail: "system",
          reason: wakeReason,
          idempotencyKey: `approval-review-path:${input.approvalId}:${issue.id}:${input.approvalStatus}`,
          payload: {
            approvalId: input.approvalId,
            approvalStatus: input.approvalStatus,
            issueId: issue.id,
            ...approvalReviewPathContext(input.approvalId),
          },
          requestedByActorType: "user",
          requestedByActorId: input.requestedByUserId,
          contextSnapshot: {
            source: `approval.${input.approvalStatus}`,
            approvalId: input.approvalId,
            approvalStatus: input.approvalStatus,
            issueId: issue.id,
            taskId: issue.id,
            wakeReason,
            ...approvalReviewPathContext(input.approvalId),
          },
        });

        await logActivity(db, {
          companyId: input.companyId,
          actorType: "user",
          actorId: input.requestedByUserId,
          action: "approval.review_path_wakeup_queued",
          entityType: "approval",
          entityId: input.approvalId,
          details: {
            approvalStatus: input.approvalStatus,
            issueId: issue.id,
            assigneeAgentId: issue.assigneeAgentId,
            wakeRunId: wakeRun?.id ?? null,
          },
        });
      } catch (err) {
        logger.warn(
          { err, approvalId: input.approvalId, issueId: issue.id, agentId: issue.assigneeAgentId },
          "failed to queue review-path wake after approval resolution",
        );
        await logActivity(db, {
          companyId: input.companyId,
          actorType: "user",
          actorId: input.requestedByUserId,
          action: "approval.review_path_wakeup_failed",
          entityType: "approval",
          entityId: input.approvalId,
          details: {
            approvalStatus: input.approvalStatus,
            issueId: issue.id,
            assigneeAgentId: issue.assigneeAgentId,
            error: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }
  }

  async function requireApprovalAccess(req: Request, id: string) {
    const approval = await svc.getById(id);
    if (!approval || !hasCompanyAccess(req, approval.companyId)) {
      return null;
    }
    assertCompanyAccess(req, approval.companyId);
    return approval;
  }

  /** Wake the requesting agent after a negative decision. Support agents have
   * no timer heartbeat, so without this the reject/revision drafting loop
   * would stall forever (RK9-82). Scoped to email_send to avoid changing the
   * lifecycle of other approval types. */
  async function wakeRequesterOnDecision(
    approval: { id: string; companyId: string; type: string; status: string; requestedByAgentId: string | null; decisionNote: string | null },
    reason: "approval_rejected" | "approval_revision_requested",
    decidedByUserId: string,
  ) {
    if (approval.type !== "email_send" || !approval.requestedByAgentId) return;
    try {
      const linkedIssues = await issueApprovalsSvc.listIssuesForApproval(approval.id);
      const primaryIssueId = linkedIssues[0]?.id ?? null;
      await heartbeat.wakeup(approval.requestedByAgentId, {
        source: "automation",
        triggerDetail: "system",
        reason,
        payload: {
          approvalId: approval.id,
          approvalStatus: approval.status,
          decisionNote: approval.decisionNote,
          issueId: primaryIssueId,
        },
        requestedByActorType: "user",
        requestedByActorId: decidedByUserId,
        contextSnapshot: {
          source: `approval.${reason}`,
          approvalId: approval.id,
          issueId: primaryIssueId,
          wakeReason: reason,
        },
      });
    } catch (err) {
      logger.warn(
        { err, approvalId: approval.id, requestedByAgentId: approval.requestedByAgentId },
        "failed to queue requester wakeup after negative decision",
      );
    }
  }

  // RK9-479: only a board actor (the voice connector uses a board token) may
  // store a voice_action, and its payload must name an issue in the approval's
  // own company. The parsed payload is stored, so extra keys such as `title`
  // cannot make an inbox row describe a different action. Approve checks the
  // payload again. Returns null after sending the refusal.
  async function voiceActionPayloadToStore(
    req: Request,
    res: any,
    companyId: string,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    if (type !== VOICE_ACTION_APPROVAL_TYPE) return payload;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Only a board user can create or resubmit a voice_action approval" });
      return null;
    }
    // The issue snapshot is the server's to write; a proposer's value is ignored.
    const { issueStatusAtProposal: _status, assigneeAgentIdAtProposal: _assignee, ...proposal } = payload;
    const resolved = await resolveVoiceAction(issuesSvc, companyId, proposal);
    if (resolved.ok) return voiceActionPayloadToPersist(resolved);
    res.status(422).json({ error: `Invalid voice_action: ${resolved.reason}` });
    return null;
  }

  async function assertApprovalAccessAllowed(req: Request, res: any, companyId: string) {
    const decision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (decision.allowed) return true;
    res.status(403).json({ error: "Approvals are outside this actor's authorization boundary" });
    return false;
  }

  async function assertApprovalMutationAllowedByRunContext(req: Request, res: any, companyId: string) {
    if (req.actor.type !== "agent") return true;
    const runId = req.actor.runId?.trim();
    if (!runId || !req.actor.agentId) return true;

    const run = await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    if (!run || run.companyId !== companyId || run.agentId !== req.actor.agentId) return true;
    if (!isStatusOnlyRecoveryContext(run.contextSnapshot)) return true;

    res.status(403).json({
      error: "Status-only recovery runs cannot create or modify approvals",
      details: {
        companyId,
        runId: run.id,
        recoveryIntent: "status_only",
        resumeRequiresNormalModel: true,
      },
    });
    return false;
  }

  router.get("/companies/:companyId/approvals", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertApprovalAccessAllowed(req, res, companyId))) return;
    const status = req.query.status as string | undefined;
    const result = await svc.list(companyId, status, await approvalReadSqlCondition(db, req.actor));
    res.json(result.map((approval) => redactApprovalPayload(approval)));
  });

  router.get("/approvals/:id", async (req, res) => {
    const id = req.params.id as string;
    const approval = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!approval) return;
    if (!(await assertApprovalAccessAllowed(req, res, approval.companyId))) return;
    res.json(redactApprovalPayload(approval));
  });

  router.post("/companies/:companyId/approvals", validate(createApprovalSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertApprovalAccessAllowed(req, res, companyId))) return;
    if (!(await assertApprovalMutationAllowedByRunContext(req, res, companyId))) return;
    const rawIssueIds = req.body.issueIds;
    const issueIds = Array.isArray(rawIssueIds)
      ? rawIssueIds.filter((value: unknown): value is string => typeof value === "string")
      : [];
    const uniqueIssueIds = Array.from(new Set(issueIds));
    const { issueIds: _issueIds, ...approvalInput } = req.body;
    assertAgentRequestsInOwnName(req, approvalInput);
    assertAgentHireApprovalNotHumanProxy(req, approvalInput.type, approvalInput.payload);
    assertRawHireApprovalHasNoAgentId(approvalInput.type, approvalInput.payload);
    const inputPayload = await voiceActionPayloadToStore(req, res, companyId, approvalInput.type, approvalInput.payload);
    if (!inputPayload) return;
    const normalizedPayload =
      approvalInput.type === "hire_agent"
        ? await secretsSvc.normalizeHireApprovalPayloadForPersistence(
            companyId,
            approvalInput.payload,
            { strictMode: strictSecretsMode },
          )
        : inputPayload;
    if (approvalInput.type === "hire_agent") {
      assertHirePayloadVisibleInApprovalView(normalizedPayload, { refuseMarkers: true });
    }

    const actor = getActorInfo(req);
    const approval = await svc.create(companyId, {
      ...approvalInput,
      payload: normalizedPayload,
      requestedByUserId: actor.actorType === "user" ? actor.actorId : null,
      requestedByAgentId:
        approvalInput.requestedByAgentId ?? (actor.actorType === "agent" ? actor.actorId : null),
      status: "pending",
      decisionNote: null,
      decidedByUserId: null,
      decidedAt: null,
      updatedAt: new Date(),
    });

    if (uniqueIssueIds.length > 0) {
      await issueApprovalsSvc.linkManyForApproval(approval.id, uniqueIssueIds, {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      });
    }

    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "approval.created",
      entityType: "approval",
      entityId: approval.id,
      details: { type: approval.type, issueIds: uniqueIssueIds },
    });

    res.status(201).json(redactApprovalPayload(approval));
  });

  router.get("/approvals/:id/issues", async (req, res) => {
    const id = req.params.id as string;
    const approval = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!approval) return;
    if (!(await assertApprovalAccessAllowed(req, res, approval.companyId))) return;
    const issues = await issueApprovalsSvc.listIssuesForApproval(id);
    res.json(issues);
  });

  router.post("/approvals/:id/approve", validate(resolveApprovalSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    if (!(await requireApprovalAccess(req, id))) {
      res.status(404).json({ error: "Approval not found" });
      return;
    }
    const decidedByUserId = req.actor.userId ?? "board";
    const { approval, applied } = await svc.approve(id, decidedByUserId, req.body.decisionNote);

    if (applied) {
      const linkedIssues = await issueApprovalsSvc.listIssuesForApproval(approval.id);
      const linkedIssueIds = linkedIssues.map((issue) => issue.id);
      const primaryIssueId = linkedIssueIds[0] ?? null;
      const lostReviewIssueIds = await lostReviewPathIssueIds(approval.companyId, linkedIssues);
      const primaryReviewPathContext = primaryIssueId && lostReviewIssueIds.has(primaryIssueId)
        ? approvalReviewPathContext(approval.id)
        : null;

      // email_send: the server dispatches the approved draft from the stored
      // payload — the requesting agent never touches the content post-approval
      // (RK9-82). Rate limits and suppression still apply under the requesting
      // agent, not under `payload.agentId`, which the request controls
      // (RK9-1433). Outcome lands as an approval comment before the requester
      // wakeup below, so the woken agent sees it immediately.
      if (approval.type === "email_send") {
        const p = approval.payload as unknown as EmailSendApprovalPayload;
        const emailSvc = createEmailService(db);
        try {
          const sendResult =
            p.kind === "reply" && p.inReplyToMessageId
              ? await emailSvc.replyToMessage({
                  companyId: approval.companyId,
                  agentId: approval.requestedByAgentId,
                  runId: null,
                  inReplyToMessageId: p.inReplyToMessageId,
                  bodyMarkdown: p.bodyMarkdown,
                })
              : await emailSvc.sendEmail({
                  companyId: approval.companyId,
                  agentId: approval.requestedByAgentId,
                  runId: null,
                  routeKey: p.routeKey,
                  to: p.to,
                  cc: p.cc,
                  subject: p.subject,
                  bodyMarkdown: p.bodyMarkdown,
                  replyTo: p.replyTo,
                  inReplyToMessageId: p.inReplyToMessageId ?? null,
                  templateKey: p.templateKey ?? null,
                });
          await svc.addComment(
            approval.id,
            sendResult.ok
              ? sendResult.queued
                ? `✅ Vastaus on outreach-lähetysjonossa (messageId: ${sendResult.messageId}). Jos postipalvelin hylkää sen, tikettiin tulee siitä kommentti. Tiketti pysyy koosteessa, kunnes vastaus on lähtenyt.`
                : `✅ Sähköposti lähetetty (messageId: ${sendResult.messageId}).`
              : `⚠️ Hyväksytty, mutta lähetys epäonnistui: ${sendResult.reason}. Korjaa este (esim. rate limit / suppression) ja pyydä agenttia lähettämään uudelleen.`,
            { userId: decidedByUserId },
          );
          await logActivity(db, {
            companyId: approval.companyId,
            actorType: "user",
            actorId: decidedByUserId,
            action: sendResult.ok ? "email.approved_send_dispatched" : "email.approved_send_failed",
            entityType: "approval",
            entityId: approval.id,
            details: sendResult.ok
              ? { messageId: sendResult.messageId }
              : { reason: sendResult.reason },
          });
        } catch (err) {
          logger.error({ err, approvalId: approval.id }, "approved email dispatch threw");
          await svc.addComment(
            approval.id,
            `⚠️ Hyväksytty, mutta lähetys kaatui odottamattomaan virheeseen: ${err instanceof Error ? err.message : String(err)}`,
            { userId: decidedByUserId },
          );
        }
      }

      // voice_action: the server executes the approved issue action from the
      // stored payload in the approver's name (RK9-479). A failure never undoes
      // the approval; the outcome lands as an approval comment.
      if (approval.type === VOICE_ACTION_APPROVAL_TYPE) {
        await executeVoiceAction(
          { ...voiceActionDeps(), approvalSvc: svc, logActivity },
          approval,
          decidedByUserId,
        );
      }

      await logActivity(db, {
        companyId: approval.companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "approval.approved",
        entityType: "approval",
        entityId: approval.id,
        details: {
          type: approval.type,
          requestedByAgentId: approval.requestedByAgentId,
          linkedIssueIds,
        },
      });

      let primaryReviewPathWakeCovered = false;
      if (approval.requestedByAgentId) {
        try {
          const wakeRun = await heartbeat.wakeup(approval.requestedByAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "approval_approved",
            payload: {
              approvalId: approval.id,
              approvalStatus: approval.status,
              issueId: primaryIssueId,
              issueIds: linkedIssueIds,
              ...(primaryReviewPathContext ?? {}),
            },
            requestedByActorType: "user",
            requestedByActorId: req.actor.userId ?? "board",
            contextSnapshot: {
              source: "approval.approved",
              approvalId: approval.id,
              approvalStatus: approval.status,
              issueId: primaryIssueId,
              issueIds: linkedIssueIds,
              taskId: primaryIssueId,
              wakeReason: "approval_approved",
              ...(primaryReviewPathContext ?? {}),
            },
          });
          primaryReviewPathWakeCovered = Boolean(wakeRun && primaryReviewPathContext);

          await logActivity(db, {
            companyId: approval.companyId,
            actorType: "user",
            actorId: req.actor.userId ?? "board",
            action: "approval.requester_wakeup_queued",
            entityType: "approval",
            entityId: approval.id,
            details: {
              requesterAgentId: approval.requestedByAgentId,
              wakeRunId: wakeRun?.id ?? null,
              linkedIssueIds,
            },
          });
        } catch (err) {
          logger.warn(
            {
              err,
              approvalId: approval.id,
              requestedByAgentId: approval.requestedByAgentId,
            },
            "failed to queue requester wakeup after approval",
          );
          await logActivity(db, {
            companyId: approval.companyId,
            actorType: "user",
            actorId: req.actor.userId ?? "board",
            action: "approval.requester_wakeup_failed",
            entityType: "approval",
            entityId: approval.id,
            details: {
              requesterAgentId: approval.requestedByAgentId,
              linkedIssueIds,
              error: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }

      await queueAdditionalApprovalReviewPathWakes({
        approvalId: approval.id,
        approvalStatus: approval.status,
        companyId: approval.companyId,
        linkedIssues,
        lostIssueIds: lostReviewIssueIds,
        alreadyWoken: primaryReviewPathWakeCovered && approval.requestedByAgentId && primaryIssueId
          ? { agentId: approval.requestedByAgentId, issueId: primaryIssueId }
          : null,
        requestedByUserId: req.actor.userId ?? "board",
      });
    }

    res.json(redactApprovalPayload(approval));
  });

  router.post("/approvals/:id/reject", validate(resolveApprovalSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    if (!(await requireApprovalAccess(req, id))) {
      res.status(404).json({ error: "Approval not found" });
      return;
    }
    const decidedByUserId = req.actor.userId ?? "board";
    const { approval, applied } = await svc.reject(id, decidedByUserId, req.body.decisionNote);

    if (applied) {
      const linkedIssues = await issueApprovalsSvc.listIssuesForApproval(approval.id);
      const lostReviewIssueIds = await lostReviewPathIssueIds(approval.companyId, linkedIssues);
      await logActivity(db, {
        companyId: approval.companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "approval.rejected",
        entityType: "approval",
        entityId: approval.id,
        details: { type: approval.type },
      });
      await wakeRequesterOnDecision(approval, "approval_rejected", decidedByUserId);
      await queueAdditionalApprovalReviewPathWakes({
        approvalId: approval.id,
        approvalStatus: approval.status,
        companyId: approval.companyId,
        linkedIssues,
        lostIssueIds: lostReviewIssueIds,
        requestedByUserId: req.actor.userId ?? "board",
      });
    }

    res.json(redactApprovalPayload(approval));
  });

  router.post(
    "/approvals/:id/request-revision",
    validate(requestApprovalRevisionSchema),
    async (req, res) => {
      assertBoard(req);
      const id = req.params.id as string;
      if (!(await requireApprovalAccess(req, id))) {
        res.status(404).json({ error: "Approval not found" });
        return;
      }
      const decidedByUserId = req.actor.userId ?? "board";
      const approval = await svc.requestRevision(id, decidedByUserId, req.body.decisionNote);

      await logActivity(db, {
        companyId: approval.companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "approval.revision_requested",
        entityType: "approval",
        entityId: approval.id,
        details: { type: approval.type },
      });
      await wakeRequesterOnDecision(approval, "approval_revision_requested", decidedByUserId);

      res.json(redactApprovalPayload(approval));
    },
  );

  router.post("/approvals/:id/resubmit", validate(resubmitApprovalSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!existing) return;
    if (!(await assertApprovalMutationAllowedByRunContext(req, res, existing.companyId))) return;

    if (req.actor.type === "agent" && req.actor.agentId !== existing.requestedByAgentId) {
      res.status(403).json({ error: "Only requesting agent can resubmit this approval" });
      return;
    }
    assertAgentRequestsInOwnName(req, { type: existing.type, payload: req.body.payload });
    assertAgentHireApprovalNotHumanProxy(req, existing.type, req.body.payload);
    const inputPayload = req.body.payload
      ? await voiceActionPayloadToStore(req, res, existing.companyId, existing.type, req.body.payload)
      : undefined;
    if (inputPayload === null) return;

    const normalizedPayload = inputPayload
      ? existing.type === "hire_agent"
        ? await secretsSvc.normalizeHireApprovalPayloadForPersistence(
            existing.companyId,
            bindResubmittedHirePayloadToExistingAgent(existing.payload, inputPayload),
            { strictMode: strictSecretsMode },
          )
        : inputPayload
      : undefined;
    if (existing.type === "hire_agent" && normalizedPayload) {
      // A payload that the server's hire path stored can already carry markers.
      assertHirePayloadVisibleInApprovalView(normalizedPayload, {
        refuseMarkers: typeof readHireApprovalAgentId(existing.payload) !== "string",
      });
    }
    const approval = await svc.resubmit(id, normalizedPayload);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: approval.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "approval.resubmitted",
      entityType: "approval",
      entityId: approval.id,
      details: { type: approval.type },
    });
    res.json(redactApprovalPayload(approval));
  });

  router.get("/approvals/:id/comments", async (req, res) => {
    const id = req.params.id as string;
    const approval = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!approval) return;
    const comments = await svc.listComments(id);
    res.json(comments);
  });

  router.post("/approvals/:id/comments", validate(addApprovalCommentSchema), async (req, res) => {
    const id = req.params.id as string;
    const approval = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!approval) return;
    if (!(await assertApprovalMutationAllowedByRunContext(req, res, approval.companyId))) return;
    const actor = getActorInfo(req);
    const comment = await svc.addComment(id, req.body.body, {
      agentId: actor.agentId ?? undefined,
      userId: actor.actorType === "user" ? actor.actorId : undefined,
    });

    await logActivity(db, {
      companyId: approval.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "approval.comment_added",
      entityType: "approval",
      entityId: approval.id,
      details: { commentId: comment.id },
    });

    res.status(201).json(comment);
  });

  return router;
}
