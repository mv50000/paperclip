import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockMetrics = vi.hoisted(() => ({
  collectOutreachPrometheusMetrics: vi.fn(),
  renderOutreachPrometheusText: vi.fn(),
  buildOutreachDigest: vi.fn(),
}));

vi.mock("../services/outreach/metrics.js", () => mockMetrics);

const API_KEY = "test-secret";

async function createApp(apiKey: string | undefined = API_KEY) {
  vi.resetModules();
  const [{ errorHandler }, { outreachPrometheusMetricsRoutes, outreachDigestRoutes }] = await Promise.all([
    import("../middleware/index.js") as Promise<typeof import("../middleware/index.js")>,
    import("../routes/outreach-metrics.js") as Promise<typeof import("../routes/outreach-metrics.js")>,
  ]);
  const app = express();
  app.use(express.json());
  app.use(outreachPrometheusMetricsRoutes({} as any, { apiKey }));
  app.use("/api", outreachDigestRoutes({} as any, { apiKey }));
  app.use(errorHandler);
  return app;
}

describe("outreach metrics/digest observability API", () => {
  beforeEach(() => {
    mockMetrics.collectOutreachPrometheusMetrics.mockReset();
    mockMetrics.renderOutreachPrometheusText.mockReset();
    mockMetrics.buildOutreachDigest.mockReset();
  });

  it("401s GET /metrics without the bearer secret", async () => {
    const app = await createApp();
    const res = await request(app).get("/metrics");
    expect(res.status).toBe(401);
    expect(mockMetrics.collectOutreachPrometheusMetrics).not.toHaveBeenCalled();
  });

  it("401s /metrics for every request when the server has no key configured (fail closed)", async () => {
    const app = await createApp(undefined);
    const res = await request(app).get("/metrics").set("authorization", "Bearer anything");
    expect(res.status).toBe(401);
  });

  it("401s a same-length wrong key (RK9-208: timingSafeEqual path, not just length check)", async () => {
    // Same length as `Bearer ${API_KEY}` ("Bearer test-secret") but wrong content.
    const wrongSameLength = "Bearer test-decoyx";
    expect(wrongSameLength.length).toBe(`Bearer ${API_KEY}`.length);
    const app = await createApp();
    const res = await request(app).get("/metrics").set("authorization", wrongSameLength);
    expect(res.status).toBe(401);
    expect(mockMetrics.collectOutreachPrometheusMetrics).not.toHaveBeenCalled();
  });

  it("401s a shorter key without throwing (timingSafeEqual length guard)", async () => {
    const app = await createApp();
    const res = await request(app).get("/metrics").set("authorization", "Bearer short");
    expect(res.status).toBe(401);
    expect(mockMetrics.collectOutreachPrometheusMetrics).not.toHaveBeenCalled();
  });

  it("401s a longer key without throwing (timingSafeEqual length guard)", async () => {
    const app = await createApp();
    const res = await request(app)
      .get("/metrics")
      .set("authorization", `Bearer ${API_KEY}-and-then-some-extra-characters`);
    expect(res.status).toBe(401);
    expect(mockMetrics.collectOutreachPrometheusMetrics).not.toHaveBeenCalled();
  });

  it("401s /api/outreach/digest for same-length, shorter and longer wrong keys", async () => {
    const app = await createApp();
    for (const header of ["Bearer test-decoyx", "Bearer short", `Bearer ${API_KEY}x`]) {
      const res = await request(app).get("/api/outreach/digest").set("authorization", header);
      expect(res.status).toBe(401);
    }
    expect(mockMetrics.buildOutreachDigest).not.toHaveBeenCalled();
  });

  it("401s /api/outreach/digest when the server has no key configured (fail closed)", async () => {
    const app = await createApp(undefined);
    const res = await request(app).get("/api/outreach/digest").set("authorization", "Bearer anything");
    expect(res.status).toBe(401);
    expect(mockMetrics.buildOutreachDigest).not.toHaveBeenCalled();
  });

  it("returns the rendered Prometheus text with a valid bearer secret", async () => {
    mockMetrics.collectOutreachPrometheusMetrics.mockResolvedValue({ sent: [] });
    mockMetrics.renderOutreachPrometheusText.mockReturnValue("outreach_queue_depth 0\n");
    const app = await createApp();
    const res = await request(app).get("/metrics").set("authorization", `Bearer ${API_KEY}`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.text).toBe("outreach_queue_depth 0\n");
  });

  it("401s GET /api/outreach/digest without the bearer secret", async () => {
    const app = await createApp();
    const res = await request(app).get("/api/outreach/digest");
    expect(res.status).toBe(401);
    expect(mockMetrics.buildOutreachDigest).not.toHaveBeenCalled();
  });

  it("returns the digest JSON with a valid bearer secret", async () => {
    mockMetrics.buildOutreachDigest.mockResolvedValue({ date: "2026-09-14", senders: [], text: "no senders" });
    const app = await createApp();
    const res = await request(app).get("/api/outreach/digest").set("authorization", `Bearer ${API_KEY}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ date: "2026-09-14", senders: [], text: "no senders" });
  });

  it("passes ?date= to the digest, and undefined without it (RK9-842)", async () => {
    mockMetrics.buildOutreachDigest.mockResolvedValue({ date: "2026-12-05", senders: [], text: "x" });
    const app = await createApp();
    const get = (path: string) => request(app).get(path).set("authorization", `Bearer ${API_KEY}`);
    expect((await get("/api/outreach/digest?date=2026-12-05")).status).toBe(200);
    expect(mockMetrics.buildOutreachDigest).toHaveBeenLastCalledWith(expect.anything(), expect.any(Date), "2026-12-05");
    expect((await get("/api/outreach/digest")).status).toBe(200);
    expect(mockMetrics.buildOutreachDigest).toHaveBeenLastCalledWith(expect.anything(), expect.any(Date), undefined);
  });

  it.each(["date=", "date=eilen", "date=2026-2-5", "date=2026-02-30", "date=2026-12-05T00:00:00Z", "date=0000-01-01", "date=2026-12-05&date=2026-12-06"])(
    "400s an invalid ?%s (RK9-842)",
    async (query) => {
      const app = await createApp();
      const res = await request(app).get(`/api/outreach/digest?${query}`).set("authorization", `Bearer ${API_KEY}`);
      expect(res.status).toBe(400);
      expect(mockMetrics.buildOutreachDigest).not.toHaveBeenCalled();
    },
  );

  it("401s before it validates ?date= (RK9-842)", async () => {
    const app = await createApp();
    expect((await request(app).get("/api/outreach/digest?date=eilen")).status).toBe(401);
  });
});
