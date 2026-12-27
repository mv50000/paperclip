import { and, desc, eq, inArray, isNotNull, isNull, notInArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { outreachMessages, outreachProspects } from "@paperclipai/db";
import type {
  CreateOutreachProspect,
  OutreachProspectStatus,
  UpdateOutreachProspect,
} from "@paperclipai/shared";
import { PROSPECT_TERMINAL_STATUSES, classifyImport, type ImportRejection } from "./logic.js";
import { findOutreachSuppressed } from "./suppressions.js";

/**
 * RK9-1184: `enrichment.audit` is written only by the board-only audit route
 * (`saveProspectAudit`). Every other enrichment write (import, PATCH,
 * enrich.ts) drops an incoming `audit` key, so an agent key cannot forge
 * findings that would pass the karsinta and reach the prompt.
 */
export function withoutAuditKey(enrichment: Record<string, unknown>): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(enrichment, "audit")) return enrichment;
  const { audit: _dropped, ...rest } = enrichment;
  return rest;
}

/**
 * The stored audit as a one-key jsonb object, or `{}` when there is none.
 * Built per call, not at module load: tests that mock `@paperclipai/db`
 * without `outreachProspects` still import this module.
 */
function storedAuditJsonb() {
  return sql`(CASE WHEN ${outreachProspects.enrichment} ? 'audit' THEN jsonb_build_object('audit', ${outreachProspects.enrichment}->'audit') ELSE '{}'::jsonb END)`;
}

/** RK9-1338: a `fetch_failed`/`rate_limited` lookup is picked by `recheckNoEmail` again after this long. */
export const EMAIL_RECHECK_RETRY_AFTER_MS = 60 * 60 * 1000;

export async function listProspects(
  db: Db,
  companyId: string,
  opts: {
    status?: OutreachProspectStatus;
    limit?: number;
    unenriched?: boolean;
    retryFailed?: boolean;
    recheckNoEmail?: boolean;
    /** RK9-1338: with `recheckNoEmail`, only rows whose `website.scrapedAt` is on/after this ISO date. */
    scrapedSince?: string;
    /** Test hook: the clock for the retry TTL of `fetch_failed`/`rate_limited` lookups. */
    now?: Date;
  } = {},
) {
  const conditions = [eq(outreachProspects.companyId, companyId)];
  if (opts.status) conditions.push(eq(outreachProspects.status, opts.status));
  // RK9-351: rows enrichment can still act on (has a source URL, no
  // `enrichment.website` yet), so repeated enrich runs advance past done rows.
  // RK9-368: a failed attempt is recorded as `enrichment.website = { attemptedAt,
  // error }`, so it also counts as attempted; `retryFailed` re-includes those.
  if (opts.unenriched) {
    conditions.push(isNotNull(outreachProspects.sourceUrl));
    conditions.push(
      opts.retryFailed
        ? sql`(NOT (${outreachProspects.enrichment} ? 'website') OR (${outreachProspects.enrichment}->'website') ? 'error')`
        : sql`NOT (${outreachProspects.enrichment} ? 'website')`,
    );
  }
  // RK9-1333: rows scraped before the full-page/contact-page e-mail lookup existed
  // (snippet, no address, no stored `emailLookup`).
  // RK9-1338: also rows whose lookup ended incomplete (`fetch_failed`, `rate_limited`), but only
  // once `EMAIL_RECHECK_RETRY_AFTER_MS` has passed since `emailCheckedAt`, so a repeat loop or a
  // site that always fails does not come back at once. Rows that already have a message (a
  // draft, even a rejected one) are left out, and `scrapedSince` narrows to a scrape date.
  if (opts.recheckNoEmail) {
    const retryBefore = new Date((opts.now ?? new Date()).getTime() - EMAIL_RECHECK_RETRY_AFTER_MS).toISOString();
    conditions.push(isNotNull(outreachProspects.sourceUrl));
    conditions.push(isNull(outreachProspects.email));
    conditions.push(
      sql`coalesce((${outreachProspects.enrichment}->'website') ? 'snippet', false) AND (
        NOT coalesce((${outreachProspects.enrichment}->'website') ? 'emailLookup', false)
        OR ((${outreachProspects.enrichment}->'website'->>'emailLookup') IN ('fetch_failed', 'rate_limited')
            AND coalesce(${outreachProspects.enrichment}->'website'->>'emailCheckedAt', '') < ${retryBefore})
      )`,
    );
    conditions.push(sql`NOT EXISTS (SELECT 1 FROM ${outreachMessages} WHERE ${outreachMessages.prospectId} = ${outreachProspects.id} AND ${outreachMessages.companyId} = ${companyId})`);
    if (opts.scrapedSince) {
      // ISO-8601 strings compare in time order; no cast, so a malformed stored value cannot throw.
      conditions.push(sql`coalesce(${outreachProspects.enrichment}->'website'->>'scrapedAt', '') >= ${opts.scrapedSince}`);
    }
  }
  return db
    .select()
    .from(outreachProspects)
    .where(and(...conditions))
    // With `retryFailed`, never-attempted rows come first so failed rows cannot starve them.
    .orderBy(sql`(${outreachProspects.enrichment} ? 'website')`, desc(outreachProspects.createdAt))
    .limit(Math.max(1, Math.min(1000, opts.limit ?? 200)));
}

export async function getProspect(db: Db, companyId: string, id: string) {
  const [row] = await db
    .select()
    .from(outreachProspects)
    .where(and(eq(outreachProspects.companyId, companyId), eq(outreachProspects.id, id)))
    .limit(1);
  return row ?? null;
}

/** Does any company have a prospect with this (normalized) address? */
export async function isProspectEmail(db: Db, email: string): Promise<boolean> {
  const [row] = await db.select({ id: outreachProspects.id }).from(outreachProspects).where(eq(outreachProspects.email, email)).limit(1);
  return !!row;
}

export interface ImportResult {
  imported: number;
  rejected: ImportRejection[];
  ids: string[];
}

/**
 * Bulk import. Rejects (and reports) rows that are on the global suppression
 * list, already exist for this company, or repeat within the batch. Accepted
 * rows are inserted in one statement; a concurrent insert of the same e-mail
 * is absorbed by ON CONFLICT DO NOTHING and reported as duplicate_existing.
 */
export async function importProspects(
  db: Db,
  companyId: string,
  rows: CreateOutreachProspect[],
): Promise<ImportResult> {
  // RK9-196: rows may have no e-mail yet (filled in later by enrichment or
  // manual review) — they have nothing to dedupe/suppress-check against.
  const emails = rows.map((r) => r.email).filter((e): e is string => !!e);
  const [suppressed, existingRows] = await Promise.all([
    findOutreachSuppressed(db, emails),
    emails.length === 0
      ? Promise.resolve([] as Array<{ email: string | null }>)
      : db
          .select({ email: outreachProspects.email })
          .from(outreachProspects)
          .where(and(eq(outreachProspects.companyId, companyId), inArray(outreachProspects.email, emails))),
  ]);
  const { accepted, rejected } = classifyImport(
    rows,
    existingRows.map((r) => r.email).filter((e): e is string => e !== null),
    suppressed,
  );
  if (accepted.length === 0) return { imported: 0, rejected, ids: [] };

  const inserted = await db
    .insert(outreachProspects)
    .values(
      accepted.map(({ row }) => ({
        companyId,
        orgName: row.orgName,
        businessId: row.businessId ?? null,
        email: row.email ?? null,
        contactName: row.contactName ?? null,
        role: row.role ?? null,
        source: row.source,
        sourceUrl: row.sourceUrl ?? null,
        legalBasis: row.legalBasis,
        enrichment: withoutAuditKey(row.enrichment ?? {}),
      })),
    )
    .onConflictDoNothing({ target: [outreachProspects.companyId, outreachProspects.email] })
    .returning({ id: outreachProspects.id, email: outreachProspects.email });

  const insertedEmails = new Set(inserted.map((r) => r.email));
  // Only a non-null e-mail is unique-constrained; a null-email row never
  // conflicts (Postgres treats every NULL as distinct) so it never races.
  const raced = accepted
    .filter(({ row }) => row.email && !insertedEmails.has(row.email))
    .map(({ index, row }) => ({ index, email: row.email as string, reason: "duplicate_existing" as const }));

  return {
    imported: inserted.length,
    rejected: [...rejected, ...raced].sort((a, b) => a.index - b.index),
    ids: inserted.map((r) => r.id),
  };
}

export async function createProspect(db: Db, companyId: string, input: CreateOutreachProspect) {
  const result = await importProspects(db, companyId, [input]);
  if (result.imported === 1) {
    const prospect = await getProspect(db, companyId, result.ids[0]);
    if (prospect) return { ok: true as const, prospect };
  }
  return { ok: false as const, reason: result.rejected[0]?.reason ?? "duplicate_existing" };
}

/**
 * Field edits. A `status` edit is only applied while the row is still in the
 * manual-review states (`new`/`approved`) — checked in the WHERE clause so a
 * concurrent bounce/unsubscribe cannot be overwritten. Returns
 * `invalid_transition` when the guard rejects it.
 */
function isUniqueViolation(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "23505";
}

export async function updateProspect(
  db: Db,
  companyId: string,
  id: string,
  patch: UpdateOutreachProspect,
): Promise<
  | { ok: true; prospect: typeof outreachProspects.$inferSelect }
  | { ok: false; reason: "not_found" | "invalid_transition" | "duplicate_email" }
> {
  const conditions = [eq(outreachProspects.companyId, companyId), eq(outreachProspects.id, id)];
  if (patch.status) conditions.push(inArray(outreachProspects.status, ["new", "approved"]));
  const { enrichment, ...fields } = patch;
  let row: typeof outreachProspects.$inferSelect | undefined;
  try {
    [row] = await db
      .update(outreachProspects)
      .set({
        ...fields,
        // RK9-1184: a PATCH replaces the enrichment object, but the stored
        // audit always survives it (and an incoming `audit` key is dropped).
        ...(enrichment !== undefined
          ? { enrichment: sql`${JSON.stringify(withoutAuditKey(enrichment))}::jsonb || ${storedAuditJsonb()}` }
          : {}),
        updatedAt: new Date(),
      })
      .where(and(...conditions))
      .returning();
  } catch (error) {
    // RK9-196: enrichment/manual review can set `email` to an address another
    // prospect of this company already has — the (company_id, email) unique
    // index rejects it rather than silently merging two prospects.
    if (isUniqueViolation(error)) return { ok: false, reason: "duplicate_email" };
    throw error;
  }
  if (row) return { ok: true, prospect: row };
  const existing = await getProspect(db, companyId, id);
  return { ok: false, reason: existing ? "invalid_transition" : "not_found" };
}

/**
 * RK9-1184: merges top-level enrichment keys with one jsonb `||`, so a write
 * to `website` cannot drop a concurrent write to another key (`audit` above
 * all). An incoming `audit` key is dropped. `email` is set in the same
 * UPDATE; `onlyIf` adds a guard to the WHERE clause (no row updated when it
 * is false, reported as `skipped`).
 */
export async function mergeProspectEnrichment(
  db: Db,
  companyId: string,
  id: string,
  keys: Record<string, unknown>,
  opts: { email?: string; onlyIf?: SQL } = {},
): Promise<
  | { ok: true; prospect: typeof outreachProspects.$inferSelect }
  | { ok: false; reason: "not_found" | "skipped" | "duplicate_email" }
> {
  const conditions = [eq(outreachProspects.companyId, companyId), eq(outreachProspects.id, id)];
  if (opts.onlyIf) conditions.push(opts.onlyIf);
  let row: typeof outreachProspects.$inferSelect | undefined;
  try {
    [row] = await db
      .update(outreachProspects)
      .set({
        enrichment: sql`coalesce(${outreachProspects.enrichment}, '{}'::jsonb) || ${JSON.stringify(withoutAuditKey(keys))}::jsonb`,
        ...(opts.email ? { email: opts.email } : {}),
        updatedAt: new Date(),
      })
      .where(and(...conditions))
      .returning();
  } catch (error) {
    if (isUniqueViolation(error)) return { ok: false, reason: "duplicate_email" };
    throw error;
  }
  if (row) return { ok: true, prospect: row };
  const existing = await getProspect(db, companyId, id);
  return { ok: false, reason: existing ? "skipped" : "not_found" };
}

/**
 * Event-driven status change. `expectedStatus` is re-checked in the WHERE so
 * two concurrent events (e.g. unsubscribe + auto-reply) cannot both win; a
 * terminal status is additionally never overwritten. Returns null when the
 * guard rejected the update.
 */
export async function setProspectStatus(
  db: Db,
  companyId: string,
  id: string,
  status: OutreachProspectStatus,
  expectedStatus: OutreachProspectStatus,
) {
  const [row] = await db
    .update(outreachProspects)
    .set({ status, updatedAt: new Date() })
    .where(
      and(
        eq(outreachProspects.companyId, companyId),
        eq(outreachProspects.id, id),
        eq(outreachProspects.status, expectedStatus),
        notInArray(outreachProspects.status, [...PROSPECT_TERMINAL_STATUSES]),
      ),
    )
    .returning();
  return row ?? null;
}

export async function deleteProspect(db: Db, companyId: string, id: string) {
  const deleted = await db
    .delete(outreachProspects)
    .where(and(eq(outreachProspects.companyId, companyId), eq(outreachProspects.id, id)))
    .returning({ id: outreachProspects.id });
  return deleted.length > 0;
}
