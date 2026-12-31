// RK9-1288: stored verdicts, rate limits, the SSRF guard and the karsinta in
// drafting, against real Postgres and a fake SMTP server on loopback.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDb,
  companies,
  outreachEvents,
  outreachMailboxProbes,
  outreachMessages,
  outreachProspects,
  outreachSequences,
  outreachSuppressions,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { startFakeMx, type FakeMx, type FakeMxScript } from "./helpers/fake-mx.js";
import { domainResolver } from "./helpers/recipient-domain-resolver.js";
import { draftMessageForProspect } from "../services/outreach/draft.js";
import {
  checkRecipientMailbox,
  defaultMailboxProbeDeps,
  mailboxEmailHash,
  type MailboxProbeDeps,
} from "../services/outreach/mailbox-probe.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const DEAD = (address: string) => (address.startsWith("dead") ? "550 5.1.1 User unknown" : "250 OK");

describeEmbeddedPostgres("outreach mailbox probe (real DB, RK9-1288)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let mx!: FakeMx;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-mailbox-probe-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await mx?.close();
    await db.delete(outreachMailboxProbes);
    await db.delete(outreachSuppressions);
    await db.delete(outreachEvents);
    await db.delete(outreachMessages);
    await db.delete(outreachSequences);
    await db.delete(outreachProspects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function deps(script: FakeMxScript = { rcpt: DEAD }, over: Partial<MailboxProbeDeps> = {}): Promise<MailboxProbeDeps> {
    mx = await startFakeMx(script);
    return {
      config: { heloName: "probe.example.fi", mailFrom: "probe@example.fi", maxPerDay: 30, maxPerMxPerDay: 10 },
      resolver: domainResolver({}).resolver,
      resolve4: async () => ["127.0.0.1"],
      isBlockedAddress: () => false,
      port: mx.port,
      sessionTimeoutMs: 5_000,
      ...over,
    };
  }

  it("probes an address once and answers from the stored verdict after that", async () => {
    const d = await deps();
    expect(await checkRecipientMailbox(db, "Dead@firma.fi", d)).toEqual({ status: "reject" });
    expect(await checkRecipientMailbox(db, "dead@firma.fi", d)).toEqual({ status: "reject" });
    expect(await checkRecipientMailbox(db, "info@firma.fi", d)).toEqual({ status: "pass", outcome: "catch_all" });
    expect(await checkRecipientMailbox(db, "info@firma.fi", d)).toEqual({ status: "pass", outcome: "catch_all" });
    expect(mx.connections()).toBe(2);
    const rows = await db.select().from(outreachMailboxProbes);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.emailHash === mailboxEmailHash("dead@firma.fi"))).toMatchObject({
      mxGroup: "firma.fi",
      outcome: "mailbox_unknown",
      stage: "rcpt",
      smtpCode: 550,
      enhancedCode: "5.1.1",
    });
    expect(JSON.stringify(rows)).not.toContain("@");
  });

  it("makes one connection for concurrent checks of one address", async () => {
    const d = await deps();
    const results = await Promise.all([1, 2, 3].map(() => checkRecipientMailbox(db, "dead@firma.fi", d)));
    expect(mx.connections()).toBe(1);
    expect(results.filter((r) => r.status === "pass")).toHaveLength(0);
  });

  it("limits probes per MX operator and per day, also for concurrent requests", async () => {
    const d = await deps();
    d.config = { ...d.config!, maxPerDay: 3, maxPerMxPerDay: 2 };
    const same = await Promise.all(["a", "b", "c", "d"].map((n) => checkRecipientMailbox(db, `${n}@firma.fi`, d)));
    expect(same.filter((r) => r.status === "pass")).toHaveLength(2);
    expect(same.filter((r) => r.status === "defer" && r.detail === "mx_daily_limit")).toHaveLength(2);
    expect((await checkRecipientMailbox(db, "a@toinen.fi", d)).status).toBe("pass");
    expect(await checkRecipientMailbox(db, "a@kolmas.fi", d)).toEqual({ status: "defer", detail: "daily_limit" });
    expect(mx.connections()).toBe(3);

    await db.update(outreachMailboxProbes).set({ probedAt: new Date(Date.now() - 25 * 3_600_000) });
    expect((await checkRecipientMailbox(db, "a@kolmas.fi", d)).status).toBe("pass");
  });

  it("lets an address through when an earlier probe died, but waits for a running one", async () => {
    const d = await deps();
    const emailHash = mailboxEmailHash("dead@firma.fi");
    await db.insert(outreachMailboxProbes).values({ emailHash, mxGroup: "firma.fi", outcome: "pending" });
    expect(await checkRecipientMailbox(db, "dead@firma.fi", d)).toEqual({ status: "defer", detail: "in_progress" });
    await db.update(outreachMailboxProbes).set({ probedAt: new Date(Date.now() - 10 * 60_000) });
    expect(await checkRecipientMailbox(db, "dead@firma.fi", d)).toEqual({ status: "pass", outcome: "transient" });
    expect(mx.connections()).toBe(0);
  });

  it("never connects to a private address, a mixed answer or a literal MX", async () => {
    const real = defaultMailboxProbeDeps(domainResolver({}).resolver);
    const d = await deps({ rcpt: DEAD }, { isBlockedAddress: real.isBlockedAddress });
    const unsafe = { status: "pass", outcome: "unsafe_target" };
    let n = 0;
    for (const addresses of [["127.0.0.1"], ["10.0.0.5"], ["192.168.1.17"], ["169.254.169.254"], ["100.103.149.19"], ["8.8.8.8", "127.0.0.1"]]) {
      d.resolve4 = async () => addresses;
      expect(await checkRecipientMailbox(db, `dead@firma${n++}.fi`, d)).toEqual(unsafe);
    }
    d.isBlockedAddress = () => false;
    d.resolve4 = async () => ["127.0.0.1"];
    d.resolver = { resolveMx: async () => [{ exchange: "127.0.0.1", priority: 1 }] };
    expect(await checkRecipientMailbox(db, "dead@literaali.fi", d)).toEqual(unsafe);
    expect(mx.connections()).toBe(0);
  });

  describe("drafting", () => {
    async function seed(email: string) {
      const companyId = randomUUID();
      await db.insert(companies).values({ id: companyId, name: companyId, issuePrefix: companyId.slice(0, 6).toUpperCase() });
      const [sequence] = await db
        .insert(outreachSequences)
        .values({ companyId, name: "seq", senderIdentity: "sender@acme-oy.fi", active: true })
        .returning();
      const [prospect] = await db
        .insert(outreachProspects)
        .values({ companyId, orgName: "Firma", email, source: "manual", status: "approved" })
        .returning();
      const claude = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in tests"));
      vi.stubEnv("OUTREACH_ANTHROPIC_API_KEY", "test");
      const draft = (d?: MailboxProbeDeps) =>
        draftMessageForProspect(db, companyId, "saatavilla", prospect.id, sequence.id, domainResolver({}).resolver, d);
      return { draft, claude };
    }
    afterEach(() => vi.unstubAllEnvs());

    it("rejects a dead mailbox before the Claude call, with no message and no event", async () => {
      const { draft, claude } = await seed("dead@firma.fi");
      expect(await draft(await deps())).toEqual({ ok: false, reason: "recipient_mailbox_unknown", costUsd: 0 });
      expect(claude).not.toHaveBeenCalled();
      expect(await db.select().from(outreachMessages)).toHaveLength(0);
      expect(await db.select().from(outreachEvents)).toHaveLength(0);
    });

    it("skips the prospect for this run when the limit is reached", async () => {
      const { draft, claude } = await seed("info@firma.fi");
      const d = await deps();
      d.config = { ...d.config!, maxPerDay: 0 };
      expect(await draft(d)).toMatchObject({ ok: false, reason: "recipient_mailbox_probe_deferred" });
      expect(claude).not.toHaveBeenCalled();
    });

    it.each([
      ["catch-all", { rcpt: () => "250 OK" }],
      ["policy block", { rcpt: () => "550 5.7.1 blocked" }],
      ["greylisting", { rcpt: () => "450 4.7.1 later" }],
    ])("drafts on: %s", async (_name, script) => {
      const { draft, claude } = await seed("dead@firma.fi");
      await draft(await deps(script));
      expect(mx.connections()).toBe(1);
      expect(claude).toHaveBeenCalledTimes(1);
    });

    it("does not probe by default", async () => {
      const { draft, claude } = await seed("dead@firma.fi");
      await draft();
      expect(claude).toHaveBeenCalledTimes(1);
      expect(await db.select().from(outreachMailboxProbes)).toHaveLength(0);
    });

    it("does not probe a suppressed address", async () => {
      const { draft } = await seed("dead@firma.fi");
      await db.insert(outreachSuppressions).values({ email: "dead@firma.fi", reason: "opt_out" });
      await draft(await deps());
      expect(mx.connections()).toBe(0);
    });
  });
});
