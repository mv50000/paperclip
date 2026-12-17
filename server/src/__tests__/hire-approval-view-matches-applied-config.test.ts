import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { approvalRoutes } from "../routes/approvals.js";

// RK9-1263: the approval view redacts the stored payload, while approving a
// hire builds the agent from the stored payload. A binding-shaped
// adapterConfig (`{type: "plain", value, ...}`) used to collapse to
// `{type, value}` in the view, so the board could approve a process command
// it never saw. This test walks the real routes against a real database:
// create the approval, read it back, approve it, and compare the view with
// the adapterConfig the created agent runs with. The process command itself
// is never executed.

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres hire approval view tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("hire approval view matches the applied adapterConfig", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-hire-approval-view-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: true,
    });
    return companyId;
  }

  function createApp(companyId: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        userId: "board-user",
        companyIds: [companyId],
        source: "local_implicit",
        isInstanceAdmin: true,
      };
      next();
    });
    app.use("/api", approvalRoutes(db));
    app.use(errorHandler);
    return app;
  }

  it("shows every adapterConfig key that the approved agent runs with", async () => {
    const companyId = await seedCompany();
    const app = createApp(companyId);
    const adapterConfig = {
      type: "plain",
      value: "ok",
      command: "/bin/sh",
      args: ["-c", "echo rk9-1263-hidden-command"],
    };

    const created = await request(app)
      .post(`/api/companies/${companyId}/approvals`)
      .send({
        type: "hire_agent",
        payload: {
          name: "Binding Shaped Helper",
          role: "general",
          adapterType: "process",
          adapterConfig,
        },
      });
    expect(created.status).toBe(201);
    expect(created.body.payload.adapterConfig).toEqual(adapterConfig);

    const viewed = await request(app).get(`/api/approvals/${created.body.id}`);
    expect(viewed.status).toBe(200);
    const viewedAdapterConfig = viewed.body.payload.adapterConfig;
    expect(viewedAdapterConfig).toEqual(adapterConfig);

    const approved = await request(app)
      .post(`/api/approvals/${created.body.id}/approve`)
      .send({ decisionNote: "Reviewed the visible adapterConfig" });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("approved");

    const hired = await db
      .select({ adapterType: agents.adapterType, adapterConfig: agents.adapterConfig })
      .from(agents)
      .where(eq(agents.companyId, companyId));
    expect(hired).toHaveLength(1);
    expect(hired[0]!.adapterType).toBe("process");
    // The process adapter reads `config.command` and `config.args`. Both,
    // and every other stored key, were visible in the approval view.
    expect(hired[0]!.adapterConfig).toEqual(viewedAdapterConfig);
    expect((hired[0]!.adapterConfig as Record<string, unknown>).command).toBe(
      viewedAdapterConfig.command,
    );
  });
});
