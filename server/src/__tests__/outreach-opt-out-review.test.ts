// RK9-272: a bare mail to `unsub@` either suppresses the sender (their own
// domain signed it) or becomes an issue for a human. It never disappears.
// Real Postgres: the issue numbering and the open-issue limit are SQL.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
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
