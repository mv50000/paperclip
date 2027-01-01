// RK9 Custom (RK9-705): automatic GitHub skill import and refresh is opt-in in the fork.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, projects, projectSkillSources } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { projectService } from "../services/projects.js";
import { assertSkillSourceAutoSyncEnabled, skillSourceAutoSyncEnabled } from "../services/skill-source-sync-gate-rk9.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const ENV = "PAPERCLIP_SKILL_SOURCE_SYNC_ENABLED";
const original = process.env[ENV];
afterEach(() => {
  if (original === undefined) delete process.env[ENV];
  else process.env[ENV] = original;
});

describe("skill source auto sync gate (RK9-705)", () => {
  it("is off unless the operator writes true", () => {
    expect(skillSourceAutoSyncEnabled({})).toBe(false);
    for (const value of ["", "false", "0", "1", "yes"]) expect(skillSourceAutoSyncEnabled({ [ENV]: value })).toBe(false);
    expect(skillSourceAutoSyncEnabled({ [ENV]: " TRUE " })).toBe(true);
  });

  it("refuses a queued project import that no worker would run", () => {
    delete process.env[ENV];
    expect(() => assertSkillSourceAutoSyncEnabled()).toThrow(/Automatic project skill import is off/);
    process.env[ENV] = "true";
    expect(() => assertSkillSourceAutoSyncEnabled()).not.toThrow();
  });

  it("starts the background worker only behind the gate", () => {
    const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    const starts = source.split("\n").filter((line) => line.includes("skillSourceSync.start("));
    expect(starts).toEqual(["  if (skillSourceAutoSyncEnabled()) skillSourceSync.start(deliveryWork);"]);
  });
});

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("project workspace attachment (RK9-705)", () => {
  let testDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    testDb = await startEmbeddedPostgresTestDatabase("paperclip-skill-sync-gate-");
    db = createDb(testDb.connectionString);
  }, 60_000);
  afterAll(async () => { await testDb?.cleanup(); });

  async function attach(repoUrl: string) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Gate", issuePrefix: `G${companyId.slice(0, 5).toUpperCase()}` });
    const [project] = await db.insert(projects).values({ companyId, name: "Gate" }).returning();
    const service = projectService(db, { captureWorkspaceUpdates: false });
    const workspace = await service.createWorkspace(project!.id, { name: "main", sourceType: "git_repo", repoUrl });
    return { service, project: project!, workspace: workspace! };
  }
  const bindings = (workspaceId: string) => db.select().from(projectSkillSources).where(eq(projectSkillSources.workspaceId, workspaceId));

  it("queues no GitHub import when the gate is off", async () => {
    delete process.env[ENV];
    const { workspace } = await attach("https://github.com/acme/off");
    expect(await bindings(workspace.id)).toEqual([]);
  });

  it("queues the import when the operator opts in, and a repository change with the gate off stops the old binding", async () => {
    process.env[ENV] = "true";
    const { service, project, workspace } = await attach("https://github.com/acme/on");
    expect(await bindings(workspace.id)).toMatchObject([{ repositoryUrl: "https://github.com/acme/on", active: true }]);
    delete process.env[ENV];
    await service.updateWorkspace(project.id, workspace.id, { repoUrl: "https://github.com/acme/next" });
    expect(await bindings(workspace.id)).toMatchObject([{ repositoryUrl: "https://github.com/acme/on", active: false }]);
  });
});
