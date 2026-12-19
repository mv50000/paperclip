import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import pc from "picocolors";
import { Command } from "commander";
import {
  OUTREACH_TEMPLATE_COMPANIES,
  type CreateOutreachProspect,
  type OutreachTemplateCompany,
  type SaveOutreachProspectAudit,
} from "@paperclipai/shared";
import { ApiRequestError } from "../../client/http.js";
import {
  addCommonClientOptions,
  handleCommandError,
  printOutput,
  resolveCommandContext,
  type BaseClientOptions,
} from "./common.js";

// RK9-196: personalization + approval gate. Import PRH-prospector output,
// enrich via Firecrawl, draft with Claude, and review (approve/edit/reject)
// — one company at a time, mirroring the company-scoped outreach API.

interface OutreachProspect {
  id: string;
  orgName: string;
  email: string | null;
  status: string;
  sourceUrl: string | null;
  enrichment?: Record<string, unknown> | null;
}

interface OutreachMessage {
  id: string;
  prospectId: string;
  subject: string;
  bodyText: string;
  status: string;
  sequenceName?: string | null;
}

// --- import ------------------------------------------------------------

/** Known AI-enrichment keys the prh-prospector skill may attach at the top level of a record. */
const AI_ENRICHMENT_KEYS = [
  "techStack",
  "socialMedia",
  "recruitmentSignals",
  "eaaRelevance",
  "eaaReasoning",
  "industryTag",
  "confidence",
] as const;

/**
 * Maps one record from the PRH-prospector skill's output (either
 * `prh-lookup.ts`'s `NormalizedCompany` shape or `enrich-fetch.ts`'s
 * `{prh, website, ...}` shape — both external to this repo) to the
 * `CreateOutreachProspect` payload this API accepts. Unknown/extra fields on
 * the record are ignored rather than rejected, since the skill's output
 * format is not this repo's to version.
 */
export function mapPrhRecordToProspect(record: Record<string, unknown>): CreateOutreachProspect {
  const names = record.names as { primary?: string } | undefined;
  const prh = record.prh as { name?: string; businessId?: string } | undefined;
  const website = record.website as { finalUrl?: string; url?: string } | undefined;

  const orgName = (record.orgName as string | undefined) ?? names?.primary ?? prh?.name;
  if (!orgName) throw new Error("record has no org name (expected orgName, names.primary, or prh.name)");

  const businessId = (record.businessId as string | undefined) ?? prh?.businessId ?? null;
  const sourceUrl = (record.sourceUrl as string | undefined) ?? website?.finalUrl ?? website?.url ?? null;
  const email = (record.email as string | undefined) ?? null;

  const enrichment: Record<string, unknown> =
    (record.enrichment as Record<string, unknown> | undefined) ??
    Object.fromEntries(AI_ENRICHMENT_KEYS.filter((key) => key in record).map((key) => [key, record[key]]));

  return {
    orgName,
    businessId: businessId ?? undefined,
    email,
    source: (record.source as CreateOutreachProspect["source"]) ?? "prh",
    sourceUrl: sourceUrl ?? undefined,
    legalBasis: "b2b_legitimate_interest",
    enrichment,
  };
}

/** Accepts either a bare array or `{companies: [...]}` (prh-lookup.ts's own envelope). */
export function parsePrhImportFile(raw: string): Record<string, unknown>[] {
  const parsed = JSON.parse(raw);
  const records = Array.isArray(parsed) ? parsed : (parsed as { companies?: unknown[] }).companies;
  if (!Array.isArray(records)) throw new Error("expected a JSON array or an object with a `companies` array");
  return records as Record<string, unknown>[];
}

// --- site audit (RK9-1181) ---------------------------------------------

const AUDIT_URL_MAX = 2000;

function httpUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const text = url.toString();
    return text.length <= AUDIT_URL_MAX ? text : null;
  } catch {
    return null;
  }
}

/** The site to audit: the enriched website URL, else the import's source URL. Only http(s). */
export function auditTargetUrl(prospect: OutreachProspect): string | null {
  const website = (prospect.enrichment?.website ?? null) as { url?: unknown } | null;
  return httpUrl(website?.url) ?? httpUrl(prospect.sourceUrl);
}

/** RK9-1184: same limit as the server's karsinta (site-audit.ts RK9_AUDIT_MAX_AGE_DAYS). */
export const AUDIT_MAX_AGE_DAYS = 60;

/** Error prefix of an audit whose site redirected to another host; a retry would only repeat it. */
const REDIRECT_ERROR_PREFIX = "site redirected to another host";

/**
 * Prospects worth auditing: they have an address (a draft is possible) and a
 * website, and no usable audit yet unless `force`. RK9-1184: an audit older
 * than AUDIT_MAX_AGE_DAYS, or one made for another host than the current
 * target, counts as missing (the server no longer accepts it either).
 * `retryFailed` also takes prospects whose stored audit failed, except a
 * redirect to another host: that result would only repeat (`force` re-runs
 * it). First `limit` in list order.
 */
export function selectAuditCandidates(
  prospects: OutreachProspect[],
  opts: { force?: boolean; retryFailed?: boolean; limit: number; now?: Date },
): Array<{ prospect: OutreachProspect; url: string }> {
  const out: Array<{ prospect: OutreachProspect; url: string }> = [];
  const now = (opts.now ?? new Date()).getTime();
  for (const prospect of prospects) {
    if (out.length >= opts.limit) break;
    if (!prospect.email) continue;
    const url = auditTargetUrl(prospect);
    if (!url) continue;
    const audit = prospect.enrichment && "audit" in prospect.enrichment ? (prospect.enrichment.audit as Record<string, unknown> | null) : undefined;
    if (audit === undefined || opts.force || !audit || typeof audit !== "object") {
      out.push({ prospect, url });
      continue;
    }
    const error = typeof audit.error === "string" && audit.error.length > 0 ? audit.error : null;
    const auditedAt = typeof audit.auditedAt === "string" ? Date.parse(audit.auditedAt) : Number.NaN;
    const stale = !Number.isFinite(auditedAt) || now - auditedAt > AUDIT_MAX_AGE_DAYS * 24 * 3600 * 1000;
    if (stale) {
      out.push({ prospect, url });
      continue;
    }
    if (error) {
      if (opts.retryFailed && !error.startsWith(REDIRECT_ERROR_PREFIX)) out.push({ prospect, url });
      continue;
    }
    const auditUrl = typeof audit.url === "string" ? audit.url : null;
    if (!auditUrl || hostOf(auditUrl) !== hostOf(url)) out.push({ prospect, url });
  }
  return out;
}

const AUDIT_FINDING_ID_RE = /^[a-z0-9_]{1,64}$/;
const AUDIT_SEVERITIES = new Set(["high", "medium", "low"]);

/** Slices by code points, so a cut never leaves a lone surrogate (jsonb rejects it). */
function sliceCodePoints(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join("");
}

/** "www.acme.fi" and "acme.fi" are the same site. */
function siteHost(url: string): string {
  return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
}

/** siteHost for any string; null when it is not an http(s) URL. No length cap, unlike httpUrl. */
function hostOf(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return siteHost(url.toString());
  } catch {
    return null;
  }
}

/**
 * Maps site-audit.mjs stdout (`{ url, findings: [...], meta: { finalUrl, fetchedAt } }`,
 * external to this repo) to the audit save payload. Malformed findings are
 * dropped rather than failing the whole audit; the server validates again.
 * With `targetUrl`, a final URL on another host (a parking page, a social
 * page, a chain's main site) turns the result into a failed audit: its
 * findings describe some other site.
 */
export function mapSiteAuditOutput(raw: unknown, targetUrl?: string): SaveOutreachProspectAudit {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { findings?: unknown }).findings)) {
    throw new Error("audit output has no findings array");
  }
  const out = raw as { url?: unknown; findings: unknown[]; meta?: { finalUrl?: unknown; fetchedAt?: unknown } };
  const findings = out.findings
    .flatMap((f) => {
      if (!f || typeof f !== "object") return [];
      const { id, category, severity, evidence } = f as Record<string, unknown>;
      if (typeof id !== "string" || !AUDIT_FINDING_ID_RE.test(id)) return [];
      if (typeof evidence !== "string" || !evidence.trim()) return [];
      return [
        {
          id,
          category: typeof category === "string" ? sliceCodePoints(category, 40) : null,
          severity: typeof severity === "string" && AUDIT_SEVERITIES.has(severity) ? (severity as "high" | "medium" | "low") : null,
          evidence: sliceCodePoints(evidence.trim(), 1000),
        },
      ];
    })
    .slice(0, 100);
  const fetchedAt = typeof out.meta?.fetchedAt === "string" ? new Date(out.meta.fetchedAt) : null;
  // The server accepts 2020 .. now + 1 day; a skewed script clock falls back to the server's time.
  const auditedAt =
    fetchedAt && fetchedAt.getTime() > Date.UTC(2020, 0, 1) && fetchedAt.getTime() < Date.now() + 3600 * 1000
      ? fetchedAt
      : undefined;
  const finalUrl = httpUrl(out.meta?.finalUrl);
  const url = finalUrl ?? httpUrl(out.url);
  // RK9-1184: the host check reads the raw final URL, so one longer than
  // AUDIT_URL_MAX (dropped by httpUrl) cannot skip it.
  const finalHost = hostOf(out.meta?.finalUrl);
  if (targetUrl && finalHost && finalHost !== siteHost(targetUrl)) {
    return {
      url: finalUrl ?? targetUrl,
      auditedAt,
      findings: [],
      error: sliceCodePoints(`${REDIRECT_ERROR_PREFIX} (${finalHost})`, 500),
    };
  }
  return { url, auditedAt, findings };
}

const AUDIT_STDOUT_MAX = 20 * 1024 * 1024;

/**
 * Runs the audit script for one URL without a shell (`node <script> <url>`).
 * With `lockFile`, wraps it in flock(1) so it shares the one-Lighthouse-at-a-time
 * lock with rk9-suggest.py; flock waits at most `timeoutMs` for the lock, and
 * the run itself gets another `timeoutMs`. The child runs in its own process
 * group, and a timeout kills the whole group, so neither node nor flock keeps
 * running (or keeps the lock) after it.
 */
export function runAuditScript(
  script: string,
  url: string,
  opts: { timeoutMs: number; lockFile?: string },
): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
  const nodeArgs = [script, url];
  const [cmd, args] = opts.lockFile
    ? ["flock", ["-w", String(Math.ceil(opts.timeoutMs / 1000)), opts.lockFile, process.execPath, ...nodeArgs]]
    : [process.execPath, nodeArgs];
  const limitMs = opts.lockFile ? opts.timeoutMs * 2 : opts.timeoutMs;
  return new Promise((resolve) => {
    const child = spawn(cmd as string, args as string[], {
      cwd: path.dirname(script),
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: string | null = null;
    const killGroup = (reason: string) => {
      failure ??= reason;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group is already gone.
      }
    };
    const timer = setTimeout(() => killGroup("timeout"), limitMs);
    // RK9-1184: the detached group does not get the terminal's Ctrl-C, so a
    // signal to this process kills the group first and then exits as the
    // signal would have (130 / 143).
    const onSignal = (signal: NodeJS.Signals) => {
      killGroup(`interrupted (${signal})`);
      process.exit(signal === "SIGINT" ? 130 : 143);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    const removeSignalHandlers = () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > AUDIT_STDOUT_MAX) killGroup("output too large");
      else chunks.push(chunk);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      removeSignalHandlers();
      resolve({ ok: false, error: `audit command failed (${err.message})`.slice(0, 500) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      removeSignalHandlers();
      if (failure) resolve({ ok: false, error: `audit command failed (${failure})` });
      else if (code !== 0) resolve({ ok: false, error: `audit command failed (exit ${String(code)})` });
      else resolve({ ok: true, stdout: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

// --- review formatting (pure, unit-testable) ----------------------------

export function formatProspectLine(prospect: OutreachProspect): string {
  return `${pc.bold(prospect.orgName)} <${prospect.email ?? pc.dim("(ei osoitetta)")}> [${prospect.status}]`;
}

export function formatMessageForReview(message: OutreachMessage, prospect: OutreachProspect | undefined): string {
  const lines = [
    formatProspectLine(prospect ?? { id: message.prospectId, orgName: "(tuntematon)", email: null, status: "?", sourceUrl: null }),
    `${pc.dim("Sequence:")} ${message.sequenceName ?? pc.yellow("(none)")}`,
    `${pc.dim("Subject:")} ${message.subject}`,
    "",
    message.bodyText,
  ];
  return lines.join("\n");
}

export type ReviewChoice = { action: "approve" } | { action: "edit" } | { action: "reject"; reason: string } | { action: "skip" } | { action: "quit" };

/** Parses one line of review-tool input. `null` means "ask again" (unrecognized). */
export function parseReviewChoice(input: string): ReviewChoice | null {
  const trimmed = input.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "a") return { action: "approve" };
  if (lower === "e") return { action: "edit" };
  if (lower === "s") return { action: "skip" };
  if (lower === "q") return { action: "quit" };
  if (lower === "r" || lower.startsWith("r ")) {
    const reason = trimmed.slice(1).trim();
    return { action: "reject", reason: reason || "ei syytä annettu" };
  }
  return null;
}

// --- registration --------------------------------------------------------

interface CompanyOption extends BaseClientOptions {
  status?: string;
  limit?: string;
  company?: string;
  maxCost?: string;
  sequence?: string;
}

export function registerOutreachCommands(program: Command): void {
  const outreach = program.command("outreach").description("PRH import, enrichment, AI drafting and review gate (RK9-196)");

  addCommonClientOptions(
    outreach
      .command("import <file>")
      .description("Import PRH-prospector output (JSON) as outreach prospects")
      .action(async (file: string, opts: CompanyOption) => {
        try {
          const ctx = resolveCommandContext(opts, { requireCompany: true });
          const raw = await readFile(file, "utf8");
          const records = parsePrhImportFile(raw);
          const prospects = records.map(mapPrhRecordToProspect);
          const result = await ctx.api.post(`/api/companies/${ctx.companyId}/outreach/prospects/import`, { prospects });
          printOutput(result, { json: ctx.json });
        } catch (err) {
          handleCommandError(err);
        }
      }),
    { includeCompany: true },
  );

  addCommonClientOptions(
    outreach
      .command("enrich")
      .description("Scrape each prospect's website via Firecrawl and fill in `enrichment` (+ e-mail if missing)")
      .option("--status <status>", "Prospect status to target", "new")
      .option("--limit <n>", "Max prospects to enrich in one batch", "50")
      .option("--retry-failed", "Also retry prospects whose earlier enrichment attempt failed")
      .option(
        "--recheck-no-email",
        "Only prospects scraped before the full-page e-mail lookup (snippet, no address, no stored emailLookup): run just the e-mail lookup again (RK9-1333)",
      )
      .option("--repeat <n>", "Run up to n batches back to back until nothing is left or a batch finishes nothing (RK9-1333)", "1")
      .option(
        "--scraped-since <date>",
        "With --recheck-no-email: only rows scraped on or after this ISO date, e.g. 2026-12-18 (RK9-1338)",
      )
      .option("--max-requests <n>", "Spend at most n Firecrawl requests in this run (min 3, default 100); each request costs one credit (RK9-1333)")
      .action(
        async (
          opts: CompanyOption & {
            status?: string;
            limit?: string;
            retryFailed?: boolean;
            recheckNoEmail?: boolean;
            repeat?: string;
            maxRequests?: string;
            scrapedSince?: string;
          },
        ) => {
          try {
            const ctx = resolveCommandContext(opts, { requireCompany: true });
            const repeat = Math.max(1, Math.min(50, Number(opts.repeat ?? 1) || 1));
            // RK9-1338: a run always has a credit cap, so `--repeat 10` cannot drain the shared pool.
            const maxRequests = opts.maxRequests !== undefined ? Number(opts.maxRequests) : 100;
            if (maxRequests !== undefined && (!Number.isInteger(maxRequests) || maxRequests < 3 || maxRequests > 10_000)) {
              throw new Error("--max-requests must be an integer from 3 to 10000 (one prospect can take 3 requests)");
            }
            const filter = opts.recheckNoEmail
              ? `recheckNoEmail=true${opts.scrapedSince ? `&scrapedSince=${encodeURIComponent(opts.scrapedSince)}` : ""}`
              : `unenriched=true${opts.retryFailed ? "&retryFailed=true" : ""}`;
            type Outcome = { prospectId: string; ok: boolean; reason?: string };
            type BatchResponse = { results?: Outcome[]; deferred?: number; firecrawlRequests?: number } | null;
            const finished = new Set<string>(); // never re-sent in this run (a failed retry would loop)
            const results = new Map<string, Outcome>();
            let firecrawlRequests = 0;
            let batches = 0;
            for (let run = 0; run < repeat; run++) {
              const left = maxRequests === undefined ? undefined : maxRequests - firecrawlRequests;
              if (left !== undefined && left < 3) break; // a prospect can take 3 requests
              const prospects = await ctx.api.get<OutreachProspect[]>(
                `/api/companies/${ctx.companyId}/outreach/prospects?status=${encodeURIComponent(opts.status ?? "new")}&limit=${encodeURIComponent(opts.limit ?? "50")}&${filter}`,
              );
              const candidateIds = (prospects ?? []).filter((p) => p.sourceUrl && !finished.has(p.id)).map((p) => p.id);
              if (candidateIds.length === 0) break;
              const batch = await ctx.api.post<BatchResponse>(`/api/companies/${ctx.companyId}/outreach/prospects/enrich`, {
                prospectIds: candidateIds,
                ...(opts.recheckNoEmail ? { recheckEmail: true } : {}),
                ...(left !== undefined ? { maxRequests: Math.min(1000, left) } : {}),
              });
              batches += 1;
              firecrawlRequests += batch?.firecrawlRequests ?? 0;
              const outcomes = batch?.results ?? [];
              for (const o of outcomes) {
                results.set(o.prospectId, o);
                if (o.reason !== "deferred") finished.add(o.prospectId);
              }
              if (!ctx.json && repeat > 1) {
                console.error(
                  `batch ${batches}: ${outcomes.filter((o) => o.reason !== "deferred").length} finished, ${batch?.deferred ?? 0} deferred, ${batch?.firecrawlRequests ?? 0} Firecrawl requests`,
                );
              }
              if (!outcomes.some((o) => o.reason !== "deferred")) break; // no progress: rate limit or cap
            }
            if (batches === 0) {
              printOutput({ results: [] }, { json: ctx.json, label: "No prospects with a source URL to enrich" });
              return;
            }
            const all = [...results.values()];
            const deferred = all.filter((o) => o.reason === "deferred").length;
            printOutput({ results: all, deferred, firecrawlRequests, batches }, { json: ctx.json });
            if (deferred > 0 && !ctx.json) {
              console.error(`${deferred} prospect(s) deferred (rate limit, time budget or request cap): run the command again.`);
            }
          } catch (err) {
            handleCommandError(err);
          }
        },
      ),
    { includeCompany: true },
  );

  addCommonClientOptions(
    outreach
      .command("audit")
      .description("Run the site audit script for prospects with a website and store the result as enrichment.audit (RK9-1181)")
      .requiredOption("--audit-script <path>", "Path to site-audit.mjs (run as `node <path> <url>`)")
      .option("--status <status>", "Prospect status to target", "new")
      .option("--limit <n>", "Max prospects to audit in this run", "20")
      .option("--force", "Re-audit prospects that already have an audit")
      .option("--retry-failed", "Also re-audit prospects whose stored audit failed")
      .option("--timeout <seconds>", "Per-site timeout for the audit script", "600")
      .option("--lock-file <path>", "flock(1) lock shared with other Lighthouse callers (e.g. ~/.local/state/rk9-site-suggest/audit.lock)")
      .action(
        async (
          opts: CompanyOption & { auditScript: string; force?: boolean; retryFailed?: boolean; timeout?: string; lockFile?: string },
        ) => {
          try {
            const ctx = resolveCommandContext(opts, { requireCompany: true });
            const script = path.resolve(opts.auditScript);
            const limit = Math.max(1, Math.min(200, Number(opts.limit ?? 20) || 20));
            const timeoutSec = Math.max(30, Math.min(3600, Number(opts.timeout ?? 600) || 600));
            const prospects = await ctx.api.get<OutreachProspect[]>(
              `/api/companies/${ctx.companyId}/outreach/prospects?status=${encodeURIComponent(opts.status ?? "new")}&limit=1000`,
            );
            const candidates = selectAuditCandidates(prospects ?? [], {
              force: opts.force,
              retryFailed: opts.retryFailed,
              limit,
            });
            const results: Array<Record<string, unknown>> = [];
            for (const { prospect, url } of candidates) {
              if (!ctx.json) console.error(pc.dim(`audit ${prospect.orgName} ${url}`));
              const run = await runAuditScript(script, url, {
                timeoutMs: timeoutSec * 1000,
                lockFile: opts.lockFile ? path.resolve(opts.lockFile) : undefined,
              });
              let payload: SaveOutreachProspectAudit;
              if (!run.ok) {
                payload = { url, findings: [], error: run.error };
              } else {
                try {
                  payload = mapSiteAuditOutput(JSON.parse(run.stdout), url);
                } catch (err) {
                  payload = { url, findings: [], error: `audit output unreadable: ${(err as Error).message}`.slice(0, 500) };
                }
              }
              // One prospect the server rejects must not stop the batch (or every later run).
              try {
                const saved = await ctx.api.put<{ audit: { qualification: Record<string, unknown> } }>(
                  `/api/companies/${ctx.companyId}/outreach/prospects/${prospect.id}/audit`,
                  payload,
                );
                results.push({ prospectId: prospect.id, orgName: prospect.orgName, ...(saved?.audit.qualification ?? {}) });
              } catch (err) {
                results.push({
                  prospectId: prospect.id,
                  orgName: prospect.orgName,
                  saveError: err instanceof Error ? err.message : String(err),
                });
              }
            }
            printOutput(
              {
                audited: results.length,
                qualified: results.filter((r) => r.qualified === true).length,
                results,
              },
              { json: ctx.json },
            );
          } catch (err) {
            handleCommandError(err);
          }
        },
      ),
    { includeCompany: true },
  );

  addCommonClientOptions(
    outreach
      .command("draft")
      .description("Draft first-touch messages with Claude for prospects that have an address")
      .requiredOption("--company <slug>", `Template to use (${OUTREACH_TEMPLATE_COMPANIES.join("|")})`)
      .option("--status <status>", "Prospect status to target", "new")
      .option("--limit <n>", "Max prospects to draft in this run", "50")
      .option("--max-cost <usd>", "Stop once estimated Claude spend reaches this many dollars", "1")
      // RK9-224: without this, the server resolves the company's one active
      // sequence for --company's template, or 422s `sequence_required` if
      // that isn't unique — it never guesses.
      .option("--sequence <id>", "Sequence to attach the drafts to (defaults to the company's one active sequence for --company)")
      .action(async (opts: CompanyOption) => {
        try {
          const ctx = resolveCommandContext(opts, { requireCompany: true });
          const company = opts.company as OutreachTemplateCompany;
          if (!(OUTREACH_TEMPLATE_COMPANIES as readonly string[]).includes(company)) {
            throw new Error(`--company must be one of: ${OUTREACH_TEMPLATE_COMPANIES.join(", ")}`);
          }
          const prospects = await ctx.api.get<OutreachProspect[]>(
            `/api/companies/${ctx.companyId}/outreach/prospects?status=${encodeURIComponent(opts.status ?? "new")}&limit=${encodeURIComponent(opts.limit ?? "50")}`,
          );
          const candidateIds = (prospects ?? []).filter((p) => p.email).map((p) => p.id);
          if (candidateIds.length === 0) {
            printOutput({ drafted: 0 }, { json: ctx.json, label: "No prospects with an e-mail address to draft for" });
            return;
          }
          const result = await ctx.api.post(`/api/companies/${ctx.companyId}/outreach/messages/draft`, {
            prospectIds: candidateIds,
            company,
            sequenceId: opts.sequence,
            maxCostUsd: Number(opts.maxCost ?? 1),
          });
          printOutput(result, { json: ctx.json });
        } catch (err) {
          handleCommandError(err);
        }
      }),
    { includeCompany: true },
  );

  addCommonClientOptions(
    outreach
      .command("review")
      .description("Interactively approve (a) / edit (e) / reject (r <reason>) / skip (s) drafted messages")
      .action(async (opts: CompanyOption) => {
        try {
          await runReview(opts);
        } catch (err) {
          handleCommandError(err);
        }
      }),
    { includeCompany: true },
  );
}

async function runReview(opts: CompanyOption): Promise<void> {
  const ctx = resolveCommandContext(opts, { requireCompany: true });
  const messages = (await ctx.api.get<OutreachMessage[]>(
    `/api/companies/${ctx.companyId}/outreach/messages?status=draft&limit=1000`,
  )) ?? [];
  if (messages.length === 0) {
    console.log(pc.dim("No draft messages to review."));
    return;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    let reviewed = 0;
    for (const message of messages) {
      const prospect = (await ctx.api.get<OutreachProspect>(
        `/api/companies/${ctx.companyId}/outreach/prospects/${message.prospectId}`,
      )) ?? undefined;
      console.log("");
      console.log(formatMessageForReview(message, prospect));
      console.log(pc.dim("[a]pprove  [e]dit  [r <reason>]eject  [s]kip  [q]uit"));

      const answer = await rl.question("> ");
      const choice = parseReviewChoice(answer);
      if (!choice) {
        console.log(pc.yellow("Not understood, skipping."));
        continue;
      }
      if (choice.action === "quit") break;
      if (choice.action === "skip") continue;

      if (choice.action === "edit") {
        const subject = (await rl.question(`Subject [${message.subject}]: `)).trim() || message.subject;
        console.log(pc.dim("New body (single line; leave empty to keep current):"));
        const bodyText = (await rl.question("> ")).trim() || message.bodyText;
        await ctx.api.patch(`/api/companies/${ctx.companyId}/outreach/messages/${message.id}`, { subject, bodyText });
        console.log(pc.green("Saved. Re-run review to approve/reject the edited draft."));
        reviewed += 1;
        continue;
      }

      if (choice.action === "reject") {
        await ctx.api.post(`/api/companies/${ctx.companyId}/outreach/messages/${message.id}/reject`, {
          reason: choice.reason,
        });
        console.log(pc.red("Rejected."));
        reviewed += 1;
        continue;
      }

      // approve — a prospect still `new` cannot receive an approved message
      // (see docs/implementation-notes/outreach-data-model.md's state
      // machine); approving a specific draft is the human decision that
      // this prospect is worth contacting, so promote it first.
      try {
        await ctx.api.post(`/api/companies/${ctx.companyId}/outreach/messages/${message.id}/approve`, {});
        console.log(pc.green("Approved."));
      } catch (err) {
        if (err instanceof ApiRequestError && err.message === "prospect_not_contactable") {
          await ctx.api.patch(`/api/companies/${ctx.companyId}/outreach/prospects/${message.prospectId}`, { status: "approved" });
          await ctx.api.post(`/api/companies/${ctx.companyId}/outreach/messages/${message.id}/approve`, {});
          console.log(pc.green("Approved (prospect promoted to approved)."));
        } else {
          throw err;
        }
      }
      reviewed += 1;
    }
    console.log("");
    console.log(pc.dim(`Reviewed ${reviewed}/${messages.length} draft(s).`));
  } finally {
    rl.close();
  }
}
