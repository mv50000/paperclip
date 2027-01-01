// RK9-196: AI-drafted outreach messages. Loads the versioned per-company
// prompt/voice from docs/outreach/templates/<company>.md, asks Claude Opus 5.5
// (effort medium — every message is RK9's first impression and volume is tiny;
// RK9 26.9.2026: Opus 5.5 only) for a first-touch message, runs the quality gate, and stores the result as a draft
// (gate pass) or a pre-rejected message (gate fail, so the reason feeds
// prompt iteration — see docs/implementation-notes/outreach-enrichment.md).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "@paperclipai/db";
import type { OutreachProspectStatus, OutreachTemplateCompany } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { findOutreachSuppressed } from "./suppressions.js";
import { getProspect } from "./prospects.js";
import { createDraftMessage, rejectMessage } from "./messages.js";
import { runQualityGate } from "./quality-gate.js";
import { checkRecipientDomain, type RecipientDomainResolver } from "./recipient-domain.js";
import { checkRecipientMailbox, defaultMailboxProbeDeps, type MailboxProbeDeps } from "./mailbox-probe.js";
import { PROSPECT_TERMINAL_STATUSES } from "./logic.js";
import { getSequence, listActiveSequencesForTemplate } from "./sequences.js";
import { formatFindingsForPrompt, readStoredAudit, type AuditDisqualifyReason, type StoredAuditFinding } from "./site-audit.js";

const CLAUDE_MODEL = "claude-opus-5-6";
// Opus 5.6 always thinks and thinking counts against max_tokens, so the cap
// leaves room for it on top of the short message itself.
const MAX_TOKENS = 16000;
const EFFORT = "medium";
// $/1M tokens (Claude Opus 5.6, read 2026-12-21 — reverify via the
// `claude-api` skill if actual spend drifts noticeably from this estimate).
const INPUT_USD_PER_MTOK = 4;
const OUTPUT_USD_PER_MTOK = 20;

function resolveTemplatesDir(): string | null {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, "../../../../../docs/outreach/templates"), // dev: server/src/services/outreach -> repo root/docs/...
    path.resolve(process.cwd(), "docs/outreach/templates"), // cwd (monorepo root)
    path.resolve(moduleDir, "../../../../docs/outreach/templates"), // published: dist/services/outreach -> <pkg>/docs/...
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // Continue to next candidate.
    }
  }
  return null;
}

/** Reads the per-company voice/prompt template. Throws — a missing template is a deploy defect, not a per-prospect failure. */
export function loadTemplate(company: OutreachTemplateCompany): string {
  const dir = resolveTemplatesDir();
  if (!dir) throw new Error("outreach template directory not found (docs/outreach/templates)");
  return fs.readFileSync(path.join(dir, `${company}.md`), "utf8");
}

export interface DraftProspectFacts {
  orgName: string;
  /** A short factual snippet from enrichment (e.g. `enrichment.website.snippet`) to ground "one concrete observation". */
  observation: string | null;
  /**
   * RK9-223: booking providers the PRH scan detected on the prospect's site
   * (`enrichment.providers`, e.g. ["timma"]). Decides the template branch:
   * a known system -> "switch" message naming it; none -> "start" message.
   */
  providers?: string[];
  /** RK9-223: the one link the model may use (segment demo tenant or the marketing site). */
  demoUrl?: string;
  /** SAA-2273: true when `demoUrl` is a demo page built for this very recipient (template v3, link sentence). */
  ownDemo?: boolean;
  /** RK9-349: the template being drafted; `rk9` gets its own user turn (no booking-system lines). */
  company?: OutreachTemplateCompany;
  /** RK9-349 (rk9 only): the prospect's website if one is known — decides message type A/B. */
  websiteUrl?: string | null;
  /**
   * rk9 only: the PHP version the site's own `X-Powered-By` header reported
   * (`enrichment.php.version`). An end-of-life branch turns type B into type C.
   */
  phpVersion?: string | null;
  /** RK9-1016 (rk9 only): the recipient's home municipality (`enrichment.municipality`, e.g. "Somero"). */
  municipality?: string | null;
  /**
   * RK9-1016 (rk9 only): the recipient's region (`enrichment.region`, e.g.
   * "Kanta-Häme", "Varsinais-Suomi"). Only a Kanta-Häme recipient may be
   * called local; the model gets the region so it cannot assume Kanta-Häme.
   */
  region?: string | null;
  /**
   * RK9-1181 (rk9 type B only): the site audit findings stored in
   * `enrichment.audit`. Only sales findings reach the prompt, and they are
   * the only observation the model may make about the site.
   */
  auditFindings?: StoredAuditFinding[];
}

/**
 * Oldest PHP branch with security support (php.net/supported-versions):
 * 8.1 ended 31.12.2025, 8.2 ends 31.12.2026 — raise this then. The PHP2Shell
 * fix (CVE-2026-109618/109619, 21.10.2026) shipped only for 8.2–8.5.
 */
const OLDEST_SUPPORTED_PHP: readonly [number, number] = [8, 2];

/** True when `version` ("7.4.33", "PHP/8.1.34") names a branch without security support. */
export function isEndOfLifePhp(version: string | null | undefined): boolean {
  const match = version?.match(/(\d+)\.(\d+)/);
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  const [oldestMajor, oldestMinor] = OLDEST_SUPPORTED_PHP;
  return major < oldestMajor || (major === oldestMajor && minor < oldestMinor);
}

/** Human-readable names for the provider slugs the PRH scan emits (`skills/prh-prospector`). */
const PROVIDER_LABELS: Record<string, string> = {
  timma: "Timma",
  vello: "Vello",
  slotti: "Slotti",
  varaaheti: "VaraaHeti",
  nettiaika: "Nettiaika",
  ajas: "Ajas",
  phorest: "Phorest",
  booksalon: "Booksalon",
  avoinna24: "Avoinna24",
  fresha: "Fresha",
  bookly: "Bookly",
  simplybook: "SimplyBook",
  setmore: "Setmore",
};

/** `enrichment.providers` is a `|`-joined slug string from the PRH scan (or absent). */
export function parseProviders(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (typeof raw !== "string") return [];
  return raw
    .split("|")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function providerLabel(slug: string): string {
  return PROVIDER_LABELS[slug] ?? slug.charAt(0).toUpperCase() + slug.slice(1);
}

// Live demo tenants (saatavilla docs/runbooks/demo-tenants.md): hieroja / jooga / pt.
// Beauty prospects get the massage demo (closest live booking flow); anything
// else falls back to the marketing site, which carries its own 90 s demo.
const DEMO_URL_BY_SEGMENT: Record<string, string> = {
  hieroja: "https://hieroja-demo.saatavilla.fi",
  kosmetologi: "https://hieroja-demo.saatavilla.fi",
  jooga: "https://jooga-demo.saatavilla.fi",
  pt: "https://pt-demo.saatavilla.fi",
};
export const DEFAULT_DEMO_URL = "https://saatavilla.fi";

export function demoUrlForSegment(segment: string | null | undefined): string {
  return (segment && DEMO_URL_BY_SEGMENT[segment.toLowerCase()]) || DEFAULT_DEMO_URL;
}

const NOT_OWN_DEMO_LABELS = new Set(["www", "app", "api", "admin", "demo", "dev", "staging", "mail", "outreach"]);

/**
 * SAA-2273: the demo page built for one recipient, stored with its UTM
 * parameters in `enrichment.demoUrl`. The value ends up in a customer
 * message, so only an https address on a saatavilla.fi subdomain counts;
 * anything else is ignored and the segment demo is used instead.
 */
export function ownDemoUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  const label = url.hostname.match(/^([a-z0-9-]+)\.saatavilla\.fi$/)?.[1];
  // A shared demo or a service host was not built for this recipient.
  return label && !label.endsWith("-demo") && !NOT_OWN_DEMO_LABELS.has(label) ? url.href : null;
}

/** SAA-2273: the recipient's own demo page when one is stored, otherwise the segment demo. */
export function demoFacts(
  enrichment: { seg?: string; demoUrl?: unknown } | null | undefined,
): Required<Pick<DraftProspectFacts, "demoUrl" | "ownDemo">> {
  const own = ownDemoUrl(enrichment?.demoUrl);
  return { demoUrl: own ?? demoUrlForSegment(enrichment?.seg), ownDemo: own !== null };
}

/**
 * RK9 template v2: an rk9 first touch carries no link. Link-free first
 * emails get more replies, and the goal is a reply, not a click.
 */
export const RK9_NO_LINK_LINE = "Älä lisää viestiin linkkejä.";

/** RK9-1181 (template v3): no price in any rk9 first touch; the quality gate enforces it. */
export const RK9_NO_PRICE_LINE = "Älä mainitse hintaa, euromäärää tai kuukausimaksua.";

/**
 * Builds the user turn. The template file (loaded by the caller) is the
 * system prompt in full — it carries the company voice, the value
 * proposition and the format instructions, so it stays the single source of
 * truth for both the human reviewer and the model.
 */
export function buildDraftUserMessage(facts: DraftProspectFacts): string {
  if (facts.company === "rk9") return buildRk9UserMessage(facts);
  if (facts.company === "ololla") return buildOlollaUserMessage(facts);
  const observationLine = facts.observation
    ? `Ote heidän verkkosivultaan (käytä siitä VAIN tarkistettavaa faktaa, älä kerro sivua uudelleen): "${facts.observation}"`
    : "Ei tietoa verkkosivusta — älä keksi havaintoa, pidäydy yleisessä arvolupauksessa.";
  const providers = facts.providers ?? [];
  const providerLine =
    providers.length > 0
      ? `Nykyinen ajanvarausjärjestelmä (tunnistettu sivulta): ${providers.map(providerLabel).join(" / ")}. → Kirjoita VAIHTOVIESTI (template, kohta B).`
      : "Sivulta ei tunnistettu online-ajanvarausjärjestelmää. → Kirjoita ALOITUSVIESTI (template, kohta A).";
  const demoLine = `Ainoa sallittu linkki viestissä: ${facts.demoUrl ?? DEFAULT_DEMO_URL}`;
  const ownDemoLine = facts.ownDemo
    ? ["Linkki on tälle yritykselle valmiiksi rakennettu esimerkkivaraussivu. → Kerro se (template, kohta OMA DEMO)."]
    : [];
  return [
    `Yrityksen nimi: ${facts.orgName}`,
    providerLine,
    observationLine,
    demoLine,
    ...ownDemoLine,
    "",
    "Vastaa TÄSMÄLLEEN tässä muodossa, ei muuta tekstiä ennen tai jälkeen:",
    "SUBJECT: <otsikko>",
    "BODY:",
    "<viestin runko>",
  ].join("\n");
}

/**
 * OLL-2048: the ololla user turn. No booking-system or demo-link lines: those
 * are Saatavilla's, and an ololla first touch carries no link and no price.
 */
function buildOlollaUserMessage(facts: DraftProspectFacts): string {
  return [
    `Yrityksen nimi: ${facts.orgName}`,
    facts.observation
      ? `Ote heidän verkkosivultaan (havainto tulee VAIN tästä, älä kerro sivua uudelleen): "${facts.observation}"`
      : "Ei tietoa verkkosivusta. Älä keksi havaintoa, vaan jätä havaintovirke pois.",
    RK9_NO_LINK_LINE,
    RK9_NO_PRICE_LINE,
    "",
    "Vastaa TÄSMÄLLEEN tässä muodossa, ei muuta tekstiä ennen tai jälkeen:",
    "SUBJECT: <otsikko>",
    "BODY:",
    "<viestin runko>",
  ].join("\n");
}

const HOME_REGION = "kanta-häme";
/**
 * Municipalities outside Kanta-Häme whose sub-region borders the Forssa
 * sub-region (the 20.11.2026 import, campaign `rk9-sivustot-naapurikunnat-2026-11`).
 * The sender may say "naapuriseudulta" only to these: a whole region is too
 * wide (Forssa is no neighbour of Turku or Tampere).
 */
const NEIGHBOUR_MUNICIPALITIES = new Set([
  "somero",
  "loimaa",
  "koski tl",
  "pöytyä",
  "urjala",
  "akaa",
  "valkeakoski",
  "punkalaidun",
]);

function cleanPlace(value: string | null | undefined): string | null {
  const trimmed = value?.normalize("NFC").replace(/\s+/g, " ").trim();
  return trimmed ? trimmed : null;
}

/** True when `region` names Kanta-Häme ("Kanta-Häme", "KANTA-HÄME", "Kanta-Hame"). */
export function isKantaHameRegion(region: string | null | undefined): boolean {
  const key = cleanPlace(region)?.toLowerCase();
  return key === HOME_REGION || key === "kanta-hame";
}

/**
 * RK9-1016: the recipient's location line for the rk9 user turn. The template
 * allows locality only for a Kanta-Häme recipient, so every other recipient
 * gets an explicit "not Kanta-Häme" instruction. No recipient gets a scan
 * reference: the template forbids it for all.
 */
export function buildRk9LocationLine(municipality: string | null | undefined, region: string | null | undefined): string {
  const town = cleanPlace(municipality);
  const area = cleanPlace(region);
  const place = [town ? `kotikunta ${town}` : null, area ? `maakunta ${area}` : null].filter(Boolean).join(", ");
  if (isKantaHameRegion(area)) {
    return `Vastaanottajan sijainti: ${place}. → Vastaanottaja on Kanta-Hämeestä: paikallisuuden saa mainita yhdellä sanalla.`;
  }
  const notHome = "Älä väitä vastaanottajaa kantahämäläiseksi tai paikalliseksi, älä mainitse Kanta-Hämettä äläkä viittaa skannaukseen.";
  if (area && town && NEIGHBOUR_MUNICIPALITIES.has(town.toLowerCase())) {
    return `Vastaanottajan sijainti: ${place}. → Vastaanottaja EI ole Kanta-Hämeestä. ${notHome} Lähettäjän sijainnin saa kertoa kerran neutraalisti, esimerkiksi "Forssasta, naapuriseudulta".`;
  }
  if (area) {
    return `Vastaanottajan sijainti: ${place}. → Vastaanottaja EI ole Kanta-Hämeestä. ${notHome} Älä mainitse paikallisuutta.`;
  }
  return `Vastaanottajan maakuntaa ei tiedetä${town ? ` (kotikunta ${town})` : ""}. → ${notHome} Älä mainitse paikallisuutta.`;
}

export type Rk9MessageType = "A" | "B" | "C";

/** RK9-349: no website -> A; a site reporting an end-of-life PHP branch -> C; otherwise B. */
export function rk9MessageType(websiteUrl: string | null | undefined, phpVersion: string | null | undefined): Rk9MessageType {
  if (!websiteUrl) return "A";
  return isEndOfLifePhp(phpVersion) ? "C" : "B";
}

/**
 * RK9-1181: the front-page snippet is context only. It tells the model what
 * the company does, and it is never the observation: in v2 the model built a
 * generic worry ("kuka päivittää") on top of it.
 */
export function buildRk9ContextLine(snippet: string | null | undefined): string | null {
  const text = snippet?.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return `Ote etusivulta VAIN toimialan ymmärtämiseen. Älä tee siitä havaintoa, älä lainaa sitä äläkä kerro sivua uudelleen: "${text}"`;
}

/**
 * RK9-1181: the type B observation block. The model may use only these
 * audit findings; with none, it gets an explicit "no observation" line, so a
 * finding-free input cannot produce a claim about the site.
 */
export function buildRk9FindingsBlock(findings: readonly StoredAuditFinding[] | undefined): string[] {
  const lines = formatFindingsForPrompt(findings ?? []);
  if (lines.length === 0) {
    return ["Sivuauditti ei löytänyt mainittavaa. Älä kirjoita sivusta mitään havaintoa tai väitettä."];
  }
  // RK9-1181: one strong finding qualifies alone; then the model must not look for a second one.
  const pick =
    lines.length === 1
      ? "Kerro havainnoksi tämä yksi löydös yrittäjän kielellä. Älä keksi toista löydöstä."
      : lines.length === 2
        ? "Kerro havainnoksi molemmat löydökset yrittäjän kielellä."
        : "Valitse havainnoksi 2–3 näistä ja kerro ne yrittäjän kielellä.";
  return [`Sivuauditin todennetut löydökset. ${pick} Älä mainitse sivusta mitään muuta ongelmaa tai väitettä:`, ...lines];
}

/**
 * RK9-349: the rk9 template sells a website, not booking — so no provider
 * line; the branch is "is there a website at all" (docs/outreach/templates/rk9.md, A/B),
 * and a site that reports an end-of-life PHP branch gets type C.
 * RK9-1181 (template v3): type B is grounded on site audit findings only.
 */
function buildRk9UserMessage(facts: DraftProspectFacts): string {
  const type = rk9MessageType(facts.websiteUrl, facts.phpVersion);
  const websiteLine =
    type === "A"
      ? "Verkkosivua ei löytynyt. → Kirjoita viestityyppi A (EI SIVUA)."
      : type === "C"
        ? `Verkkosivu löytyi: ${facts.websiteUrl}. Sivuston palvelin kertoo käyttävänsä PHP-versiota ${facts.phpVersion}, jonka tietoturvatuki on päättynyt. → Kirjoita viestityyppi C (VANHA PHP).`
        : `Verkkosivu löytyi: ${facts.websiteUrl}. → Kirjoita viestityyppi B (SIVU ON).`;
  const contextLine = type === "A" ? null : buildRk9ContextLine(facts.observation);
  return [
    `Yrityksen nimi: ${facts.orgName}`,
    websiteLine,
    buildRk9LocationLine(facts.municipality, facts.region),
    ...(type === "B"
      ? buildRk9FindingsBlock(facts.auditFindings)
      : [`Älä keksi muuta havaintoa: käytä vain viestityypin ${type} havaintoa.`]),
    ...(contextLine ? [contextLine] : []),
    RK9_NO_LINK_LINE,
    RK9_NO_PRICE_LINE,
    "",
    "Vastaa TÄSMÄLLEEN tässä muodossa, ei muuta tekstiä ennen tai jälkeen:",
    "SUBJECT: <otsikko>",
    "BODY:",
    "<viestin runko>",
  ].join("\n");
}

export interface ParsedDraft {
  subject: string;
  bodyText: string;
}

/** Parses the `SUBJECT: ...\nBODY:\n...` format the templates instruct the model to use. */
export function parseDraftResponse(text: string): ParsedDraft | null {
  const match = text.match(/SUBJECT:\s*(.+?)\r?\n(?:.*\r?\n)*?BODY:\s*\r?\n?([\s\S]+)/i);
  if (!match) return null;
  const subject = match[1].trim();
  const bodyText = match[2].trim();
  if (!subject || !bodyText) return null;
  return { subject, bodyText };
}

export function estimateCostUsd(usage: { input_tokens: number; output_tokens: number }): number {
  return (usage.input_tokens / 1_000_000) * INPUT_USD_PER_MTOK + (usage.output_tokens / 1_000_000) * OUTPUT_USD_PER_MTOK;
}

interface ClaudeDraftCall {
  text: string;
  costUsd: number;
}

interface AnthropicMessagesResponse {
  content: Array<{ type: string; text?: string }>;
  stop_reason?: string | null;
  usage: { input_tokens: number; output_tokens: number };
}

/**
 * Raw HTTP against the Messages API rather than `@anthropic-ai/sdk` —
 * this repo's pre-commit hook unconditionally blocks any `pnpm-lock.yaml`
 * change outside `chore/refresh-lockfile*` branches, so a feature branch
 * cannot add a new dependency. See docs/implementation-notes/outreach-enrichment.md.
 */
/**
 * Feature-specific variable name on purpose. A bare `ANTHROPIC_API_KEY` in the
 * server environment is not free: the `claude_local` adapter used to inherit it
 * and every heartbeat agent silently switched from subscription billing to
 * metered API credit (RK9-228). The adapter no longer inherits it, but drafting
 * should not be the reason the generic name is present at all.
 *
 * `ANTHROPIC_API_KEY` stays as a fallback so an existing deployment keeps
 * working until the operator renames the variable.
 */
export function outreachAnthropicApiKey(): string | undefined {
  return process.env.OUTREACH_ANTHROPIC_API_KEY ?? process.env.ANTHROPIC_API_KEY;
}

/**
 * Request headers for the Messages API. An org-level API key is rejected with
 * 400 unless the request names a workspace, so `ANTHROPIC_WORKSPACE_ID` is sent
 * as `anthropic-workspace-id` when set and omitted otherwise. The id is never
 * logged next to the key (RK9-203).
 */
export function outreachAnthropicHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
  };
  const workspaceId = process.env.ANTHROPIC_WORKSPACE_ID?.trim();
  if (workspaceId) headers["anthropic-workspace-id"] = workspaceId;
  return headers;
}

async function callClaudeForDraft(system: string, user: string): Promise<ClaudeDraftCall> {
  const apiKey = outreachAnthropicApiKey();
  if (!apiKey) throw new Error("OUTREACH_ANTHROPIC_API_KEY is not set");

  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: outreachAnthropicHeaders(apiKey),
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: MAX_TOKENS,
      system,
      output_config: { effort: EFFORT },
      messages: [{ role: "user", content: user }],
    }),
  });
  if (!response.ok) {
    throw new Error(`Anthropic API error ${response.status}: ${await response.text()}`);
  }
  const data = (await response.json()) as AnthropicMessagesResponse;
  // A truncated (max_tokens) or classifier-stopped (refusal) reply can hold partial
  // text. Never let that become a draft: empty text ends as generation_failed.
  const incomplete = data.stop_reason === "max_tokens" || data.stop_reason === "refusal";
  const textBlock = incomplete ? undefined : data.content.find((block) => block.type === "text");
  return { text: textBlock?.text ?? "", costUsd: estimateCostUsd(data.usage) };
}

export type DraftOutcome =
  | { ok: true; messageId: string; gate: "passed" | "rejected"; costUsd: number }
  | {
      ok: false;
      reason:
        | "prospect_not_found"
        | "missing_email"
        | "recipient_domain_unresolvable"
        | "recipient_domain_transient"
        | "recipient_mailbox_unknown"
        | "recipient_mailbox_probe_deferred"
        | "sequence_not_found"
        | "prospect_not_contactable"
        | AuditDisqualifyReason
        | "generation_failed";
      costUsd: number;
    };

/**
 * Drafts one prospect's first-step message. Gate failures still create the
 * message row (immediately rejected with the gate reason recorded) rather
 * than being silently dropped, per the AC: rejection reasons feed prompt
 * iteration.
 */
export async function draftMessageForProspect(
  db: Db,
  companyId: string,
  company: OutreachTemplateCompany,
  prospectId: string,
  sequenceId: string,
  recipientResolver?: RecipientDomainResolver,
  mailboxProbe: MailboxProbeDeps = defaultMailboxProbeDeps(recipientResolver),
): Promise<DraftOutcome> {
  const prospect = await getProspect(db, companyId, prospectId);
  if (!prospect) return { ok: false, reason: "prospect_not_found", costUsd: 0 };
  if (!prospect.email) return { ok: false, reason: "missing_email", costUsd: 0 };

  // RK9-434: no Claude call (and no message row) for an address whose domain
  // cannot receive mail; a bounce there would feed the auto-pause rate. A
  // transient DNS failure skips the prospect for this run only.
  const domainVerdict = await checkRecipientDomain(prospect.email, recipientResolver);
  if (domainVerdict.status === "unresolvable") {
    logger.info({ prospectId, detail: domainVerdict.detail }, "outreach draft: recipient domain cannot receive mail, skipping");
    return { ok: false, reason: "recipient_domain_unresolvable", costUsd: 0 };
  }
  if (domainVerdict.status === "transient") {
    logger.warn({ prospectId, detail: domainVerdict.detail }, "outreach draft: recipient domain check inconclusive, skipping this run");
    return { ok: false, reason: "recipient_domain_transient", costUsd: 0 };
  }

  const enrichment = prospect.enrichment as
    | {
        website?: { snippet?: string; url?: string };
        php?: { version?: unknown };
        providers?: unknown;
        seg?: string;
        demoUrl?: unknown;
        municipality?: unknown;
        region?: unknown;
      }
    | null;
  let auditFindings: StoredAuditFinding[] | undefined;
  const websiteUrl = enrichment?.website?.url || prospect.sourceUrl || null;
  const phpVersion = typeof enrichment?.php?.version === "string" ? enrichment.php.version : null;
  if (company === "rk9" && rk9MessageType(websiteUrl, phpVersion) === "B") {
    // RK9-1181 karsinta: a type B draft needs audit findings (>= 2 sales
    // findings or 1 strong; RK9-1184: low severity does not count). Checked before the Claude call, so a skipped
    // prospect costs nothing and creates no message row.
    // RK9-1184: the audit must also be fresh and about the site the draft names.
    const stored = readStoredAudit(prospect.enrichment, { siteUrl: websiteUrl });
    if (!stored.qualification.qualified) {
      logger.info(
        { prospectId, reason: stored.qualification.reason, salesFindingIds: stored.qualification.salesFindingIds },
        "outreach draft: rk9 type B prospect skipped by site audit karsinta",
      );
      return { ok: false, reason: stored.qualification.reason, costUsd: 0 };
    }
    auditFindings = stored.findings;
  }

  // RK9-1288 (off by default): one SMTP RCPT probe per address, last of the
  // free checks so that a prospect skipped above costs no connection. A
  // prospect we may not contact is never probed; createDraftMessage refuses it.
  if (
    mailboxProbe.config &&
    !PROSPECT_TERMINAL_STATUSES.has(prospect.status as OutreachProspectStatus) &&
    (await findOutreachSuppressed(db, [prospect.email])).size === 0
  ) {
    const mailbox = await checkRecipientMailbox(db, prospect.email, mailboxProbe);
    logger.info({ prospectId, mailbox }, "outreach draft: recipient mailbox check");
    if (mailbox.status === "reject") return { ok: false, reason: "recipient_mailbox_unknown", costUsd: 0 };
    if (mailbox.status === "defer") return { ok: false, reason: "recipient_mailbox_probe_deferred", costUsd: 0 };
  }

  const system = loadTemplate(company);
  const user =
    company === "rk9"
      ? buildDraftUserMessage({
          company,
          orgName: prospect.orgName,
          observation: enrichment?.website?.snippet ?? null,
          websiteUrl,
          phpVersion,
          municipality: typeof enrichment?.municipality === "string" ? enrichment.municipality : null,
          region: typeof enrichment?.region === "string" ? enrichment.region : null,
          auditFindings,
        })
      : buildDraftUserMessage({
          company,
          orgName: prospect.orgName,
          observation: enrichment?.website?.snippet ?? null,
          providers: parseProviders(enrichment?.providers),
          // Only the saatavilla template has an own-demo section; alli-audit shares this branch and allows no link.
          ...demoFacts(company === "saatavilla" ? enrichment : { seg: enrichment?.seg }),
        });

  let call: ClaudeDraftCall;
  try {
    call = await callClaudeForDraft(system, user);
  } catch (error) {
    logger.error({ err: error, prospectId }, "outreach draft: Claude call failed");
    return { ok: false, reason: "generation_failed", costUsd: 0 };
  }

  const parsed = parseDraftResponse(call.text);
  if (!parsed) return { ok: false, reason: "generation_failed", costUsd: call.costUsd };

  const created = await createDraftMessage(db, companyId, {
    prospectId,
    sequenceId,
    step: 0,
    subject: parsed.subject,
    bodyText: parsed.bodyText,
  });
  if (!created.ok) {
    // RK9-230: the sequence resolved at batch start can be deleted mid-batch.
    // RK9-370: a prospect that turned terminal or suppressed mid-batch is not a generation failure either.
    const reason =
      created.reason === "sequence_not_found" || created.reason === "prospect_not_contactable"
        ? created.reason
        : "generation_failed";
    return { ok: false, reason, costUsd: call.costUsd };
  }

  const suppressed = (await findOutreachSuppressed(db, [prospect.email])).size > 0;
  const verdict = runQualityGate({ email: prospect.email, bodyText: parsed.bodyText, subject: parsed.subject, suppressed, company });
  if (!verdict.ok) {
    await rejectMessage(db, companyId, created.message.id, "system", verdict.reason);
    return { ok: true, messageId: created.message.id, gate: "rejected", costUsd: call.costUsd };
  }
  return { ok: true, messageId: created.message.id, gate: "passed", costUsd: call.costUsd };
}

export interface DraftBatchOutcome {
  drafted: number;
  gateRejected: number;
  failed: Array<{ prospectId: string; reason: string }>;
  totalCostUsd: number;
  stoppedForBudget: boolean;
}

export type ResolveSequenceResult =
  | { ok: true; sequenceId: string }
  | { ok: false; reason: "sequence_not_found" | "sequence_required" };

/**
 * RK9-224: resolves the sequence a batch of AI drafts attaches to.
 * - `sequenceId` given: it must belong to this company (404 `sequence_not_found` otherwise).
 * - omitted: the company's one active sequence whose first step targets this
 *   `company` template. Zero or several candidates is ambiguous — 422
 *   `sequence_required` rather than guessing (see docs/implementation-notes/outreach-sender.md).
 */
export async function resolveDraftSequence(
  db: Db,
  companyId: string,
  company: OutreachTemplateCompany,
  sequenceId: string | undefined,
): Promise<ResolveSequenceResult> {
  if (sequenceId) {
    const sequence = await getSequence(db, companyId, sequenceId);
    if (!sequence) return { ok: false, reason: "sequence_not_found" };
    return { ok: true, sequenceId: sequence.id };
  }
  const candidates = await listActiveSequencesForTemplate(db, companyId, company);
  if (candidates.length !== 1) return { ok: false, reason: "sequence_required" };
  return { ok: true, sequenceId: candidates[0].id };
}

export type DraftMessagesResult =
  | ({ ok: true } & DraftBatchOutcome)
  | { ok: false; reason: "sequence_not_found" | "sequence_required" };

/**
 * Drafts each prospect in turn, stopping once the running cost would exceed
 * `maxCostUsd` (AC: cost cap per run, default $1). Sequential, not
 * parallel — a budget cap on concurrent requests would race past the limit
 * before any response comes back to check it against.
 *
 * RK9-224: resolves the target sequence once, up front, for the whole batch —
 * an approved draft with no sequence never leaves `approved` (the scheduler
 * only promotes messages it can reach via an active sequence's join).
 */
export async function draftMessages(
  db: Db,
  companyId: string,
  company: OutreachTemplateCompany,
  prospectIds: string[],
  maxCostUsd: number,
  sequenceId?: string,
  recipientResolver?: RecipientDomainResolver,
): Promise<DraftMessagesResult> {
  const resolved = await resolveDraftSequence(db, companyId, company, sequenceId);
  if (!resolved.ok) return resolved;

  const outcome: DraftBatchOutcome = {
    drafted: 0,
    gateRejected: 0,
    failed: [],
    totalCostUsd: 0,
    stoppedForBudget: false,
  };
  for (const prospectId of prospectIds) {
    if (outcome.totalCostUsd >= maxCostUsd) {
      outcome.stoppedForBudget = true;
      break;
    }
    const result = await draftMessageForProspect(
      db,
      companyId,
      company,
      prospectId,
      resolved.sequenceId,
      recipientResolver,
    );
    outcome.totalCostUsd += result.costUsd;
    if (!result.ok) {
      outcome.failed.push({ prospectId, reason: result.reason });
      continue;
    }
    if (result.gate === "passed") outcome.drafted += 1;
    else outcome.gateRejected += 1;
  }
  return { ok: true, ...outcome };
}
