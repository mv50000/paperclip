import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockOutreach = vi.hoisted(() => ({
  importProspects: vi.fn(),
  listProspects: vi.fn(),
  getProspect: vi.fn(),
  createProspect: vi.fn(),
  updateProspect: vi.fn(),
  saveProspectAudit: vi.fn(),
  deleteProspect: vi.fn(),
  listSequences: vi.fn(),
  getSequence: vi.fn(),
  createSequence: vi.fn(),
  updateSequence: vi.fn(),
  deleteSequence: vi.fn(),
  listMessages: vi.fn(),
  getMessage: vi.fn(),
  createDraftMessage: vi.fn(),
  approveMessage: vi.fn(),
  rejectMessage: vi.fn(),
  listEvents: vi.fn(),
  recordEvent: vi.fn(),
  recordOptOut: vi.fn(),
  listOutreachSuppressions: vi.fn(),
  addOutreachSuppression: vi.fn(),
  findOutreachSuppressed: vi.fn(),
  updateDraftMessage: vi.fn(),
  enrichProspects: vi.fn(),
  draftMessages: vi.fn(),
  listActivePauses: vi.fn(),
  listPauseHistory: vi.fn(),
  pauseSender: vi.fn(),
  resumeSender: vi.fn(),
  currentDnsblListing: vi.fn(() => null),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());
const mockCloseRefusedReplyIssues = vi.hoisted(() => vi.fn(async () => []));

vi.mock("../services/outreach/index.js", () => mockOutreach);
vi.mock("../services/outreach/reply-issues.js", () => ({ closeRefusedReplyIssues: mockCloseRefusedReplyIssues }));
vi.mock("../services/index.js", () => ({ logActivity: mockLogActivity }));

const BOARD_ACTOR = {
  type: "board",
  userId: "user-1",
  companyIds: ["company-1"],
  source: "session",
  isInstanceAdmin: false,
  memberships: [{ companyId: "company-1", status: "active", membershipRole: "admin" }],
};

async function createApp(actor: Record<string, unknown> = BOARD_ACTOR) {
  vi.resetModules();
  const [{ errorHandler }, { outreachRoutes }] = await Promise.all([
    import("../middleware/index.js") as Promise<typeof import("../middleware/index.js")>,
    import("../routes/outreach.js") as Promise<typeof import("../routes/outreach.js")>,
  ]);
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use((req, _res, next) => {
    (req as any).actor = { ...actor };
    next();
  });
  app.use("/api", outreachRoutes({} as any));
  app.use(errorHandler);
  return app;
}

async function requestApp(app: express.Express, build: (baseUrl: string) => request.Test) {
  const { createServer } = await vi.importActual<typeof import("node:http")>("node:http");
  const server = createServer(app);
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no tcp port");
    return await build(`http://127.0.0.1:${address.port}`);
  } finally {
    if (server.listening) await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
}

describe("outreach routes", { sequential: true }, () => {
  beforeEach(() => {
    for (const mock of Object.values(mockOutreach)) mock.mockReset();
    mockLogActivity.mockReset();
    mockLogActivity.mockResolvedValue(undefined);
  });

  it("imports a 100-prospect JSON batch and reports rejected rows", async () => {
    const prospects = Array.from({ length: 100 }, (_, i) => ({
      orgName: `Org ${i}`,
      email: `Contact${i}@Example.fi`,
      source: "prh",
      businessId: "1234567-8",
    }));
    mockOutreach.importProspects.mockResolvedValue({
      imported: 97,
      rejected: [
        { index: 5, email: "contact5@example.fi", reason: "duplicate_existing" },
        { index: 9, email: "contact9@example.fi", reason: "suppressed" },
        { index: 42, email: "contact42@example.fi", reason: "duplicate_in_batch" },
      ],
      ids: [],
    });

    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/prospects/import").send({ prospects }),
    );

    expect(res.status).toBe(201);
    expect(res.body.imported).toBe(97);
    expect(res.body.rejected).toHaveLength(3);
    const [, companyId, rows] = mockOutreach.importProspects.mock.calls[0];
    expect(companyId).toBe("company-1");
    expect(rows).toHaveLength(100);
    // Validator normalised the e-mail and filled the legal basis before the service saw it.
    expect(rows[0].email).toBe("contact0@example.fi");
    expect(rows[0].legalBasis).toBe("b2b_legitimate_interest");
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "outreach.prospects.imported", companyId: "company-1" }),
    );
  });

  it("rejects an import that is missing source/legal fields with 400 and never touches the service", async () => {
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base)
        .post("/api/companies/company-1/outreach/prospects/import")
        .send({ prospects: [{ orgName: "X", email: "x@example.fi" }] }),
    );
    expect(res.status).toBe(400);
    expect(mockOutreach.importProspects).not.toHaveBeenCalled();
  });

  it("forbids an agent of another company", async () => {
    const app = await createApp({ type: "agent", agentId: "agent-9", companyId: "company-2" });
    const res = await requestApp(app, (base) => request(base).get("/api/companies/company-1/outreach/prospects"));
    expect(res.status).toBe(403);
    expect(mockOutreach.listProspects).not.toHaveBeenCalled();
  });

  it("forbids viewer members from writing", async () => {
    const app = await createApp({
      ...BOARD_ACTOR,
      memberships: [{ companyId: "company-1", status: "active", membershipRole: "viewer" }],
    });
    const res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/suppressions").send({ email: "a@b.fi" }),
    );
    expect(res.status).toBe(403);
    expect(mockOutreach.addOutreachSuppression).not.toHaveBeenCalled();
  });

  it("approve maps service verdicts to 404/409 and audits success", async () => {
    mockOutreach.approveMessage.mockResolvedValueOnce({ ok: false, reason: "not_found" });
    const app = await createApp();
    let res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/messages/11111111-1111-1111-1111-111111111111/approve").send({}),
    );
    expect(res.status).toBe(404);

    mockOutreach.approveMessage.mockResolvedValueOnce({ ok: false, reason: "prospect_not_contactable", status: "draft" });
    res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/messages/11111111-1111-1111-1111-111111111111/approve"),
    );
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("prospect_not_contactable");

    mockOutreach.approveMessage.mockResolvedValueOnce({ ok: true, message: { id: "m1", status: "approved" } });
    res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/messages/11111111-1111-1111-1111-111111111111/approve"),
    );
    expect(res.status).toBe(200);
    expect(mockOutreach.approveMessage).toHaveBeenLastCalledWith(
      expect.anything(),
      "company-1",
      "11111111-1111-1111-1111-111111111111",
      "user-1",
    );
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "outreach.message.approved" }));
  });

  it("reject requires a reason", async () => {
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/messages/11111111-1111-1111-1111-111111111111/reject").send({}),
    );
    expect(res.status).toBe(400);
    expect(mockOutreach.rejectMessage).not.toHaveBeenCalled();
  });

  it("agents cannot write the global suppression list directly nor via opt-out events", async () => {
    const agent = { type: "agent", agentId: "agent-1", companyId: "company-1" };
    const app = await createApp(agent);
    let res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/suppressions").send({ email: "a@b.fi" }),
    );
    expect(res.status).toBe(403);
    expect(mockOutreach.addOutreachSuppression).not.toHaveBeenCalled();
    res = await requestApp(app, (base) => request(base).get("/api/companies/company-1/outreach/suppressions"));
    expect(res.status).toBe(403);
    expect(mockOutreach.listOutreachSuppressions).not.toHaveBeenCalled();

    for (const type of ["unsubscribe", "complaint", "bounce_hard"]) {
      res = await requestApp(app, (base) =>
        request(base)
          .post("/api/companies/company-1/outreach/events")
          .send({ prospectId: "11111111-1111-1111-1111-111111111111", type }),
      );
      expect(res.status).toBe(403);
    }
    expect(mockOutreach.recordEvent).not.toHaveBeenCalled();
    expect(mockOutreach.recordOptOut).not.toHaveBeenCalled();

    // Informational events are fine for agents.
    mockOutreach.recordEvent.mockResolvedValue({
      ok: true,
      event: { id: "e1", type: "reply", prospectId: "11111111-1111-1111-1111-111111111111" },
      prospectStatus: "replied",
      suppressed: false,
    });
    res = await requestApp(app, (base) =>
      request(base)
        .post("/api/companies/company-1/outreach/events")
        .send({ prospectId: "11111111-1111-1111-1111-111111111111", type: "reply" }),
    );
    expect(res.status).toBe(201);

    // RK9-1368: the marker that takes a bounce out of the auto-pause rate is
    // set by the inbound mail pipeline only.
    mockOutreach.recordEvent.mockClear();
    res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/events").send({
        prospectId: "11111111-1111-1111-1111-111111111111",
        type: "reply",
        payload: { humanThreadReply: true },
      }),
    );
    expect(res.status).toBe(400);
    expect(mockOutreach.recordEvent).not.toHaveBeenCalled();
  });

  it("board actors can record opt-out events", async () => {
    mockOutreach.recordOptOut.mockResolvedValue({
      ok: true,
      event: { id: "e2", type: "unsubscribe", prospectId: "11111111-1111-1111-1111-111111111111" },
      prospectStatus: "unsubscribed",
      suppressed: true,
    });
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base)
        .post("/api/companies/company-1/outreach/events")
        .send({ prospectId: "11111111-1111-1111-1111-111111111111", type: "unsubscribe" }),
    );
    expect(res.status).toBe(201);
    expect(res.body.suppressed).toBe(true);
  });

  it("malformed path ids are 404, not 500", async () => {
    const app = await createApp();
    const res = await requestApp(app, (base) => request(base).get("/api/companies/company-1/outreach/prospects/not-a-uuid"));
    expect(res.status).toBe(404);
    expect(mockOutreach.getProspect).not.toHaveBeenCalled();
  });

  // RK9-1181: site audit results are saved through a validated, company-scoped route
  it("audit PUT strips unknown keys, passes a company-scoped save and logs the verdict", async () => {
    mockOutreach.saveProspectAudit.mockResolvedValueOnce({
      prospect: { id: "11111111-1111-1111-1111-111111111111" },
      audit: {
        url: "https://acme.fi/",
        auditedAt: "2026-12-12T10:00:00.000Z",
        findings: [{ id: "contact_no_phone", category: "contact", severity: "high", evidence: "Ei numeroa." }],
        error: null,
        qualification: { qualified: true, salesFindingIds: ["contact_no_phone"] },
      },
    });
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base)
        .put("/api/companies/company-1/outreach/prospects/11111111-1111-1111-1111-111111111111/audit")
        .send({
          url: "https://acme.fi/",
          auditedAt: "2026-12-12T10:00:00.000Z",
          findings: [
            { id: "contact_no_phone", category: "contact", severity: "high", evidence: "Ei numeroa.", fixHint: "x", details: { a: 1 } },
          ],
          meta: { lighthouse: {} },
        }),
    );
    expect(res.status).toBe(200);
    expect(res.body.audit.qualification.qualified).toBe(true);
    const [, companyId, prospectId, body] = mockOutreach.saveProspectAudit.mock.calls[0];
    expect(companyId).toBe("company-1");
    expect(prospectId).toBe("11111111-1111-1111-1111-111111111111");
    expect(body).not.toHaveProperty("meta");
    expect(body.findings[0]).toEqual({ id: "contact_no_phone", category: "contact", severity: "high", evidence: "Ei numeroa." });
    expect(body.auditedAt).toBeInstanceOf(Date);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "outreach.prospect.audited",
        entityId: "11111111-1111-1111-1111-111111111111",
        details: { findings: 1, failed: false, qualified: true, reason: null },
      }),
    );
  });

  it("audit PUT rejects malformed findings with 400 and an unknown prospect with 404", async () => {
    const app = await createApp();
    const url = "/api/companies/company-1/outreach/prospects/11111111-1111-1111-1111-111111111111/audit";
    for (const body of [
      { findings: [{ id: "Bad Id!", evidence: "x" }] },
      { findings: [{ id: "contact_no_phone", evidence: "" }] },
      { findings: [{ id: "contact_no_phone", evidence: "x".repeat(1001) }] },
      { findings: Array.from({ length: 101 }, () => ({ id: "contact_no_phone", evidence: "x" })) },
      { url: "javascript:alert(1)", findings: [] },
    ]) {
      const res = await requestApp(app, (base) => request(base).put(url).send(body));
      expect(res.status).toBe(400);
    }
    expect(mockOutreach.saveProspectAudit).not.toHaveBeenCalled();

    mockOutreach.saveProspectAudit.mockResolvedValueOnce(null);
    const res = await requestApp(app, (base) => request(base).put(url).send({ findings: [] }));
    expect(res.status).toBe(404);
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("audit PUT refuses another company's path", async () => {
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base)
        .put("/api/companies/company-2/outreach/prospects/11111111-1111-1111-1111-111111111111/audit")
        .send({ findings: [] }),
    );
    expect(res.status).toBe(403);
    expect(mockOutreach.saveProspectAudit).not.toHaveBeenCalled();
  });

  // RK9-1184: the findings reach the drafting prompt, so only the board writes them.
  it("audit PUT is board only: an agent key of the same company gets 403", async () => {
    const app = await createApp({ type: "agent", agentId: "agent-1", companyId: "company-1", source: "agent_key" });
    const res = await requestApp(app, (base) =>
      request(base)
        .put("/api/companies/company-1/outreach/prospects/11111111-1111-1111-1111-111111111111/audit")
        .send({ url: "https://acme.fi/", findings: [{ id: "contact_no_phone", evidence: "keksitty" }] }),
    );
    expect(res.status).toBe(403);
    expect(mockOutreach.saveProspectAudit).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("prospect PATCH maps the service's invalid_transition to 409", async () => {
    mockOutreach.updateProspect.mockResolvedValueOnce({ ok: false, reason: "invalid_transition" });
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base)
        .patch("/api/companies/company-1/outreach/prospects/11111111-1111-1111-1111-111111111111")
        .send({ status: "approved" }),
    );
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("invalid_transition");
  });

  it("suppression add is idempotent (201 on create, 200 on existing) and has no DELETE route", async () => {
    mockOutreach.addOutreachSuppression
      .mockResolvedValueOnce({ created: true, entry: { id: "s1", email: "a@b.fi", reason: "manual" } })
      .mockResolvedValueOnce({ created: false, entry: { id: "s1", email: "a@b.fi", reason: "manual" } });
    const app = await createApp();
    let res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/suppressions").send({ email: "A@B.fi" }),
    );
    expect(res.status).toBe(201);
    expect(mockOutreach.addOutreachSuppression).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ email: "a@b.fi", reason: "manual", sourceCompanyId: "company-1" }),
    );
    res = await requestApp(app, (base) =>
      request(base)
        .post("/api/companies/company-1/outreach/suppressions")
        .send({ email: "a@b.fi", note: "soitti", prospectRefused: true }),
    );
    expect(res.status).toBe(200);
    // RK9-1023: both posts reach the reply issues, also when the address was
    // already listed. RK9-1367: `reply-issues.ts` decides if it is a refusal.
    expect(mockCloseRefusedReplyIssues).toHaveBeenCalledTimes(2);
    expect(mockCloseRefusedReplyIssues).toHaveBeenLastCalledWith(expect.anything(), {
      companyId: "company-1",
      email: "a@b.fi",
      reason: "manual",
      note: "soitti",
      prospectRefused: true,
      actor: { actorType: "user", actorId: "user-1", agentId: null, runId: null },
    });
    res = await requestApp(app, (base) => request(base).delete("/api/companies/company-1/outreach/suppressions/s1"));
    expect(res.status).toBe(404);
  });

  it("suppression check returns only the suppressed subset", async () => {
    mockOutreach.findOutreachSuppressed.mockResolvedValue(new Set(["b@x.fi"]));
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/suppressions/check").send({ emails: ["A@x.fi", "B@x.fi"] }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ suppressed: ["b@x.fi"] });
  });

  it("ignores unknown status filters instead of passing them to the service", async () => {
    mockOutreach.listProspects.mockResolvedValue([]);
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base).get("/api/companies/company-1/outreach/prospects?status=bogus&limit=10"),
    );
    expect(res.status).toBe(200);
    expect(mockOutreach.listProspects).toHaveBeenCalledWith(expect.anything(), "company-1", {
      status: undefined,
      limit: 10,
      unenriched: false,
      retryFailed: false,
      recheckNoEmail: false,
    });
  });

  // RK9-351: the CLI asks the server for prospects enrichment can still act on.
  it("passes unenriched=true through to the service", async () => {
    mockOutreach.listProspects.mockResolvedValue([]);
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base).get("/api/companies/company-1/outreach/prospects?status=new&limit=5&unenriched=true"),
    );
    expect(res.status).toBe(200);
    expect(mockOutreach.listProspects).toHaveBeenCalledWith(expect.anything(), "company-1", {
      status: "new",
      limit: 5,
      unenriched: true,
      retryFailed: false,
      recheckNoEmail: false,
    });
  });

  it("accepts unenriched=1/TRUE and retryFailed, rejects garbage with 400", async () => {
    mockOutreach.listProspects.mockResolvedValue([]);
    const app = await createApp();
    const ok = await requestApp(app, (base) =>
      request(base).get("/api/companies/company-1/outreach/prospects?unenriched=TRUE&retryFailed=1"),
    );
    expect(ok.status).toBe(200);
    expect(mockOutreach.listProspects).toHaveBeenLastCalledWith(
      expect.anything(),
      "company-1",
      expect.objectContaining({ unenriched: true, retryFailed: true }),
    );
    const bad = await requestApp(app, (base) =>
      request(base).get("/api/companies/company-1/outreach/prospects?unenriched=yes"),
    );
    expect(bad.status).toBe(400);
  });

  // --- RK9-196 ---------------------------------------------------------

  it("message PATCH edits a draft and audits it, but 409s once it's no longer a draft", async () => {
    mockOutreach.updateDraftMessage.mockResolvedValueOnce({ ok: true, message: { id: "m1", subject: "New" } });
    const app = await createApp();
    let res = await requestApp(app, (base) =>
      request(base)
        .patch("/api/companies/company-1/outreach/messages/11111111-1111-1111-1111-111111111111")
        .send({ subject: "New" }),
    );
    expect(res.status).toBe(200);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "outreach.message.edited" }));

    mockOutreach.updateDraftMessage.mockResolvedValueOnce({ ok: false, reason: "not_a_draft" });
    res = await requestApp(app, (base) =>
      request(base)
        .patch("/api/companies/company-1/outreach/messages/11111111-1111-1111-1111-111111111111")
        .send({ subject: "New" }),
    );
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("not_a_draft");
  });

  it("message PATCH rejects an empty body with 400 before touching the service", async () => {
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base).patch("/api/companies/company-1/outreach/messages/11111111-1111-1111-1111-111111111111").send({}),
    );
    expect(res.status).toBe(400);
    expect(mockOutreach.updateDraftMessage).not.toHaveBeenCalled();
  });

  // --- RK9-453: edit / approve / reject are board-only ----------------------

  const MESSAGE_URL = "/api/companies/company-1/outreach/messages/11111111-1111-1111-1111-111111111111";

  it("an agent key of the same company gets 403 on message edit, approve and reject", async () => {
    const app = await createApp({ type: "agent", agentId: "agent-1", companyId: "company-1", source: "agent_key" });
    let res = await requestApp(app, (base) => request(base).patch(MESSAGE_URL).send({ subject: "Agent edit" }));
    expect(res.status).toBe(403);
    res = await requestApp(app, (base) => request(base).post(`${MESSAGE_URL}/approve`).send({}));
    expect(res.status).toBe(403);
    res = await requestApp(app, (base) => request(base).post(`${MESSAGE_URL}/reject`).send({ reason: "agent" }));
    expect(res.status).toBe(403);
    expect(mockOutreach.updateDraftMessage).not.toHaveBeenCalled();
    expect(mockOutreach.approveMessage).not.toHaveBeenCalled();
    expect(mockOutreach.rejectMessage).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it.each([
    ["user session", BOARD_ACTOR],
    // The Telegram approval listener authenticates with a pcp_board_ key.
    ["board API key", { ...BOARD_ACTOR, source: "board_key", keyId: "key-1" }],
  ])("a %s can still edit, approve and reject a message", async (_label, actor) => {
    mockOutreach.updateDraftMessage.mockResolvedValueOnce({ ok: true, message: { id: "m1", subject: "New" } });
    mockOutreach.approveMessage.mockResolvedValueOnce({ ok: true, message: { id: "m1", status: "approved" } });
    mockOutreach.rejectMessage.mockResolvedValueOnce({ ok: false, reason: "invalid_transition", status: "approved" });
    const app = await createApp(actor);
    let res = await requestApp(app, (base) => request(base).patch(MESSAGE_URL).send({ subject: "New" }));
    expect(res.status).toBe(200);
    res = await requestApp(app, (base) => request(base).post(`${MESSAGE_URL}/approve`).send({}));
    expect(res.status).toBe(200);
    expect(mockOutreach.approveMessage).toHaveBeenLastCalledWith(
      expect.anything(),
      "company-1",
      "11111111-1111-1111-1111-111111111111",
      "user-1",
    );
    res = await requestApp(app, (base) => request(base).post(`${MESSAGE_URL}/reject`).send({ reason: "too late" }));
    expect(res.status).toBe(409);
    expect(mockOutreach.rejectMessage).toHaveBeenCalledTimes(1);
  });

  it("prospect enrich batches ids and audits the outcome", async () => {
    mockOutreach.enrichProspects.mockResolvedValueOnce({
      results: [
        { prospectId: "11111111-1111-1111-1111-111111111111", ok: true },
        { prospectId: "22222222-2222-2222-2222-222222222222", ok: false, reason: "scrape_failed" },
      ],
      firecrawlRequests: 3,
    });
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base)
        .post("/api/companies/company-1/outreach/prospects/enrich")
        .send({ prospectIds: ["11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222"] }),
    );
    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(2);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "outreach.prospects.enriched",
        details: expect.objectContaining({ requested: 2, succeeded: 1, firecrawlRequests: 3 }),
      }),
    );
    expect(res.body.firecrawlRequests).toBe(3);
  });

  // RK9-1333
  it("prospect enrich passes recheckEmail and maxRequests through, and validates them", async () => {
    mockOutreach.enrichProspects.mockResolvedValueOnce({ results: [], firecrawlRequests: 0 });
    const app = await createApp();
    const id = "11111111-1111-1111-1111-111111111111";
    const ok = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/prospects/enrich").send({ prospectIds: [id], recheckEmail: true, maxRequests: 40 }),
    );
    expect(ok.status).toBe(200);
    expect(mockOutreach.enrichProspects).toHaveBeenCalledWith(expect.anything(), "company-1", [id], { recheckEmail: true, maxRequests: 40 });
    const bad = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/prospects/enrich").send({ prospectIds: [id], maxRequests: 2 }),
    );
    expect(bad.status).toBe(400);
  });

  it("passes scrapedSince as a normalised ISO date and rejects garbage with 400 (RK9-1338)", async () => {
    mockOutreach.listProspects.mockResolvedValue([]);
    const app = await createApp();
    const ok = await requestApp(app, (base) =>
      request(base).get("/api/companies/company-1/outreach/prospects?recheckNoEmail=true&scrapedSince=2026-12-18"),
    );
    expect(ok.status).toBe(200);
    expect(mockOutreach.listProspects).toHaveBeenLastCalledWith(
      expect.anything(), "company-1", expect.objectContaining({ scrapedSince: "2026-12-18T00:00:00.000Z" }),
    );
    const bad = await requestApp(app, (base) =>
      request(base).get("/api/companies/company-1/outreach/prospects?scrapedSince=2026-12-18T10:00"),
    );
    expect(bad.status).toBe(400);
  });

  it("passes recheckNoEmail through to the prospect list", async () => {
    mockOutreach.listProspects.mockResolvedValue([]);
    const app = await createApp();
    const res = await requestApp(app, (base) => request(base).get("/api/companies/company-1/outreach/prospects?recheckNoEmail=true"));
    expect(res.status).toBe(200);
    expect(mockOutreach.listProspects).toHaveBeenLastCalledWith(expect.anything(), "company-1", expect.objectContaining({ recheckNoEmail: true }));
  });

  it("prospect enrich rejects an empty id list with 400", async () => {
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/prospects/enrich").send({ prospectIds: [] }),
    );
    expect(res.status).toBe(400);
    expect(mockOutreach.enrichProspects).not.toHaveBeenCalled();
  });

  it("message draft batch defaults maxCostUsd to 1 and audits the run", async () => {
    mockOutreach.draftMessages.mockResolvedValueOnce({
      ok: true,
      drafted: 1,
      gateRejected: 1,
      failed: [],
      totalCostUsd: 0.01,
      stoppedForBudget: false,
    });
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base)
        .post("/api/companies/company-1/outreach/messages/draft")
        .send({ prospectIds: ["11111111-1111-1111-1111-111111111111"], company: "saatavilla" }),
    );
    expect(res.status).toBe(200);
    expect(res.body.drafted).toBe(1);
    expect(res.body.ok).toBeUndefined();
    expect(mockOutreach.draftMessages).toHaveBeenCalledWith(
      expect.anything(),
      "company-1",
      "saatavilla",
      ["11111111-1111-1111-1111-111111111111"],
      1,
      undefined,
    );
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "outreach.messages.ai_drafted" }));
  });

  it("message draft batch rejects an unknown template company with 400", async () => {
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base)
        .post("/api/companies/company-1/outreach/messages/draft")
        .send({ prospectIds: ["11111111-1111-1111-1111-111111111111"], company: "unknown" }),
    );
    expect(res.status).toBe(400);
    expect(mockOutreach.draftMessages).not.toHaveBeenCalled();
  });

  // RK9-224: a draft call never creates a message without a sequence.
  it("message draft batch forwards an explicit sequenceId", async () => {
    mockOutreach.draftMessages.mockResolvedValueOnce({
      ok: true,
      drafted: 1,
      gateRejected: 0,
      failed: [],
      totalCostUsd: 0.01,
      stoppedForBudget: false,
    });
    const app = await createApp();
    const sequenceId = "22222222-2222-2222-2222-222222222222";
    const res = await requestApp(app, (base) =>
      request(base)
        .post("/api/companies/company-1/outreach/messages/draft")
        .send({
          prospectIds: ["11111111-1111-1111-1111-111111111111"],
          company: "saatavilla",
          sequenceId,
        }),
    );
    expect(res.status).toBe(200);
    expect(mockOutreach.draftMessages).toHaveBeenCalledWith(
      expect.anything(),
      "company-1",
      "saatavilla",
      ["11111111-1111-1111-1111-111111111111"],
      1,
      sequenceId,
    );
  });

  it("message draft batch 404s an explicit sequenceId that doesn't belong to the company", async () => {
    mockOutreach.draftMessages.mockResolvedValueOnce({ ok: false, reason: "sequence_not_found" });
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base)
        .post("/api/companies/company-1/outreach/messages/draft")
        .send({
          prospectIds: ["11111111-1111-1111-1111-111111111111"],
          company: "saatavilla",
          sequenceId: "22222222-2222-2222-2222-222222222222",
        }),
    );
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "sequence_not_found" });
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("message draft batch 422s when no sequenceId is given and the active-sequence match isn't unique", async () => {
    mockOutreach.draftMessages.mockResolvedValueOnce({ ok: false, reason: "sequence_required" });
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base)
        .post("/api/companies/company-1/outreach/messages/draft")
        .send({ prospectIds: ["11111111-1111-1111-1111-111111111111"], company: "saatavilla" }),
    );
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: "sequence_required" });
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("agents cannot list, pause or resume sender identities", async () => {
    const agent = { type: "agent", agentId: "agent-1", companyId: "company-1" };
    const app = await createApp(agent);
    let res = await requestApp(app, (base) => request(base).get("/api/companies/company-1/outreach/senders/pauses"));
    expect(res.status).toBe(403);
    res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/senders/a%40b.fi/pause").send({}),
    );
    expect(res.status).toBe(403);
    res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/senders/a%40b.fi/resume").send({}),
    );
    expect(res.status).toBe(403);
    expect(mockOutreach.listActivePauses).not.toHaveBeenCalled();
    expect(mockOutreach.pauseSender).not.toHaveBeenCalled();
    expect(mockOutreach.resumeSender).not.toHaveBeenCalled();
  });

  it("board actors can list active pauses", async () => {
    mockOutreach.listActivePauses.mockResolvedValueOnce([{ id: "p1", senderIdentity: "a@b.fi", reason: "hard_bounce_rate" }]);
    const app = await createApp();
    const res = await requestApp(app, (base) => request(base).get("/api/companies/company-1/outreach/senders/pauses"));
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
  });

  it("a manual pause defaults reason to 'manual' and is idempotent (201 on create, 200 on already-paused)", async () => {
    mockOutreach.pauseSender
      .mockResolvedValueOnce({ created: true, pause: { id: "p1", senderIdentity: "a@b.fi", reason: "manual" } })
      .mockResolvedValueOnce({ created: false, pause: { id: "p1", senderIdentity: "a@b.fi", reason: "manual" } });
    const app = await createApp();
    let res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/senders/a%40b.fi/pause").send({}),
    );
    expect(res.status).toBe(201);
    expect(mockOutreach.pauseSender).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ senderIdentity: "a@b.fi", reason: "manual" }),
    );
    res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/senders/a%40b.fi/pause").send({}),
    );
    expect(res.status).toBe(200);
  });

  it("resume requires an explicit human (board) action and 409s when not currently paused", async () => {
    mockOutreach.resumeSender.mockResolvedValueOnce({ ok: false, reason: "not_paused" });
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/senders/a%40b.fi/resume").send({}),
    );
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("not_paused");
  });

  // RK9-1289: a listed sending IP must not send again after a resume.
  it("resume is refused with 409 while the sending IP is on a trustworthy DNSBL", async () => {
    mockOutreach.currentDnsblListing.mockReturnValueOnce({
      productionIp: "203.0.113.5",
      listedOn: [{ list: "zen.spamhaus.org", codes: ["127.0.0.2"] }],
    } as never);
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/senders/a%40b.fi/resume").send({}),
    );
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "dnsbl_listed", productionIp: "203.0.113.5" });
    expect(mockOutreach.resumeSender).not.toHaveBeenCalled();
  });

  it("resume succeeds and audits the resuming actor", async () => {
    mockOutreach.resumeSender.mockResolvedValueOnce({
      ok: true,
      pause: { id: "p1", senderIdentity: "a@b.fi", resumedAt: new Date().toISOString() },
    });
    const app = await createApp();
    const res = await requestApp(app, (base) =>
      request(base).post("/api/companies/company-1/outreach/senders/a%40b.fi/resume").send({}),
    );
    expect(res.status).toBe(200);
    expect(mockOutreach.resumeSender).toHaveBeenCalledWith(expect.anything(), "a@b.fi", "user-1");
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "outreach.sender.resumed" }));
  });
});
