import { beforeEach, describe, expect, it, vi } from "vitest";

const mockRegistry = vi.hoisted(() => ({
  getPolicy: vi.fn(async () => null),
  upsertMonitorRisk: vi.fn(async () => ({ id: "risk-entry-1", title: "Silent agent: TestAgent" })),
  resolveMonitorRisk: vi.fn(async () => []),
  ensureBuiltinCategories: vi.fn(async () => undefined),
}));

const mockIncidents = vi.hoisted(() => ({
  createIncident: vi.fn(async () => ({ id: "incident-1" })),
  listOpenIncidents: vi.fn(async () => []),
  findOpenByRiskEntryId: vi.fn(async () => []),
  findRecentlyResolvedByScope: vi.fn(async () => null),
  reopenIncident: vi.fn(async () => ({ id: "incident-1", status: "detected" })),
}));

vi.mock("../services/risk-registry.js", () => ({
  riskRegistryService: () => mockRegistry,
  computeRiskScore: (sev: string, lik: string) => {
    const sevMap: Record<string, number> = { critical: 5, high: 4, medium: 3, low: 2, negligible: 1 };
    const likMap: Record<string, number> = { certain: 5, likely: 4, possible: 3, unlikely: 2, rare: 1 };
    return (sevMap[sev] ?? 1) * (likMap[lik] ?? 1);
  },
}));

vi.mock("../services/risk-incidents.js", () => ({
  riskIncidentService: () => mockIncidents,
}));

vi.mock("../services/risk-playbooks.js", () => ({
  PLAYBOOKS: { AGENT_SILENT: { code: "AGENT_SILENT", autoActions: [] } },
}));

vi.mock("../middleware/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function makeAgent(overrides?: Partial<{
  id: string;
  name: string;
  status: string;
  lastHeartbeatAt: Date | null;
  runtimeConfig: Record<string, unknown>;
}>) {
  return {
    id: overrides?.id ?? "agent-1",
    name: overrides?.name ?? "TestAgent",
    status: overrides?.status ?? "active",
    lastHeartbeatAt: "lastHeartbeatAt" in (overrides ?? {})
      ? overrides!.lastHeartbeatAt
      : new Date(Date.now() - 24 * 60 * 60 * 1000),
    runtimeConfig: overrides?.runtimeConfig ?? { heartbeatIntervalSec: 3600 },
  };
}

function createDbStub(opts: {
  agents?: ReturnType<typeof makeAgent>[];
  agentsWithRoutines?: { agentId: string }[];
}) {
  const agentRows = opts.agents ?? [];
  const routineJoinRows = opts.agentsWithRoutines ?? [];

  const selectCallIndex = { current: 0 };

  function makeChain(rows: unknown[]): any {
    return {
      from: vi.fn(() => makeChain(rows)),
      where: vi.fn(() => makeChain(rows)),
      innerJoin: vi.fn(() => makeChain(rows)),
      orderBy: vi.fn(() => makeChain(rows)),
      limit: vi.fn(() => makeChain(rows)),
      then: vi.fn((resolve: (v: unknown) => unknown) => resolve(rows)),
      [Symbol.iterator]: () => rows[Symbol.iterator](),
    };
  }

  return {
    select: vi.fn(() => {
      const idx = selectCallIndex.current++;
      if (idx === 0) return makeChain(agentRows);
      if (idx === 1) return makeChain(routineJoinRows);
      return makeChain([]);
    }),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({ returning: vi.fn(async () => []) })),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({ returning: vi.fn(async () => []) })),
    })),
  };
}

describe("runAgentHealthMonitor", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockRegistry.getPolicy.mockResolvedValue(null);
    mockRegistry.upsertMonitorRisk.mockResolvedValue({ id: "risk-entry-1", title: "Silent agent: TestAgent" });
    mockRegistry.resolveMonitorRisk.mockResolvedValue([]);
    mockIncidents.findOpenByRiskEntryId.mockResolvedValue([]);
    mockIncidents.findRecentlyResolvedByScope.mockResolvedValue(null);
  });

  it("skips agents without active routines (idle by design)", async () => {
    const db = createDbStub({
      agents: [makeAgent({ id: "idle-agent", name: "IdleAgent" })],
      agentsWithRoutines: [],
    });

    const { riskMonitorService } = await import("../services/risk-monitors.js");
    const service = riskMonitorService(db as any);
    const result = await service.runAgentHealthMonitor("company-1");

    expect(mockRegistry.upsertMonitorRisk).not.toHaveBeenCalled();
    expect(mockIncidents.createIncident).not.toHaveBeenCalled();
    expect(mockRegistry.resolveMonitorRisk).toHaveBeenCalledWith(
      "company-1", "AGENT_SILENT", "agent", "idle-agent",
    );
    expect(result.incidentsCreated).toBe(0);
  });

  it("flags silent agents that have active routines", async () => {
    const db = createDbStub({
      agents: [makeAgent({ id: "active-agent", name: "ActiveAgent" })],
      agentsWithRoutines: [{ agentId: "active-agent" }],
    });

    const { riskMonitorService } = await import("../services/risk-monitors.js");
    const service = riskMonitorService(db as any);
    const result = await service.runAgentHealthMonitor("company-1");

    expect(mockRegistry.upsertMonitorRisk).toHaveBeenCalledWith(
      "company-1", "AGENT_SILENT", "agent", "active-agent",
      expect.any(Object),
      expect.objectContaining({ title: "Silent agent: ActiveAgent" }),
    );
    expect(result.risksCreated).toBe(1);
  });

  it("reads heartbeat.intervalSec: a 24 h interval with 5 h of silence does not alert", async () => {
    const db = createDbStub({
      agents: [makeAgent({
        id: "daily-agent",
        name: "DailyAgent",
        lastHeartbeatAt: new Date(Date.now() - 5 * 60 * 60 * 1000),
        runtimeConfig: { heartbeat: { enabled: true, intervalSec: 86400 } },
      })],
      agentsWithRoutines: [{ agentId: "daily-agent" }],
    });

    const { riskMonitorService } = await import("../services/risk-monitors.js");
    const result = await riskMonitorService(db as any).runAgentHealthMonitor("company-1");

    expect(mockRegistry.upsertMonitorRisk).not.toHaveBeenCalled();
    expect(result.risksCreated).toBe(0);
  });

  const H = 60 * 60 * 1000;
  const dailyRoutine = [{ agentId: "r-agent", kind: "schedule", cronExpression: "0 6 * * *" }];
  const routineAgent = (silenceMs: number, runtimeConfig: Record<string, unknown>) =>
    makeAgent({ id: "r-agent", name: "RoutineAgent", lastHeartbeatAt: new Date(Date.now() - silenceMs), runtimeConfig });

  it("timer off + daily routine + 5 h of silence: no alert", async () => {
    const db = createDbStub({
      agents: [routineAgent(5 * H, { heartbeat: { enabled: false, intervalSec: 3600 } })],
      agentsWithRoutines: dailyRoutine,
    });
    const { riskMonitorService } = await import("../services/risk-monitors.js");
    await riskMonitorService(db as any).runAgentHealthMonitor("company-1");
    expect(mockRegistry.upsertMonitorRisk).not.toHaveBeenCalled();
  });

  it("timer off + daily routine + 4 days of silence: alert with the cron period as expected interval", async () => {
    const db = createDbStub({
      agents: [routineAgent(96 * H, { heartbeat: { enabled: false } })],
      agentsWithRoutines: dailyRoutine,
    });
    const { riskMonitorService } = await import("../services/risk-monitors.js");
    await riskMonitorService(db as any).runAgentHealthMonitor("company-1");
    expect(mockRegistry.upsertMonitorRisk).toHaveBeenCalledWith(
      "company-1", "AGENT_SILENT", "agent", "r-agent",
      expect.objectContaining({ expectedIntervalSec: 86400 }),
      expect.any(Object),
    );
  });

  it("enabled timer interval beats a shorter routine period", async () => {
    const db = createDbStub({
      agents: [routineAgent(5 * H, { heartbeat: { enabled: true, intervalSec: 7 * 86400 } })],
      agentsWithRoutines: [{ agentId: "r-agent", kind: "schedule", cronExpression: "*/30 * * * *" }],
    });
    const { riskMonitorService } = await import("../services/risk-monitors.js");
    await riskMonitorService(db as any).runAgentHealthMonitor("company-1");
    expect(mockRegistry.upsertMonitorRisk).not.toHaveBeenCalled();
  });

  it("a disabled timer's intervalSec is ignored (longer routine period wins)", async () => {
    const db = createDbStub({
      agents: [routineAgent(240 * H, { heartbeat: { enabled: false, intervalSec: 99 * 86400 } })],
      agentsWithRoutines: dailyRoutine,
    });
    const { riskMonitorService } = await import("../services/risk-monitors.js");
    await riskMonitorService(db as any).runAgentHealthMonitor("company-1");
    expect(mockRegistry.upsertMonitorRisk).toHaveBeenCalledWith(
      "company-1", "AGENT_SILENT", "agent", "r-agent",
      expect.objectContaining({ expectedIntervalSec: 86400 }),
      expect.any(Object),
    );
  });

  it("falls back to 3600 s when the routine has only a webhook trigger and no timer", async () => {
    const db = createDbStub({
      agents: [routineAgent(5 * H, { heartbeat: { enabled: false } })],
      agentsWithRoutines: [{ agentId: "r-agent", kind: "webhook", cronExpression: null }],
    });
    const { riskMonitorService } = await import("../services/risk-monitors.js");
    await riskMonitorService(db as any).runAgentHealthMonitor("company-1");
    expect(mockRegistry.upsertMonitorRisk).toHaveBeenCalledWith(
      "company-1", "AGENT_SILENT", "agent", "r-agent",
      expect.objectContaining({ expectedIntervalSec: 3600 }),
      expect.any(Object),
    );
  });

  it("does not create or resolve monitor risks when the policy is disabled", async () => {
    mockRegistry.getPolicy.mockResolvedValue({
      enabled: false,
      thresholdJson: {},
      autoActions: null,
      escalationSev: null,
    });
    const db = createDbStub({
      agents: [makeAgent({ id: "active-agent", name: "ActiveAgent" })],
      agentsWithRoutines: [{ agentId: "active-agent" }],
    });

    const { riskMonitorService } = await import("../services/risk-monitors.js");
    const service = riskMonitorService(db as any);
    const result = await service.runAgentHealthMonitor("company-1");

    expect(mockRegistry.upsertMonitorRisk).not.toHaveBeenCalled();
    expect(mockRegistry.resolveMonitorRisk).not.toHaveBeenCalled();
    expect(mockIncidents.createIncident).not.toHaveBeenCalled();
    expect(result).toMatchObject({ risksCreated: 0, risksResolved: 0, incidentsCreated: 0 });
  });

  it("passes policy auto actions and escalation severity into created incidents", async () => {
    mockRegistry.getPolicy.mockResolvedValue({
      enabled: true,
      thresholdJson: {},
      autoActions: ["create_approval"],
      escalationSev: "sev2",
    });
    const db = createDbStub({
      agents: [makeAgent({ id: "active-agent", name: "ActiveAgent" })],
      agentsWithRoutines: [{ agentId: "active-agent" }],
    });

    const { riskMonitorService } = await import("../services/risk-monitors.js");
    const service = riskMonitorService(db as any);
    await service.runAgentHealthMonitor("company-1");

    expect(mockIncidents.createIncident).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        severity: "sev2",
        autoActionTypes: ["create_approval"],
      }),
    );
  });

  it("does not create duplicate incidents for same risk entry", async () => {
    mockIncidents.findOpenByRiskEntryId.mockResolvedValue([{ id: "existing-incident" }]);

    const db = createDbStub({
      agents: [makeAgent({ id: "agent-1" })],
      agentsWithRoutines: [{ agentId: "agent-1" }],
    });

    const { riskMonitorService } = await import("../services/risk-monitors.js");
    const service = riskMonitorService(db as any);
    const result = await service.runAgentHealthMonitor("company-1");

    expect(mockIncidents.createIncident).not.toHaveBeenCalled();
    expect(result.incidentsCreated).toBe(0);
    expect(result.risksCreated).toBe(1);
  });

  it("skips paused agents", async () => {
    const db = createDbStub({
      agents: [makeAgent({ id: "paused-agent", status: "paused" })],
      agentsWithRoutines: [{ agentId: "paused-agent" }],
    });

    const { riskMonitorService } = await import("../services/risk-monitors.js");
    const service = riskMonitorService(db as any);
    const result = await service.runAgentHealthMonitor("company-1");

    expect(mockRegistry.upsertMonitorRisk).not.toHaveBeenCalled();
    expect(result.risksCreated).toBe(0);
  });

  it("skips agents without lastHeartbeatAt", async () => {
    const db = createDbStub({
      agents: [makeAgent({ id: "new-agent", lastHeartbeatAt: null })],
      agentsWithRoutines: [{ agentId: "new-agent" }],
    });

    const { riskMonitorService } = await import("../services/risk-monitors.js");
    const service = riskMonitorService(db as any);
    const result = await service.runAgentHealthMonitor("company-1");

    expect(mockRegistry.upsertMonitorRisk).not.toHaveBeenCalled();
  });

  it("reopens recently resolved incident instead of creating new one", async () => {
    const recentIncident = {
      id: "old-incident-1",
      status: "resolved",
      resolvedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    };
    mockIncidents.findRecentlyResolvedByScope.mockResolvedValue(recentIncident);

    const db = createDbStub({
      agents: [makeAgent({ id: "agent-1" })],
      agentsWithRoutines: [{ agentId: "agent-1" }],
    });

    const { riskMonitorService } = await import("../services/risk-monitors.js");
    const service = riskMonitorService(db as any);
    const result = await service.runAgentHealthMonitor("company-1");

    expect(mockIncidents.reopenIncident).toHaveBeenCalledWith(
      "company-1", "old-incident-1", "risk-entry-1", expect.any(String),
    );
    expect(mockIncidents.createIncident).not.toHaveBeenCalled();
    expect(result.incidentsCreated).toBe(1);
  });

  it("resolves risk for agents within expected silence window", async () => {
    const db = createDbStub({
      agents: [makeAgent({ id: "healthy-agent", lastHeartbeatAt: new Date(Date.now() - 1000) })],
      agentsWithRoutines: [{ agentId: "healthy-agent" }],
    });

    const { riskMonitorService } = await import("../services/risk-monitors.js");
    const service = riskMonitorService(db as any);
    const result = await service.runAgentHealthMonitor("company-1");

    expect(mockRegistry.resolveMonitorRisk).toHaveBeenCalledWith(
      "company-1", "AGENT_SILENT", "agent", "healthy-agent",
    );
    expect(result.risksResolved).toBe(1);
  });
});

/**
 * RK9-305. The governance drift detector flags any agent whose configured model
 * is not on the allow-list. If the allow-list names a model the claude_local
 * adapter does not offer, the board cannot pick a compliant model in the UI; if
 * the adapter offers a model the allow-list lacks (Opus 5.5 before #106), every
 * agent moved to it is flagged as drift. Pin both lists together here, so an
 * upstream merge that rewrites either one fails CI instead of production.
 */
describe("default model allow-list", () => {
  it("names only models the claude_local adapter offers", async () => {
    const { DEFAULT_ALLOWED_MODELS } = await import("../services/risk-monitors.js");
    const { models } = await import("@paperclipai/adapter-claude-local");
    const offered = new Set(models.map((model) => model.id));

    for (const id of DEFAULT_ALLOWED_MODELS) {
      expect(offered.has(id), `${id} is allowed but not offered by claude_local`).toBe(true);
    }
  });

  it("allows the fleet's current Opus 5.5 default", async () => {
    const { DEFAULT_ALLOWED_MODELS } = await import("../services/risk-monitors.js");

    expect(DEFAULT_ALLOWED_MODELS).toContain("claude-opus-5-5");
    expect(DEFAULT_ALLOWED_MODELS).toContain("claude-sonnet-5-5");
    expect(DEFAULT_ALLOWED_MODELS).toContain("claude-opus-5-6");
    expect(DEFAULT_ALLOWED_MODELS).toContain("claude-sonnet-5-6");
  });
});
