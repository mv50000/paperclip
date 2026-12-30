// RK9-272: a bare mail to `unsub@` either suppresses the sender (their own
// domain signed it) or becomes an issue for a human. It never disappears.
// Real Postgres: the issue numbering and the open-issue limit are SQL.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  activityLog,
  companies,
  createDb,
  emailRoutes,
  issueComments,
  issues,
  outreachProspects,
  outreachSuppressions,
} from "@paperclipai/db";
import { logger } from "../middleware/logger.ts";
import { processOutreachInboundMail } from "../services/outreach/inbound.ts";
import { buildOutreachDigest } from "../services/outreach/metrics.ts";
import { MAX_OPEN_UNKNOWN_SENDER_REVIEWS, OPT_OUT_REVIEW_ORIGIN_KIND } from "../services/outreach/opt-out-review.ts";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.ts";

const DOMAIN = "outreach.rk9.fi";

describe("mail opt-out to unsub@", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const rk9 = randomUUID();
  const saa = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-opt-out-review-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values([
      { id: rk9, name: "RK9", issuePrefix: "RKN" },
      { id: saa, name: "Saatavilla", issuePrefix: "SAA" },
    ]);
    await db.insert(emailRoutes).values([
      { companyId: rk9, localPart: "rk9", domain: DOMAIN, routeKey: "outreach", createdAt: new Date("2026-09-26T00:00:00Z") },
      { companyId: saa, localPart: "saatavilla", domain: DOMAIN, routeKey: "outreach", createdAt: new Date("2026-09-14T00:00:00Z") },
    ]);
  }, 120_000);

  beforeEach(async () => {
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(outreachSuppressions);
    await db.delete(outreachProspects);
    await db.insert(outreachProspects).values({
      companyId: rk9,
      orgName: "Putki Oy",
      email: "info@putki.example",
      source: "test",
      status: "contacted",
    });
  });

  afterAll(async () => {
    await db?.$client?.end?.({ timeout: 0 });
    await tempDb?.cleanup();
  });

  const send = (from: string | null, opts: { signedBy?: string; subject?: string } = {}) =>
    processOutreachInboundMail(
      db,
      Buffer.from(
        [
          ...(opts.signedBy ? [`Authentication-Results: mail.${DOMAIN}; dkim=pass (2048-bit key) header.d=${opts.signedBy}`] : []),
          ...(from === null ? [] : [`From: ${from}`]),
          `To: unsub@${DOMAIN}`,
          `Subject: ${opts.subject ?? "unsubscribe"}`,
          `Message-ID: <${randomUUID()}@mail.example>`,
          "",
          "stop",
        ].join("\r\n"),
      ),
      { ownDomains: [DOMAIN] },
    );
  const reviews = () => db.select().from(issues).where(eq(issues.originKind, OPT_OUT_REVIEW_ORIGIN_KIND));
  const suppressed = async () => (await db.select().from(outreachSuppressions)).map((r) => r.email);
  const prospectStatus = async () => (await db.select().from(outreachProspects))[0].status;

  it("suppresses a prospect whose own domain signed the mail, with no SPF result and no issue", async () => {
    expect((await send("Putki <info@putki.example>", { signedBy: "putki.example" })).outcome).toBe("unsubscribed_by_email");
    expect(await suppressed()).toEqual(["info@putki.example"]);
    expect(await prospectStatus()).toBe("suppressed");
    expect(await reviews()).toHaveLength(0);
  });

  it.each([
    ["unsigned", undefined],
    ["signed by another domain", "evil.example"],
  ])("a mail that is %s suppresses nobody and opens one issue in the prospect's company", async (_name, signedBy) => {
    for (let i = 0; i < 2; i += 1) {
      expect((await send("info@putki.example", { signedBy })).outcome).toBe("unsubscribe_skipped_unauthenticated");
    }
    expect(await suppressed()).toEqual([]);
    expect(await prospectStatus()).toBe("contacted");
    const [issue, ...rest] = await reviews();
    expect(rest).toHaveLength(0);
    expect(issue).toMatchObject({ companyId: rk9, status: "todo", priority: "high", assigneeAgentId: null });
    expect(issue.identifier).toMatch(/^RKN-\d+$/);
    expect(issue.description).toContain("`info@putki.example` (`Putki Oy`)");

    const digest = await buildOutreachDigest(db);
    expect(digest.text).toContain(`Opt-out käsittelemättä 1: ${issue.identifier}`);
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, issue.id));
    expect((await buildOutreachDigest(db)).text).not.toContain("Opt-out käsittelemättä");
  });

  it("concurrent requests from one sender open one issue", async () => {
    await Promise.all(Array.from({ length: 5 }, () => send("info@putki.example")));
    expect(await reviews()).toHaveLength(1);
  });

  it("suppresses a signed colleague and asks a human for the address that we wrote to", async () => {
    expect((await send("matti@putki.example", { signedBy: "putki.example" })).outcome).toBe("unsubscribed_by_email");
    expect(await suppressed()).toEqual(["matti@putki.example"]);
    const [issue] = await reviews();
    expect(issue.companyId).toBe(rk9);
    expect(issue.description).toContain("info@putki.example");
  });

  it("gives an unknown sender to the owner of the oldest route, and of the `unsub` route when there is one", async () => {
    await send("joku@tuntematon.example");
    expect((await reviews())[0].companyId).toBe(saa);
    const [route] = await db.insert(emailRoutes).values({ companyId: rk9, localPart: "unsub", domain: DOMAIN, routeKey: "unsub" }).returning();
    try {
      await send("toinen@tuntematon.example");
      expect((await reviews()).map((r) => r.companyId).sort()).toEqual([rk9, saa].sort());
    } finally {
      await db.delete(emailRoutes).where(eq(emailRoutes.id, route.id));
    }
  });

  it("does not call another customer of the same mailbox provider a related prospect", async () => {
    await db.insert(outreachProspects).values({ companyId: rk9, orgName: "Toinen Oy", email: "toinen@gmail.com", source: "test" });
    await send("joku@gmail.com");
    const [issue] = await reviews();
    expect(issue.companyId).toBe(saa);
    expect(issue.description).not.toContain("toinen@gmail.com");
  });

  it("opens no issue for an address that is already on the list", async () => {
    await db.insert(outreachSuppressions).values({ email: "info@putki.example", reason: "unsubscribe" });
    await send("info@putki.example");
    expect(await reviews()).toHaveLength(0);
  });

  it("keeps a mail without a sender visible, each one", async () => {
    expect((await send(null)).outcome).toBe("unsubscribe_skipped_no_sender");
    await send(null);
    expect(await reviews()).toHaveLength(1);
    expect(await db.select().from(issueComments)).toHaveLength(1);
  });

  it("a flood of unknown senders fills one shared issue and never hides a prospect", async () => {
    for (let i = 0; i < MAX_OPEN_UNKNOWN_SENDER_REVIEWS + 3; i += 1) await send(`a${i}@tuntematon.example`);
    expect(await reviews()).toHaveLength(MAX_OPEN_UNKNOWN_SENDER_REVIEWS + 1);
    const comments = await db.select().from(issueComments);
    expect(comments).toHaveLength(2);
    const shared = (await reviews()).find((issue) => issue.id === comments[0].issueId)!;
    expect(shared.title).toContain("tuntemattomia lähettäjiä");
    expect(shared.companyId).toBe(saa);

    await db.insert(outreachProspects).values({ companyId: saa, orgName: "Kampaamo", email: "info@kampaamo.example", source: "test" });
    await send("info@kampaamo.example");
    const own = (await reviews()).find((issue) => issue.title.includes("info@kampaamo.example"))!;
    expect(own.companyId).toBe(saa);
    expect((await buildOutreachDigest(db)).text).toContain(`Opt-out käsittelemättä 22: ${own.identifier},`);
  });

  it("invented senders on a prospect's domain and its subdomains share one issue and do not hide another prospect", async () => {
    await db.insert(outreachProspects).values({ companyId: rk9, orgName: "Aito Oy", email: "info@aito.example", source: "test" });
    for (let i = 0; i < 25; i += 1) await send(`x${i}@${i % 2 ? `s${i}.` : ""}putki.example`);
    await send("info@aito.example");
    const rows = await reviews();
    expect(rows).toHaveLength(2);
    expect((await buildOutreachDigest(db)).text).toContain(rows.find((r) => r.title.includes("info@aito.example"))!.identifier!);
  });

  it("a signed request does not sit behind a forged one from the same domain", async () => {
    await send("vale@putki.example");
    await send("liisa@putki.example", { signedBy: "putki.example" });
    const signed = (await reviews()).filter((issue) => issue.description!.includes("Lähettäjä todennettiin"));
    expect(signed).toHaveLength(1);
    expect(signed[0].title).toContain("liisa@putki.example");
  });

  it("another sender or subject on an open issue leaves a comment, a plain repeat does not", async () => {
    await send("liisa@putki.example");
    await send("liisa@putki.example");
    expect(await db.select().from(issueComments)).toHaveLength(0);
    await send("liisa@putki.example", { subject: "poista myos info@" });
    await send("matti@putki.example");
    await send("matti@putki.example");
    const bodies = (await db.select().from(issueComments)).map((c) => c.body);
    expect(bodies).toHaveLength(2);
    expect(bodies.join()).toContain("poista myos info@");
    expect(bodies.join()).toContain("matti@putki.example");
    expect(await reviews()).toHaveLength(1);
  });

  it.each([
    ["signed", "putki.example"],
    ["unsigned", undefined],
  ])("a colleague's %s repeat opens a new issue while our address is still open, and none after it is listed", async (_name, signedBy) => {
    const openCount = async () => (await reviews()).filter((issue) => issue.status === "todo").length;
    await send("matti@putki.example", { signedBy: "putki.example" });
    await db.update(issues).set({ status: "done" });
    await send("matti@putki.example", { signedBy });
    expect(await openCount()).toBe(1);

    await db.insert(outreachSuppressions).values({ email: "info@putki.example", reason: "unsubscribe" });
    await db.update(issues).set({ status: "done" });
    await send("matti@putki.example", { signedBy });
    expect(await openCount()).toBe(0);
  });

  it("does not miss a company behind many prospects of another one on the domain", async () => {
    await db.insert(outreachProspects).values({ companyId: saa, orgName: "Putki SAA", email: "saa@putki.example", source: "test", updatedAt: new Date("2026-01-01T00:00:00Z") });
    await db.insert(outreachProspects).values(
      Array.from({ length: 55 }, (_, i) => ({ companyId: rk9, orgName: `P${i}`, email: `p${i}@putki.example`, source: "test" })),
    );
    await send("matti@putki.example");
    expect((await reviews()).map((r) => r.companyId).sort()).toEqual([rk9, saa].sort());
  });

  it("finds the prospect on the parent domain, in every company that has one", async () => {
    await db.insert(outreachProspects).values({ companyId: saa, orgName: "Putki Forssa", email: "forssa@putki.example", source: "test" });
    await send("matti@posti.putki.example");
    const rows = await reviews();
    expect(rows.map((r) => r.companyId).sort()).toEqual([rk9, saa].sort());
    expect(rows.find((r) => r.companyId === rk9)!.description).not.toContain("forssa@putki.example");
  });

  const addProspect = (email: string, orgName = "Uusi Oy", companyId = rk9) =>
    db.insert(outreachProspects).values({ companyId, orgName, email, source: "test" });
  const suppress = (email: string) => db.insert(outreachSuppressions).values({ email, reason: "unsubscribe" });
  const commentBodies = async () => (await db.select().from(issueComments)).map((c) => c.body);

  it("finds the active prospect on a subdomain of the sender's domain when the one on the domain is listed", async () => {
    await suppress("info@putki.example");
    await addProspect("info@myynti.putki.example", "Putki Myynti");
    await addProspect("info@eiputki.example", "Toinen Oy");
    await send("matti@putki.example");
    const [issue, ...rest] = await reviews();
    expect(rest).toHaveLength(0);
    expect(issue.companyId).toBe(rk9);
    expect(issue.description).toContain("`info@myynti.putki.example` (`Putki Myynti`)");
    expect(issue.description).not.toContain("`info@putki.example`");
    expect(issue.description).not.toContain("eiputki");
    expect(await suppressed()).toEqual(["info@putki.example"]);
  });

  it("does not read a wildcard in the sender's domain", async () => {
    await addProspect("info@myynti.putki.example");
    await send("matti@p_tki.example");
    expect((await reviews())[0].description).toContain("ei löytynyt");
  });

  it("opens an issue for an unsigned sender who is not listed, although every prospect that we find is", async () => {
    await suppress("info@putki.example");
    await send("matti@posti.putki.example");
    await send("matti@posti.putki.example");
    const [issue, ...rest] = await reviews();
    expect(rest).toHaveLength(0);
    expect(issue.companyId).toBe(rk9);
    expect(issue.description).toContain("`info@putki.example` (`Putki Oy`, jo estolistalla)");
    expect(issue.description).toContain("Etsi prospekteista osoite");
    expect(await commentBodies()).toHaveLength(0);
    expect(await suppressed()).toEqual(["info@putki.example"]);
  });

  it("opens an issue for a signed sender's first request, although every prospect that we find is listed", async () => {
    await suppress("info@putki.example");
    await addProspect("info@myynti.putki.example");
    for (let i = 0; i < 2; i += 1) {
      await send("matti@posti.putki.example", { signedBy: "putki.example" });
      expect(await reviews()).toHaveLength(1);
      await db.update(issues).set({ status: "done" });
    }
    expect((await reviews())[0].description).toContain("jo estolistalla");
  });

  it("logs a request that it skips because the sender and the prospects are listed", async () => {
    const info = vi.spyOn(logger, "info");
    try {
      await suppress("info@putki.example");
      await suppress("matti@putki.example");
      await send("matti@putki.example");
      await send("info@putki.example");
      expect(await reviews()).toHaveLength(0);
      const skips = info.mock.calls.filter((call) => String(call[1]).includes("needs no review issue"));
      expect(skips.map(([fields]) => (fields as unknown as { from: string }).from)).toEqual(["matti@putki.example", "info@putki.example"]);
    } finally {
      info.mockRestore();
    }
  });

  describe("an address that is on the list only because it bounced does not settle a request (RK9-1399)", () => {
    const bounce = (email: string) => db.insert(outreachSuppressions).values({ email, reason: "bounce_hard" });

    it("the sender is the prospect", async () => {
      await bounce("info@putki.example");
      await send("info@putki.example");
      const [issue, ...rest] = await reviews();
      expect(rest).toHaveLength(0);
      expect(issue.description).toContain("`info@putki.example` (`Putki Oy`)");
      expect(issue.description).toContain("Lisää estolistalle ne");
    });

    it("the sender has refused, but the prospect's address has only bounced", async () => {
      await bounce("info@putki.example");
      await suppress("matti@putki.example");
      await send("matti@putki.example");
      expect(await reviews()).toHaveLength(1);
    });

    it("the sender's signed mail turns the bounce into a refusal, and every prospect that we find has refused", async () => {
      await suppress("info@putki.example");
      await bounce("matti@putki.example");
      await send("matti@putki.example", { signedBy: "putki.example" });
      expect(await reviews()).toHaveLength(1);
    });
  });

  it("invented senders above a prospect's subdomains share one issue", async () => {
    await addProspect("info@a.tytar.example");
    await addProspect("info@b.tytar.example");
    await send("x1@tytar.example");
    await db.update(outreachProspects).set({ updatedAt: new Date() }).where(eq(outreachProspects.email, "info@a.tytar.example"));
    await send("x2@tytar.example");
    expect(await reviews()).toHaveLength(1);
  });

  it("a repeat leaves a comment when the domain has a new prospect, and only then", async () => {
    await addProspect("myynti@putki.example", "Putki Myynti");
    await send("liisa@putki.example");
    await db.update(outreachProspects).set({ updatedAt: new Date() }).where(eq(outreachProspects.email, "info@putki.example"));
    await send("liisa@putki.example");
    expect(await commentBodies()).toHaveLength(0);

    await addProspect("tuki@putki.example", "Putki Tuki");
    await send("liisa@putki.example");
    await send("liisa@putki.example");
    const bodies = await commentBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("`tuki@putki.example` (`Putki Tuki`)");
    expect(await reviews()).toHaveLength(1);
  });

  it("names a new prospect in the comment although the domain has more than fit on the line", async () => {
    for (let i = 0; i < 7; i += 1) await addProspect(`p${i}@putki.example`);
    await send("liisa@putki.example");
    await addProspect("tuki@putki.example", "Putki Tuki");
    await send("liisa@putki.example");
    expect((await commentBodies()).join()).toContain("tuki@putki.example");
  });

  it("names an old prospect that gets its address later, also when another one leaves the list", async () => {
    const [old] = await db
      .insert(outreachProspects)
      .values({ companyId: rk9, orgName: "Vanha Oy", email: null, source: "test", createdAt: new Date("2026-01-01T00:00:00Z") })
      .returning();
    for (let i = 0; i < 7; i += 1) await addProspect(`p${i}@putki.example`);
    await send("liisa@putki.example");
    await suppress("info@putki.example");
    await db.update(outreachProspects).set({ email: "vanha@putki.example", updatedAt: new Date() }).where(eq(outreachProspects.id, old.id));
    await send("liisa@putki.example");
    await send("liisa@putki.example");
    const bodies = await commentBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("`vanha@putki.example` (`Vanha Oy`)");
  });

  it("logs a request that does not fit in a full issue", async () => {
    await send(null);
    const [issue] = await reviews();
    await db.insert(issueComments).values(Array.from({ length: 200 }, () => ({ companyId: issue.companyId, issueId: issue.id, body: "x" })));
    const warn = vi.spyOn(logger, "warn");
    try {
      await send(null);
      expect(warn.mock.calls.filter((call) => String(call[1]).includes("only in this log"))).toHaveLength(1);
      expect(await commentBodies()).toHaveLength(200);
    } finally {
      warn.mockRestore();
    }
  });

  it("tells the human to read the comments", async () => {
    await send("info@putki.example");
    expect((await reviews())[0].description).toMatch(/## Mitä tehdä\n\n1\. Lue myös kommentit\./);
  });

  it("a request that arrives while a human closes the issue opens a new one", async () => {
    await send("liisa@putki.example");
    const [first] = await reviews();
    let request!: ReturnType<typeof send>;
    await db.transaction(async (tx) => {
      await tx.update(issues).set({ status: "done" }).where(eq(issues.id, first.id));
      request = send("matti@putki.example");
      await vi.waitFor(
        async () => {
          const waiting = await db.execute(
            sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
          );
          expect(Array.from(waiting)).toHaveLength(1);
        },
        { timeout: 10_000, interval: 20 },
      );
    });
    await request;
    expect(await commentBodies()).toHaveLength(0);
    const open = (await reviews()).filter((issue) => issue.status === "todo");
    expect(open).toHaveLength(1);
    expect(open[0].description).toContain("matti@putki.example");
  });

  it("does not report an open issue as lost when only the activity log fails", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    await db.execute(sql`alter table activity_log add constraint test_refuse check (action <> 'issue.created') not valid`);
    try {
      const result = await send("info@putki.example");
      const [issue] = await reviews();
      expect(result.detail).toEqual({ reviewIssueIds: [issue.id] });
      expect(error.mock.calls.map((call) => String(call[1]))).toEqual([
        "outreach inbound: the opt-out review issue is open, but its activity log entry failed",
      ]);
    } finally {
      await db.execute(sql`alter table activity_log drop constraint test_refuse`);
      error.mockRestore();
    }
  });

  it("keeps sender markup out of the title and inert in the description", async () => {
    await send('"@CEO <img src=x> https://evil.example `x`"@junk.example');
    const [issue] = await reviews();
    expect(issue.title).not.toContain("evil");
    expect(issue.description).not.toContain("`x`");
  });

  it("does not let the subject add a table row", async () => {
    await send("info@putki.example", { subject: `=?utf-8?B?${Buffer.from("x |\n| Lähettäjä | vale").toString("base64")}?=` });
    const [issue] = await reviews();
    expect(issue.description!.match(/^\| Lähettäjä \|/gm)).toHaveLength(1);
  });
});
