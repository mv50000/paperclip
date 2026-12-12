// RK9-196: automatic quality gate that runs on every AI-drafted message
// before it reaches the human approval queue. Pure/DB-free so it is
// unit-testable without a live Claude or Firecrawl call — see
// docs/implementation-notes/outreach-enrichment.md.

import {
  OUTREACH_DRAFT_MAX_WORDS,
  OUTREACH_PRIVATE_EMAIL_DOMAINS,
  type OutreachTemplateCompany,
} from "@paperclipai/shared";
import { normalizeEmail } from "./logic.js";

export type QualityGateReason =
  | "missing_email"
  | "placeholder_text"
  | "disallowed_link"
  | "private_email_domain"
  | "suppressed"
  | "too_long"
  | "price_mentioned";

// RK9-223: the body may carry at most ONE link, and only to saatavilla.fi or
// a subdomain (segment demo tenants). Anything else (a hallucinated URL, a
// competitor page, a bare "www.") is rejected verbatim as `disallowed_link`.
// RK9-349: the allowed host is per template (rk9 -> rk9.fi); templates not
// listed keep the original default so alli-audit / ololla are unchanged.
// RK9-1181: `null` means no link at all — an rk9 first touch carries none.
export const OUTREACH_ALLOWED_LINK_HOST_SUFFIX = "saatavilla.fi";
const ALLOWED_LINK_HOST_SUFFIX_BY_TEMPLATE: Partial<Record<OutreachTemplateCompany, string | null>> = {
  saatavilla: "saatavilla.fi",
  rk9: null,
};

export function allowedLinkHostSuffix(company?: OutreachTemplateCompany): string | null {
  if (company && company in ALLOWED_LINK_HOST_SUFFIX_BY_TEMPLATE) return ALLOWED_LINK_HOST_SUFFIX_BY_TEMPLATE[company] ?? null;
  return OUTREACH_ALLOWED_LINK_HOST_SUFFIX;
}

/** RK9-1181: templates whose first touch must not name a price (rk9 template v3). */
const NO_PRICE_TEMPLATES: ReadonlySet<OutreachTemplateCompany> = new Set(["rk9"]);

// A euro amount in any common Finnish form: "1 490 €", "39 €/kk", "39 e/kk",
// "€99", "EUR 1490", "1490e", "1490 euroa", "990 eurosta", "1500-euroinen",
// "1,5 k€". `euro(?!op)` keeps "2025 Euroopan" out; a bare "e" counts only when
// no letter or digit follows it ("2 esimerkkiä" is not a price).
const EURO_AMOUNT_RE =
  /\d[\d\s\u00a0\u202f.,]*(?:-\s*)?(?:k\s*)?(?:€|euro(?!op)\p{L}*|eur(?!\p{L})|e(?![\p{L}\d]))|(?:€|\beur)\s*\d/iu;

// RK9-1181: a bare domain ("acme.fi", "acme.fi/yhteystiedot") is a link too in
// an rk9 first touch; LINK_RE only sees http(s):// and www.
const BARE_DOMAIN_RE = /\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:fi|com|net|org|eu|io|se|info|biz|app|site|online)\b/i;

export function containsBareDomain(text: string): boolean {
  return BARE_DOMAIN_RE.test(text);
}

export function containsEuroAmount(text: string): boolean {
  return EURO_AMOUNT_RE.test(text);
}
const LINK_RE = /\bhttps?:\/\/[^\s<>()"']+|\bwww\.[a-z0-9-]+\.[a-z0-9.-]+[^\s<>()"']*/gi;

export function findLinks(text: string): string[] {
  return (text.match(LINK_RE) ?? []).map((l) => l.replace(/[.,;:!?)]+$/, ""));
}

function linkHost(link: string): string | null {
  try {
    return new URL(link.startsWith("http") ? link : `https://${link}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function hasDisallowedLink(text: string, hostSuffix: string | null = OUTREACH_ALLOWED_LINK_HOST_SUFFIX): boolean {
  const links = findLinks(text);
  if (hostSuffix === null) return links.length > 0;
  if (links.length > 1) return true;
  return links.some((l) => {
    const host = linkHost(l);
    return !host || !(host === hostSuffix || host.endsWith(`.${hostSuffix}`));
  });
}

export type QualityGateVerdict = { ok: true } | { ok: false; reason: QualityGateReason };

// Bracketed/braced template leftovers a careless prompt can leak into the
// body, e.g. "[yritys]", "[COMPANY_NAME]", "[client-name]", "{company}",
// "{{orgName}}". Local part may contain letters, digits, spaces, "_" or "-".
const PLACEHOLDER_RE = /\[[a-zäöå0-9_ -]{1,40}\]|\{\{[a-zäöå0-9_ -]{1,60}\}\}|\{[a-zäöå0-9_ -]{1,60}\}/i;

export function containsPlaceholderText(text: string): boolean {
  return PLACEHOLDER_RE.test(text);
}

export function emailDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at === -1 ? "" : email.slice(at + 1).toLowerCase();
}

export function isPrivateEmailDomain(email: string): boolean {
  return (OUTREACH_PRIVATE_EMAIL_DOMAINS as readonly string[]).includes(emailDomain(normalizeEmail(email)));
}

/** Whitespace word count — matches how a human would count words in the draft. */
export function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
}

export interface QualityGateInput {
  /** The prospect's e-mail, or null if none is known yet (draft cannot be gated/sent). */
  email: string | null;
  bodyText: string;
  /** Result of an `outreach/suppressions/check` lookup for `email`. */
  suppressed: boolean;
  /** RK9-349: the template that drafted the body; picks the allowed link host (default saatavilla.fi). */
  company?: OutreachTemplateCompany;
  /** RK9-1181: the subject; for rk9 it is checked for links and prices like the body. */
  subject?: string;
}

/**
 * Runs the AC-mandated checks in order: missing address, placeholder text,
 * disallowed link (RK9-223), private/free e-mail domain, global suppression, word count, and for
 * the rk9 template a euro amount (RK9-1181). The first
 * failure wins — callers store it verbatim as the message's `reject_reason`
 * so prompt iteration has a concrete signal (RK9-196 AC).
 */
export function runQualityGate(input: QualityGateInput): QualityGateVerdict {
  if (!input.email) return { ok: false, reason: "missing_email" };
  if (containsPlaceholderText(input.bodyText)) return { ok: false, reason: "placeholder_text" };
  const noPrice = !!input.company && NO_PRICE_TEMPLATES.has(input.company);
  // RK9-1181: for rk9 the subject is checked too, and a bare domain counts as a link.
  const linkText = noPrice && input.subject ? `${input.subject}\n${input.bodyText}` : input.bodyText;
  const linkHost = allowedLinkHostSuffix(input.company);
  if (hasDisallowedLink(linkText, linkHost)) return { ok: false, reason: "disallowed_link" };
  if (linkHost === null && containsBareDomain(linkText)) return { ok: false, reason: "disallowed_link" };
  if (isPrivateEmailDomain(input.email)) return { ok: false, reason: "private_email_domain" };
  if (input.suppressed) return { ok: false, reason: "suppressed" };
  if (countWords(input.bodyText) > OUTREACH_DRAFT_MAX_WORDS) return { ok: false, reason: "too_long" };
  if (noPrice && containsEuroAmount(linkText)) {
    return { ok: false, reason: "price_mentioned" };
  }
  return { ok: true };
}
