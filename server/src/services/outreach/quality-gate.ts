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
// listed keep the original default so alli-audit is unchanged.
// RK9-1181: `null` means no link at all — an rk9 first touch carries none.
// OLL-2048: the same holds for ololla.
export const OUTREACH_ALLOWED_LINK_HOST_SUFFIX = "saatavilla.fi";
const ALLOWED_LINK_HOST_SUFFIX_BY_TEMPLATE: Partial<Record<OutreachTemplateCompany, string | null>> = {
  saatavilla: "saatavilla.fi",
  rk9: null,
  ololla: null,
};

export function allowedLinkHostSuffix(company?: OutreachTemplateCompany): string | null {
  if (company && company in ALLOWED_LINK_HOST_SUFFIX_BY_TEMPLATE) return ALLOWED_LINK_HOST_SUFFIX_BY_TEMPLATE[company] ?? null;
  return OUTREACH_ALLOWED_LINK_HOST_SUFFIX;
}

/** Templates whose first touch must not name a price: rk9 v3 (RK9-1181) and ololla (OLL-2048). */
const NO_PRICE_TEMPLATES: ReadonlySet<OutreachTemplateCompany> = new Set(["rk9", "ololla"]);

/**
 * OLL-2048: ololla's own, stricter price check, on top of EURO_AMOUNT_RE. The
 * first touch says nothing about money, so words count as well as amounts:
 * a commission or fee also inside a compound ("välityspalkkio",
 * "varauskomissio", "kuukausimaksu"), "free" ("ilmainen", "maksuton"), a
 * percentage in any form, and an amount without a digit or a currency sign
 * ("viisi euroa", "kympin", "10/kk"). The template's own "maksaa verkossa" is
 * allowed. A false hit only costs a new draft; a miss is caught by the operator.
 */
const OLOLLA_MONEY_RE = new RegExp(
  [
    "[%‰€]",
    "prosent",
    "(?<!\\p{L})pros(?!\\p{L})",
    "promil",
    "komissio",
    "provisio",
    "palkkio",
    "maksu",
    "veloit",
    "kulu(?:t|ja|itta|mme)(?!\\p{L})",
    "kustannu",
    // "Ei maksa mitään", "ette maksa": free of charge in words.
    "(?<!\\p{L})(?:ei|eikä|en|et|emme|ette|eivät)\\s+(?:\\p{L}+\\s+){0,2}maksa(?!\\p{L})",
    // "Se maksaa vain, kun", "maksatte vasta", "maksaa 19": the price model in words.
    "(?<!\\p{L})maksa(?:a|t|tte|isi|isitte)\\s+(?:\\p{L}+\\s+)?(?:vain|vasta|\\d)",
    "(?<!\\p{L})osuu(?:s|den|tta)(?!\\p{L})",
    "(?<!\\p{L})laskut(?:amme|us|uksen|usta)(?!\\p{L})",
    "ilmai[sn]",
    "(?<!van)hinta(?!la)|(?<!van)hinna|hinno|hintoj",
    "(?<!\\p{L})euro(?!op)|(?<!\\p{L})eur(?!\\p{L})",
    "(?<!\\p{L})sent(?:ti|in|it|te)",
    "kymp(?:pi|pe|in|it)",
    "(?<!\\p{L})(?:pari)?sata(?:s|nen(?!\\p{L}))",
    "\\d\\s*(?:snt|pct)(?!\\p{L})|\\$\\s*\\d",
    "\\d\\s*/\\s*(?:kk|kuukausi|vko|viikko|vrk|yö|vuosi|v)(?!\\p{L})",
  ].join("|"),
  "iu",
);

export function mentionsMoney(text: string): boolean {
  return OLOLLA_MONEY_RE.test(text);
}

/**
 * OLL-2048: any address form, not only the TLDs in BARE_DOMAIN_RE: a letter
 * right after a dot ("ololla.travel", "bit.ly/x", "Booking.com-sivulla"), "@",
 * "://" and a masked dot ("ololla(.)fi", "ololla piste fi"). A lost space
 * after a full stop is a hit too, and that draft needs a rewrite anyway.
 */
const OLOLLA_ADDRESS_RE = /[\p{L}\d-]\.\p{L}{2,}|@|:\/\/|[([]\s*(?:\.|piste|dot)\s*[)\]]|\spiste\s+(?:fi|com|net|eu)(?!\p{L})/iu;
/** Zero-width and soft-hyphen characters, which would hide an address or a word from the checks. */
const INVISIBLE_RE = /[\u00ad\u200b-\u200f\u2060\ufeff]/g;

export function containsAnyAddress(text: string): boolean {
  return OLOLLA_ADDRESS_RE.test(text);
}

// A euro amount in any common Finnish form: "1 490 €", "39 €/kk", "39 e/kk",
// "€99", "EUR 1490", "1490e", "1490 euroa", "990 eurosta", "1500-euroinen",
// "1,5 k€". `euro(?!op)` keeps "2025 Euroopan" out.
// RK9-1184: a bare "e" counts only after a digit (spaces, ".", "," or "-"
// between allowed) and when no letter, digit or hyphen follows it, so
// "1 e-lomake" and "ma–pe 9–17, ke 9–19" are not prices; "990 e-hintaan"
// (two or more digits before an e-compound) still is. "k" is a prefix only
// for € and euro. Also caught: "1490,-" and "tonni" ("parin tonnin hintaan").
const EURO_AMOUNT_RE =
  /\d[\d\s\u00a0\u202f.,]*(?:-\s*)?(?:k\s*)?(?:€|euro(?!op)\p{L}*|eur(?!\p{L}))|(?:€|\beur)\s*\d|\d[\s\u00a0.,]*-?[\s\u00a0]*e(?![\p{L}\d-])|\d{2}[\s\u00a0]*-?[\s\u00a0]*e-\p{L}|\d\s*,-(?!\d)|(?<![\p{L}])tonn[ie]\p{L}*/iu;

// RK9-1181: a bare domain ("acme.fi", "acme.fi/yhteystiedot") is a link too in
// an rk9 first touch; LINK_RE only sees http(s):// and www.
// RK9-1184: also .ax, .de, .co.uk and neighbours, and non-ASCII labels
// ("köökki.fi"). An inflected domain ("acme.fi-sivuillanne") and any case
// ("Acme.Fi") still count. Not a domain: "Tervehdys.Se on" (the Finnish
// word "Se" after a lost space) and a few abbreviations ("jne.se", "esim.fi").
const BARE_DOMAIN_RE =
  /(?<![\p{L}\d])([\p{L}\d][\p{L}\d-]*)((?:\.[\p{L}\d-]+)*)\.(fi|ax|se|ee|dk|de|uk|eu|com|net|org|io|info|biz|app|site|online|shop|store|nu)(?![\p{L}\d])/giu;
const NOT_A_DOMAIN_LABEL = new Set(["jne", "esim", "yms", "tms", "vrt"]);

export function containsBareDomain(text: string): boolean {
  for (const m of text.matchAll(BARE_DOMAIN_RE)) {
    const [, first, middle, tld] = m;
    // "Tervehdys.Se on": a capitalised "Se" is the start of a sentence. ".SE" and ".se" count.
    if (!middle && tld === "Se") continue;
    if (!middle && NOT_A_DOMAIN_LABEL.has(first)) continue;
    return true;
  }
  return false;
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
  /** RK9-1181: the subject; for rk9 and ololla it is checked for links and prices like the body. */
  subject?: string;
}

/**
 * Runs the AC-mandated checks in order: missing address, placeholder text,
 * disallowed link (RK9-223), private/free e-mail domain, global suppression, word count, and for
 * the rk9 and ololla templates a euro amount (RK9-1181), for ololla also any mention of money (OLL-2048). The first
 * failure wins — callers store it verbatim as the message's `reject_reason`
 * so prompt iteration has a concrete signal (RK9-196 AC).
 */
export function runQualityGate(input: QualityGateInput): QualityGateVerdict {
  if (!input.email) return { ok: false, reason: "missing_email" };
  if (containsPlaceholderText(input.bodyText)) return { ok: false, reason: "placeholder_text" };
  const noPrice = !!input.company && NO_PRICE_TEMPLATES.has(input.company);
  // RK9-1181: for a no-price template the subject is checked too, and a bare domain counts as a link.
  const rawText = noPrice && input.subject ? `${input.subject}\n${input.bodyText}` : input.bodyText;
  const isOlolla = input.company === "ololla";
  const linkText = isOlolla ? rawText.normalize("NFKC").replace(INVISIBLE_RE, "") : rawText;
  const linkHost = allowedLinkHostSuffix(input.company);
  if (hasDisallowedLink(linkText, linkHost)) return { ok: false, reason: "disallowed_link" };
  if (linkHost === null && containsBareDomain(linkText)) return { ok: false, reason: "disallowed_link" };
  if (isOlolla && containsAnyAddress(linkText)) return { ok: false, reason: "disallowed_link" };
  if (isPrivateEmailDomain(input.email)) return { ok: false, reason: "private_email_domain" };
  if (input.suppressed) return { ok: false, reason: "suppressed" };
  if (countWords(input.bodyText) > OUTREACH_DRAFT_MAX_WORDS) return { ok: false, reason: "too_long" };
  if (noPrice && containsEuroAmount(linkText)) {
    return { ok: false, reason: "price_mentioned" };
  }
  if (isOlolla && mentionsMoney(linkText)) return { ok: false, reason: "price_mentioned" };
  return { ok: true };
}
