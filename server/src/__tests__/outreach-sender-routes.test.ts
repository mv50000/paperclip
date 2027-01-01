import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockScheduler = vi.hoisted(() => ({
  clearMessage: vi.fn(),
  listSendQueue: vi.fn(),
  markMessageSent: vi.fn(),
  markMessageFailed: vi.fn(),
  markMessageUnconfirmed: vi.fn(),
}));
const mockMessages = vi.hoisted(() => ({
  getMessageById: vi.fn(),
}));

vi.mock("../services/outreach/scheduler.js", () => mockScheduler);
vi.mock("../services/outreach/messages.js", () => mockMessages);

const API_KEY = "test-secret";

async function createApp(apiKey: string | undefined = API_KEY, httpLog?: Writable) {
  vi.resetModules();
  const [{ errorHandler }, { outreachSenderRoutes }] = await Promise.all([
    import("../middleware/index.js") as Promise<typeof import("../middleware/index.js")>,
    import("../routes/outreach-sender.js") as Promise<typeof import("../routes/outreach-sender.js")>,
  ]);
  const app = express();
  app.use(express.json());
  if (httpLog) app.use((await import("../middleware/logger.js")).createHttpLogger(pino(httpLog)));
  app.use(
    "/api",
    outreachSenderRoutes({} as any, { apiKey, unsubscribeBaseUrl: "https://paperclip.rk9.fi" }),
  );
  app.use(errorHandler);
  return app;
}

describe("outreach sender machine API", () => {
  beforeEach(() => {
    mockScheduler.clearMessage.mockReset();
    mockScheduler.listSendQueue.mockReset();
    mockScheduler.markMessageSent.mockReset();
    mockScheduler.markMessageFailed.mockReset();
    mockScheduler.markMessageUnconfirmed.mockReset();
    mockMessages.getMessageById.mockReset();
  });

  it("401s GET /outreach/send-queue without the bearer secret", async () => {
    const app = await createApp();
    const res = await request(app).get("/api/outreach/send-queue");
    expect(res.status).toBe(401);
    expect(mockScheduler.listSendQueue).not.toHaveBeenCalled();
  });

  it("401s every route when the server has no key configured (fail closed)", async () => {
    const app = await createApp(undefined);
    const res = await request(app)
      .get("/api/outreach/send-queue")
      .set("authorization", "Bearer anything");
    expect(res.status).toBe(401);
  });

  it("401s a same-length wrong key (RK9-205: timingSafeEqual path, not just length check)", async () => {
    // Same length as `Bearer ${API_KEY}` ("Bearer test-secret") but wrong content.
    const wrongSameLength = "Bearer test-decoyx";
    expect(wrongSameLength.length).toBe(`Bearer ${API_KEY}`.length);
    const app = await createApp();
    const res = await request(app)
      .get("/api/outreach/send-queue")
      .set("authorization", wrongSameLength);
    expect(res.status).toBe(401);
    expect(mockScheduler.listSendQueue).not.toHaveBeenCalled();
  });

  it("401s a shorter key without throwing (timingSafeEqual length guard)", async () => {
    const app = await createApp();
    const res = await request(app)
      .get("/api/outreach/send-queue")
      .set("authorization", "Bearer short");
    expect(res.status).toBe(401);
  });

  it("401s a longer key without throwing (timingSafeEqual length guard)", async () => {
    const app = await createApp();
    const res = await request(app)
      .get("/api/outreach/send-queue")
      .set("authorization", `Bearer ${API_KEY}-and-then-some-extra-characters`);
    expect(res.status).toBe(401);
  });

  it("returns the queue with a valid bearer secret", async () => {
    mockScheduler.listSendQueue.mockResolvedValue([{ id: "m1", envelopeFrom: "a@x.fi", envelopeTo: "b@y.fi", raw: "..." }]);
    const app = await createApp();
    const res = await request(app)
      .get("/api/outreach/send-queue?limit=3")
      .set("authorization", `Bearer ${API_KEY}`);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    // RK9-1437: a newer daemon asks for a clearance only when the server says that it gives one.
    expect(res.body.clearance).toBe(true);
    expect(mockScheduler.listSendQueue).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ limit: 3, unsubscribeBaseUrl: "https://paperclip.rk9.fi" }),
    );
  });

  it("401s POST report without the bearer secret", async () => {
    const app = await createApp();
    const res = await request(app).post("/api/outreach/messages/m1/report").send({ outcome: "sent" });
    expect(res.status).toBe(401);
    expect(mockMessages.getMessageById).not.toHaveBeenCalled();
  });

  it("404s report for an unknown message id", async () => {
    mockMessages.getMessageById.mockResolvedValue(null);
    const app = await createApp();
    const res = await request(app)
      .post("/api/outreach/messages/does-not-exist/report")
      .set("authorization", `Bearer ${API_KEY}`)
      .send({ outcome: "sent" });
    expect(res.status).toBe(404);
  });

  it("records a sent outcome", async () => {
    mockMessages.getMessageById.mockResolvedValue({ id: "m1" });
    mockScheduler.markMessageSent.mockResolvedValue({ ok: true, message: { id: "m1", status: "sent" } });
    const app = await createApp();
    const res = await request(app)
      .post("/api/outreach/messages/m1/report")
      .set("authorization", `Bearer ${API_KEY}`)
      .send({ outcome: "sent" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("sent");
  });

  it("records a failed outcome with the SMTP code and response", async () => {
    mockMessages.getMessageById.mockResolvedValue({ id: "m1" });
    mockScheduler.markMessageFailed.mockResolvedValue({ ok: true, message: { id: "m1", status: "failed" } });
    const app = await createApp();
    const res = await request(app)
      .post("/api/outreach/messages/m1/report")
      .set("authorization", `Bearer ${API_KEY}`)
      .send({ outcome: "failed", smtpCode: 550, response: "5.1.1 no such user" });
    expect(res.status).toBe(200);
    expect(mockScheduler.markMessageFailed).toHaveBeenCalledWith({}, "m1", 550, "5.1.1 no such user", undefined, undefined);
  });

  it("passes on the number of the try, the time of the delivery and a missing confirmation", async () => {
    mockMessages.getMessageById.mockResolvedValue({ id: "m1" });
    for (const mark of Object.values(mockScheduler)) mark.mockResolvedValue({ ok: true, message: { id: "m1" } });
    const app = await createApp();
    const report = (body: Record<string, unknown>) =>
      request(app).post("/api/outreach/messages/m1/report").set("authorization", `Bearer ${API_KEY}`).send(body).expect(200);
    const sentAt = "2027-01-04T08:00:00.000Z";

    await report({ outcome: "failed", smtpCode: 450, response: "busy", attempt: 2 });
    expect(mockScheduler.markMessageFailed).toHaveBeenCalledWith({}, "m1", 450, "busy", 2, undefined);
    await report({ outcome: "failed", smtpCode: 550, response: "no", attempt: 2, envelopeTo: "b@y.fi" });
    expect(mockScheduler.markMessageFailed).toHaveBeenCalledWith({}, "m1", 550, "no", 2, "b@y.fi");
    await report({ outcome: "sent", sentAt });
    expect(mockScheduler.markMessageSent).toHaveBeenCalledWith({}, "m1", new Date(sentAt));
    await report({ outcome: "sent", sentAt, confirmed: false });
    expect(mockScheduler.markMessageUnconfirmed).toHaveBeenCalledWith({}, "m1", new Date(sentAt));
    expect(mockScheduler.markMessageSent).toHaveBeenCalledTimes(1);
  });

  it("gives the clearance of the service for one mail, and only with the key", async () => {
    const id = "0b8f3c52-5f0e-4a68-9d53-3c1f9d3c8a11";
    mockScheduler.clearMessage.mockResolvedValue({ send: false, reason: "not_contactable" });
    const app = await createApp();
    const ask = () => request(app).post(`/api/outreach/messages/${id}/clearance`).send({ envelopeTo: "b@y.fi" });
    expect((await ask()).status).toBe(401);
    expect(mockScheduler.clearMessage).not.toHaveBeenCalled();
    const res = await ask().set("authorization", `Bearer ${API_KEY}`);
    expect(res.body).toEqual({ send: false, reason: "not_contactable" });
    expect(mockScheduler.clearMessage).toHaveBeenCalledWith({}, id, "b@y.fi");
    await ask().set("authorization", `Bearer ${API_KEY}`).send({ envelopeTo: " " }).expect(400);
  });

  // RK9-1437: the text of a mail server and a failed query can both name the recipient.
  it("keeps the recipient out of the HTTP log", async () => {
    let log = "";
    const app = await createApp(
      API_KEY,
      new Writable({
        write(chunk, _encoding, done) {
          log += String(chunk);
          done();
        },
      }),
    );
    mockMessages.getMessageById.mockResolvedValue({ id: "m1" });
    const refusal = "550 <matti@y.fi> unknown";
    const report = (body: Record<string, unknown>) =>
      request(app).post("/api/outreach/messages/m1/report").set("authorization", `Bearer ${API_KEY}`).send(body);

    mockScheduler.markMessageFailed.mockResolvedValueOnce({ ok: false, reason: "invalid_transition" });
    await report({ outcome: "failed", smtpCode: 550, response: refusal }).expect(409);
    mockScheduler.markMessageFailed.mockRejectedValueOnce(new Error(`Failed query: update x params: ${refusal}`));
    await report({ outcome: "failed", smtpCode: 550, response: refusal }).expect(500);
    await report({ outcome: "failed", response: refusal }).expect(400);
    mockScheduler.clearMessage.mockRejectedValueOnce(new Error("Failed query: select params: matti@y.fi"));
    await request(app)
      .post("/api/outreach/messages/0b8f3c52-5f0e-4a68-9d53-3c1f9d3c8a11/clearance")
      .set("authorization", `Bearer ${API_KEY}`)
      .send({ envelopeTo: "matti@y.fi" })
      .expect(500);
    mockScheduler.listSendQueue.mockRejectedValueOnce(new Error("Failed query: select params: matti@y.fi"));
    await request(app).get("/api/outreach/send-queue?limit=5").set("authorization", `Bearer ${API_KEY}`).expect(500);

    expect(log.match(/"statusCode":(409|500|400)/g)).toHaveLength(5);
    expect(log).not.toMatch(/matti|y\.fi/);
  });

  it("rejects a failed report missing smtpCode/response (validation)", async () => {
    mockMessages.getMessageById.mockResolvedValue({ id: "m1" });
    const app = await createApp();
    const res = await request(app)
      .post("/api/outreach/messages/m1/report")
      .set("authorization", `Bearer ${API_KEY}`)
      .send({ outcome: "failed" });
    expect(res.status).toBe(400);
    expect(mockScheduler.markMessageFailed).not.toHaveBeenCalled();
  });
});
