// Inbound mail whose `To` header names no address of ours must still be routed
// by its SMTP envelope recipient. Incident 12.12.2026: three forged "OmaVero"
// phishing mails had `To:` equal to their own `From:`; SES delivered them to
// the OLL/SAA/AUR catch-all mailboxes (`mail.destination`), the tenant was
// resolved from that envelope, but routing only read the header — so all
// three were stored without an owner and fired OutreachInboundUnrouted.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  companyEmailConfig,
  createDb,
  emailRoutes,
  issues,
  rk9EmailMessages,
} from "@paperclipai/db";
import type { EmailService } from "../services/email/index.js";
import { createInboundRouter, type ResendEvent } from "../services/email/inbound-router.js";
import { normalizeInbound } from "../services/email/ses-inbound-adapter.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) {
  console.warn(`[envelope-route] embedded Postgres unsupported, DB suite skipped: ${support.reason ?? "unknown"}`);
}

describe("normalizeInbound: envelope recipients", () => {
  it("carries SES mail.destination as envelope_to even when the To header is present", async () => {
    const raw = [
      "From: webmaster@daigl.example",
      "To: webmaster@daigl.example",
      "Subject: OmaVero: Uusi viesti",
      "",
      "body",
    ].join("\r\n");
    const event = await normalizeInbound(Buffer.from(raw, "utf8"), {
      messageId: "ses-env-1",
      source: "webmaster@daigl.example",
      destination: ["info@env.example"],
    });
    expect(event.data.to).toEqual(["webmaster@daigl.example"]);
    expect(event.data.envelope_to).toEqual(["info@env.example"]);
  });
});

(support.supported ? describe : describe.skip)("inbound router: envelope recipient fallback", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-rk9-envelope-route-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client?.end?.({ timeout: 0 });
    await tempDb?.cleanup();
  });

  async function seedCompany(prefix: string, domain: string) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: `Env ${prefix}`, issuePrefix: prefix });
    await db
      .insert(agents)
      .values({ id: agentId, companyId, name: `Agent ${prefix}`, role: "engineer", adapterType: "claude_local" });
    await db.insert(companyEmailConfig).values({
      companyId,
      primaryDomain: domain,
      sendingDomain: domain,
      mailProvider: "ses",
      status: "verified",
    });
    await db.insert(emailRoutes).values({
      companyId,
      localPart: "*",
      domain,
      routeKey: "info",
      assignedAgentId: null,
      escalateAfterHours: 24,
      approvalRequired: true,
    });
    return companyId;
  }

  function forged(id: string, envelopeTo: string[] | undefined) {
    return {
      type: "email.received",
      created_at: new Date().toISOString(),
      data: {
        email_id: id,
        from: "webmaster@daigl.example",
        to: ["webmaster@daigl.example"],
        ...(envelopeTo ? { envelope_to: envelopeTo } : {}),
        subject: "OmaVero: Uusi viesti – Henkilön tulovero",
        text: "phish",
        headers: { "list-unsubscribe": "unsubscribe@daigl.example" },
      },
    } as unknown as ResendEvent;
  }

  async function messageRow(companyId: string, providerMessageId: string) {
    const rows = await db.select().from(rk9EmailMessages).where(eq(rk9EmailMessages.companyId, companyId));
    return rows.find((r) => r.providerMessageId === providerMessageId)!;
  }

  it("routes a forged-To message through the envelope recipient to the catch-all", async () => {
    const companyId = await seedCompany("ENA", "env-a.example");
    const router = createInboundRouter(db, { emailService: {} as EmailService });

    const result = await router.handleEvent(companyId, forged("forged-1", ["info@env-a.example"]));

    expect(result).toEqual(expect.objectContaining({ ok: true, status: "issue_created" }));
    const row = await messageRow(companyId, "forged-1");
    expect(row.routeKey).toBe("info");
    expect(row.issueId).not.toBeNull();
    const [issue] = await db.select().from(issues).where(eq(issues.id, row.issueId!));
    // Automated (List-Unsubscribe) mail is parked in backlog, never woken.
    expect(issue!.status).toBe("backlog");
  });

  it("still stores unrouted when neither To nor envelope names a routed address", async () => {
    const companyId = await seedCompany("ENB", "env-b.example");
    const router = createInboundRouter(db, { emailService: {} as EmailService });

    expect(await router.handleEvent(companyId, forged("forged-2", undefined))).toEqual({
      ok: true,
      status: "stored_unrouted",
    });
    // An envelope address on another tenant's domain must not be honoured either.
    expect(await router.handleEvent(companyId, forged("forged-3", ["info@env-a.example"]))).toEqual({
      ok: true,
      status: "stored_unrouted",
    });
  });
});
