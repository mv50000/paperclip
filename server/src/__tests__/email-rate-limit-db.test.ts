// RK9-1398: the daily send limit against a real Postgres. The limiter read the
// counter in the shape of another driver, got 0 every time and never stopped a
// send. Only the mail provider is replaced here.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  companyEmailConfig,
  createDb,
  emailOutboundAudit,
  emailRateLimits,
  emailRoutes,
  rk9EmailMessages,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.ts";

const providerSend = vi.hoisted(() => vi.fn());
vi.mock("../services/email/provider.js", () => ({ createMailProvider: () => ({ send: providerSend }) }));

import { createEmailService } from "../services/email/index.ts";
import { COMPANY_AGENT_SENTINEL } from "../services/email/rate-limiter.ts";

describe("daily e-mail limit", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const [agentA, agentB] = [randomUUID(), randomUUID()];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-email-rate-limit-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Saatavilla", issuePrefix: "SAA" });
    await db.insert(agents).values(
      [agentA, agentB].map((id) => ({ id, companyId, name: id, role: "general", adapterType: "process" })),
    );
    await db.insert(emailRoutes).values({ companyId, localPart: "tuki", domain: "saatavilla.fi", routeKey: "tuki" });
  }, 120_000);

  beforeEach(async () => {
    for (const table of [emailRateLimits, emailOutboundAudit, rk9EmailMessages, companyEmailConfig]) await db.delete(table);
    providerSend.mockReset();
    providerSend.mockImplementation(async () => ({ ok: true, providerMessageId: randomUUID() }));
  });

  afterAll(async () => {
    await db?.$client?.end?.({ timeout: 5 });
    await tempDb?.cleanup();
  });

  const setLimits = (maxPerAgentPerDay: number, maxPerCompanyPerDay: number) =>
    db.insert(companyEmailConfig).values({
      companyId,
      primaryDomain: "saatavilla.fi",
      sendingDomain: "saatavilla.fi",
      mailProvider: "ses",
      status: "verified",
      maxPerAgentPerDay,
      maxPerCompanyPerDay,
    });

  const send = (agentId: string | null) =>
    createEmailService(db).sendEmail({
      companyId,
      agentId,
      runId: null,
      routeKey: "tuki",
      to: ["asiakas@example.com"],
      subject: "Hei",
      bodyMarkdown: "Hei",
    });

  const counts = async () =>
    Object.fromEntries((await db.select().from(emailRateLimits)).map((row) => [row.agentId, row.count]));

  it("stops the third send of an agent when the agent limit is 2", async () => {
    await setLimits(2, 500);
    expect(await send(agentA)).toMatchObject({ ok: true });
    expect(await send(agentA)).toMatchObject({ ok: true });
    expect(await send(agentA)).toEqual({ ok: false, reason: "rate_limit", scope: "agent" });
    expect(providerSend).toHaveBeenCalledTimes(2);
    // A refused send does not use up the company's quota, and another agent still has its own.
    expect(await counts()).toEqual({ [agentA]: 2, [COMPANY_AGENT_SENTINEL]: 2 });
    expect(await send(agentB)).toMatchObject({ ok: true });
  });

  it("stops the third send of the company when the company limit is 2, whoever sends", async () => {
    await setLimits(50, 2);
    expect(await send(agentA)).toMatchObject({ ok: true });
    expect(await send(null)).toMatchObject({ ok: true });
    expect(await send(agentB)).toEqual({ ok: false, reason: "rate_limit", scope: "company" });
    expect(await send(null)).toEqual({ ok: false, reason: "rate_limit", scope: "company" });
    expect(providerSend).toHaveBeenCalledTimes(2);
    expect(await counts()).toEqual({ [agentA]: 1, [agentB]: 0, [COMPANY_AGENT_SENTINEL]: 2 });
  });

  it("does not let sends at the same moment go over the limit", async () => {
    await setLimits(2, 500);
    const results = await Promise.all(Array.from({ length: 8 }, () => send(agentA)));
    expect(results.filter((result) => result.ok)).toHaveLength(2);
    expect(providerSend).toHaveBeenCalledTimes(2);
  });
});
