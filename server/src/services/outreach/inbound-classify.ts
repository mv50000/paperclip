// RK9-195: pure classification of an inbound outreach-domain message (no DB,
// no network — mirrors the "logic.ts is DB-free and unit-testable" pattern
// used everywhere else in this module).

import { OUTREACH_PRIVATE_EMAIL_DOMAINS } from "@paperclipai/shared";
import { classifyInbound } from "../email/junk-guard.js";

export interface ClassifyInboundInput {
  from: string;
  to: string[];
  /** RK9-195 verifier M2: loop/unsub guards below must also see `Cc`, not just `To`. */
  cc: string[];
  headers: Record<string, string>;
  contentType: { value: string; params: Record<string, string> };
  /**
   * Lower-cased domains this deployment actually sends outreach from.
   * `hasUnsubscribeRecipient` is fail-closed on this: an empty list means the
   * `unsub@` mailto fallback never fires (see `config.ts#outreachInboundOwnDomains`).
   */
  ownDomains: string[];
}

export type OutreachInboundKind =
  | "self_loop"
  | "unsubscribe"
  | "auto_reply"
  | "dsn"
  | "reply";

export function addressDomain(addr: string): string {
  const at = addr.lastIndexOf("@");
  return at >= 0 ? addr.slice(at + 1).toLowerCase() : "";
}

function addressLocalPart(addr: string): string {
  const at = addr.indexOf("@");
  return at >= 0 ? addr.slice(0, at).toLowerCase() : addr.toLowerCase();
}

/**
 * Mail-loop guard (Ololla incident, 2026-05-12 — see
 * docs/implementation-notes/outreach-inbound.md): a message whose sender
 * domain is one of OUR OWN outreach domains must never be treated as a
 * genuine signal (e.g. a bounce-of-a-bounce, or a misconfigured
 * challenge-response reply).
 *
 * When `ownDomains` is configured, checked directly against it — no
 * recipient header involved at all. RK9-195 verifier H3 (a regression from
 * the M2 fix below): an earlier version proxied "from our own domain" as
 * "sender domain matches ANY `to`+`cc` recipient domain", which broke on a
 * prospect who reply-alls and CCs a colleague AT THEIR OWN COMPANY — the
 * sender and that Cc share a domain that has nothing to do with us, but the
 * proxy matched anyway and silently dropped a genuine reply/opt-out.
 *
 * Fallback when `ownDomains` is unconfigured: the original `to`-only proxy
 * (Postfix only routes a message to us because `to` names our domain, so
 * same-domain-both-sides on `to` alone is still a reasonable loop signal) —
 * deliberately NOT extended to `cc` for the same reason above.
 */
export function isSelfLoop(from: string, to: string[], ownDomains: string[]): boolean {
  const fromDomain = addressDomain(from);
  if (!fromDomain) return false;
  if (ownDomains.length > 0) return ownDomains.includes(fromDomain);
  return to.some((addr) => addressDomain(addr) === fromDomain);
}

/**
 * Matches the `mailto:unsub@${domain}` address that outgoing mail advertised
 * in `List-Unsubscribe` before RK9-272 (new mail has the HTTPS link only, but
 * recipients still hold the old messages) — restricted to `ownDomains`
 * (RK9-195 verifier H1: `To`/`Cc` are attacker-controlled header content, not
 * a verified envelope recipient, so matching `unsub@` on ANY domain let a
 * forged header trigger a permanent, global, cross-tenant suppression for an
 * arbitrary address). Fails closed: an unconfigured/empty `ownDomains` never matches.
 */
export function hasUnsubscribeRecipient(recipients: string[], ownDomains: string[]): boolean {
  if (ownDomains.length === 0) return false;
  return recipients.some(
    (addr) => addressLocalPart(addr) === "unsub" && ownDomains.includes(addressDomain(addr)),
  );
}

const MAX_FROM_LINE_CHARS = 1000;
/** For a trimmed value. Two adjacent quantifiers that both take whitespace would backtrack in O(n^2). */
const SOLE_FROM_RE = /^(?:[^<>]*<([^<>()"',;:\s@]+@[a-z0-9.-]+)>|([^<>()"',;:\s@]+@[a-z0-9.-]+))$/i;

/**
 * RK9-272: the author address, or null when the mail does not name exactly one
 * in the plain form. A DKIM signature covers the lowest `From:` header only, so
 * a second one above it would show another author under a valid signature.
 */
export function soleFromAddress(headerLines: ReadonlyArray<{ key: string; line: string }> | undefined): string | null {
  const lines = headerLines?.filter(({ key }) => key.toLowerCase() === "from") ?? [];
  if (lines.length !== 1 || lines[0].line.length > MAX_FROM_LINE_CHARS) return null;
  const { line } = lines[0];
  const match = line.slice(line.indexOf(":") + 1).trim().match(SOLE_FROM_RE);
  return (match?.[1] ?? match?.[2])?.toLowerCase() ?? null;
}

/**
 * RK9-272: did the domain in `From:` sign this mail? Gates the address-based
 * `unsub@` opt-out (no threading header), the one place where a `From:` value
 * drives a permanent, global, cross-tenant suppression of the address it
 * claims. The threaded path has no gate: it takes its target from the
 * Message-ID of a mail that we sent, never from `From:`.
 *
 * DMARC semantics with DKIM only: the signing domain (`verifiedDkimDomain`)
 * equals the author domain, or one is a subdomain of the other. A pass alone
 * proves nothing, because anybody can sign with a domain of their own. SPF is
 * not read: rk9-prod deletes its own SPF result (security audit I-24).
 *
 * Fails closed. The caller must make a rejected request visible to a human.
 */
export function isAuthenticatedSender(mail: { from: string; soleFrom: string | null; dkimDomain: string | null }): boolean {
  const { soleFrom, dkimDomain } = mail;
  if (!soleFrom || !dkimDomain || soleFrom !== mail.from.trim().toLowerCase()) return false;
  const domain = addressDomain(soleFrom);
  return domain === dkimDomain || domain.endsWith(`.${dkimDomain}`) || dkimDomain.endsWith(`.${domain}`);
}

export function isDeliveryStatusNotification(contentType: ClassifyInboundInput["contentType"]): boolean {
  if (contentType.value !== "multipart/report") return false;
  const reportType = (contentType.params["report-type"] ?? contentType.params["report_type"] ?? "").toLowerCase();
  return reportType === "delivery-status";
}

/**
 * Classification order matters. DSN is checked FIRST, ahead of the self-loop
 * guard: a legitimate bounce is `From: mailer-daemon@<our domain>` `To: <our
 * own sender identity>@<our domain>` by construction (Postfix bounces to the
 * envelope sender, which IS an address on our own domain) — same-domain-both-
 * sides there is normal, not a loop. Only once DSN is ruled out does
 * same-domain-both-sides become suspicious (a prospect's address is never on
 * our own domain, so anything else from our own domain is either a
 * misconfiguration or a genuine loop) — checked next, ahead of
 * unsubscribe/OOO, so a would-be loop is never misread as either.
 */
export function classifyInboundOutreachMail(input: ClassifyInboundInput): OutreachInboundKind {
  if (isDeliveryStatusNotification(input.contentType)) return "dsn";
  if (isSelfLoop(input.from, input.to, input.ownDomains)) return "self_loop";
  if (hasUnsubscribeRecipient([...input.to, ...input.cc], input.ownDomains)) return "unsubscribe";
  if (classifyInbound({ from: input.from, headers: input.headers }).automated) return "auto_reply";
  return "reply";
}

/**
 * Mailbox providers and operators whose domain says nothing about the company;
 * their subdomains count too. A second barrier only: the list can never be
 * complete, so `isCompanyOwnDomain` also needs the company's website.
 */
const SHARED_MAILBOX_DOMAINS: readonly string[] = [
  ...OUTREACH_PRIVATE_EMAIL_DOMAINS,
  ...["googlemail.com", "live.com", "msn.com", "yahoo.com", "ymail.com", "me.com", "mac.com", "aol.com"],
  ...["proton.me", "protonmail.com", "pm.me", "gmx.com", "gmx.net", "gmx.de", "mail.com"],
  ...["hotmail.fi", "outlook.fi", "live.fi", "yahoo.fi", "hotmail.se", "live.se", "yahoo.se", "telia.com"],
  ...["luukku.com", "suomi24.fi", "elisanet.fi", "kolumbus.fi", "saunalahti.fi", "netti.fi", "inet.fi", "phnet.fi"],
  ...["welho.com", "dnainternet.net", "surffi.fi", "kotinet.com", "jippii.fi", "sci.fi", "mbnet.fi"],
];

export function isSharedMailboxDomain(domain: string): boolean {
  return SHARED_MAILBOX_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
}

/**
 * RK9-1368: is `domain` known to be the company's own, so that a colleague's
 * address on it speaks for the company? Yes only when the company's website is
 * on exactly that domain and no mailbox provider owns it (a small company's
 * page may be at `kolumbus.fi/firma`).
 */
function isCompanyOwnDomain(domain: string, websiteUrls: readonly unknown[]): boolean {
  if (isSharedMailboxDomain(domain)) return false;
  return websiteUrls.some((url) => {
    if (typeof url !== "string" || !URL.canParse(url)) return false;
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "") === domain;
  });
}

const MAX_SUBJECT_CHARS = 500;
/** `Re:` and its Finnish (VS), Swedish (SV) and German (AW) forms, repeated or mixed with forward prefixes. */
const REPLY_PREFIX_RE = /^(?:re|vs|sv|aw)\s?:\s*(?:(?:re|vs|sv|aw|fw|fwd|vl)\s?:\s*)*/;

function normalizeSubject(subject: string): string {
  return subject.slice(0, MAX_SUBJECT_CHARS).normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Headers that only automatic mail carries; their presence is enough. */
const AUTOMATION_HEADERS: ReadonlySet<string> = new Set([
  "x-autoreply",
  "x-auto-reply",
  "x-autorespond",
  "x-autoresponse",
  "x-autogenerated",
  "x-mail-autoreply",
  "x-vacation",
  "x-auto-response-suppress",
  "x-failed-recipients",
  "list-id",
  "list-unsubscribe",
]);

/**
 * RK9-1368: does ANY header line say that a machine wrote this? Reads the raw
 * lines, because a parsed header map keeps one value of a repeated header (an
 * autoresponder and its gateway may both add `Auto-Submitted`). No lines at
 * all (a header section the parser gave up on) counts as a sign.
 */
export function hasAutomationSign(headerLines: ReadonlyArray<{ key: string; line: string }> | undefined): boolean {
  if (!headerLines || headerLines.length === 0) return true;
  return headerLines.some(({ key, line }) => {
    const name = key.toLowerCase();
    if (AUTOMATION_HEADERS.has(name)) return true;
    const value = line.slice(line.indexOf(":") + 1).trim().toLowerCase();
    if (name === "auto-submitted") return value.split(";")[0].trim() !== "no";
    if (name === "precedence") return /^(?:bulk|list|junk|auto[-_]?reply)/.test(value);
    // The relay does not pass the envelope sender today (master.cf flags=X); the null sender of a DSN if it ever does.
    if (name === "return-path") return value === "<>" || value === "";
    return false;
  });
}

const DKIM_PASS_LINE_RE =
  /^Authentication-Results:\s*[a-zA-Z0-9.-]+;\s*dkim=pass\s+(?:\([^()]*\)\s+)?header\.d=([a-zA-Z0-9.-]+)(?=\s|$)/;

/**
 * RK9-1368: the domain whose DKIM key signed this mail (`d=`), or null.
 *
 * Reads only the FIRST result of the TOPMOST `Authentication-Results` header.
 * OpenDKIM on rk9-prod writes that header, but it copies `header.i` and
 * `header.s` from the signature without quoting, so a signer can write
 * `; dkim=pass header.d=victim.example`, or a whole new header line, after its
 * own result. Nothing a sender controls stands before the first `header.d`,
 * and `d=` itself is the domain whose key was checked. The price: a mail that
 * another domain signed first gives that domain.
 *
 * The header name must have exactly the spelling that OpenDKIM writes
 * (RK9-272). The relay deletes a sender's own header in that spelling only (the
 * `i` flag of a Postfix pcre table turns case-insensitivity OFF), and OpenDKIM
 * writes nothing for unsigned mail, so another spelling on top is a forgery.
 *
 * SPF is not read: the relay deletes its own SPF header (security audit I-24),
 * and `smtp.mailfrom` can be imitated in the same way.
 */
export function verifiedDkimDomain(headerLines: ReadonlyArray<{ key: string; line: string }> | undefined): string | null {
  const topmost = headerLines?.find(({ key }) => key.toLowerCase() === "authentication-results");
  return topmost?.line.match(DKIM_PASS_LINE_RE)?.[1].toLowerCase() ?? null;
}

export interface HumanThreadReplyInput {
  from: string;
  subject: string;
  headers: Record<string, string>;
  contentType: ClassifyInboundInput["contentType"];
  automationSign: boolean;
  dkimDomain: string | null;
}

/**
 * RK9-1368: is this reply the prospect's own answer to the message we sent,
 * strong enough to show that the message arrived although a hard bounce came
 * back? The caller has already threaded it to `sent`, and
 * `classifyInboundOutreachMail` has returned `reply`.
 *
 * It loosens a send gate, so it needs positive evidence and fails closed: when
 * in doubt the reply is still recorded, but the bounce keeps counting.
 *  - no automation sign, and not any `multipart/report` (a read receipt, a DSN
 *    with a broken report type);
 *  - the sender is the prospect: same address, or same domain when the domain
 *    is known to be the company's own (an `info@` alias is answered from a
 *    personal box);
 *  - that domain (or a subdomain of it) signed the mail with DKIM: agent keys
 *    can read the Message-ID and subject of every message, so a bare `From:`
 *    proves nothing;
 *  - the subject is `Re:` plus exactly our subject. Autoresponders and
 *    home-made failure notices write their own ("Automaattinen vastaus: …",
 *    "Undeliverable: …"), and no word list would cover them all.
 */
export function isHumanThreadReply(
  mail: HumanThreadReplyInput,
  /** `recipientEmail`: the address the message was sent to, or null when that is not known. `websiteUrls`: the company's website, as stored. */
  sent: { subject: string; recipientEmail: string | null; websiteUrls: readonly unknown[] },
): boolean {
  if (mail.automationSign || mail.contentType.value === "multipart/report") return false;
  if (classifyInbound({ from: mail.from, headers: mail.headers }).automated) return false;

  const from = mail.from.trim().toLowerCase();
  const recipient = sent.recipientEmail?.trim().toLowerCase() ?? "";
  const recipientDomain = addressDomain(recipient);
  if (!from || !recipientDomain) return false;
  if (from !== recipient && (addressDomain(from) !== recipientDomain || !isCompanyOwnDomain(recipientDomain, sent.websiteUrls))) {
    return false;
  }
  if (mail.dkimDomain !== recipientDomain && !mail.dkimDomain?.endsWith(`.${recipientDomain}`)) return false;

  const subject = normalizeSubject(mail.subject);
  const withoutPrefix = subject.replace(REPLY_PREFIX_RE, "");
  const ourSubject = normalizeSubject(sent.subject).replace(REPLY_PREFIX_RE, "");
  return ourSubject.length > 0 && withoutPrefix !== subject && withoutPrefix === ourSubject;
}

export interface DeliveryStatusFields {
  action: string | null;
  status: string | null;
  diagnosticCode: string | null;
}

/**
 * RFC 3464 `message/delivery-status` fields. `mailparser` doesn't recognize
 * this content-type as an attachment (verified empirically — see
 * `__tests__/outreach-inbound-classify.test.ts`), so it folds straight into
 * the parsed `text` alongside the human-readable explanation; this just
 * regexes the fields back out. Per-recipient fields (`Action`/`Status`) can
 * repeat once per recipient block — the LAST occurrence wins, matching the
 * single-recipient case this system actually sends to.
 */
export function parseDeliveryStatusFields(text: string): DeliveryStatusFields {
  const findLast = (re: RegExp): string | null => {
    let match: string | null = null;
    for (const m of text.matchAll(re)) match = m[1].trim();
    return match;
  };
  return {
    action: findLast(/^Action:\s*(.+)$/gim),
    status: findLast(/^Status:\s*(\S+)/gim),
    diagnosticCode: findLast(/^Diagnostic-Code:\s*(.+)$/gim),
  };
}

const MAX_BOUNCED_RECIPIENTS = 10;
const MAX_ADDRESS_LINE_CHARS = 400;

/**
 * RK9-1440: the addresses that a DSN gives for the mail that bounced: `To:` of the
 * returned mail, and `Original-Recipient` and `Final-Recipient` of the report
 * ("rfc822; info@firma.fi"). The sender of the DSN writes them, so prove an address
 * before you act on it (`dsnAddress`).
 */
export function bouncedRecipients(text: string, rfc822AttachmentText: string | null): string[] {
  const header = (rfc822AttachmentText ?? "").split(/\r?\n\r?\n/, 1)[0].replace(/\r?\n[ \t]+/g, " ");
  const lines = [
    ...header.matchAll(/^To:(.*)$/gim),
    // `^` matches after U+2028 too. Without the limit, a hostile text of these takes minutes (O(n^2)).
    ...text.matchAll(/^(?:Original|Final)-Recipient:[^;\r\n\u2028\u2029]{0,40};(.*)$/gim),
  ].slice(0, MAX_BOUNCED_RECIPIENTS);
  const addresses = lines.flatMap(([, value]) => {
    if (value.length > MAX_ADDRESS_LINE_CHARS) return [];
    const address = (/<([^<>]*)>/.exec(value)?.[1] ?? value).trim();
    return address.includes("@") ? [address] : [];
  });
  return [...new Set(addresses)];
}

/**
 * `failed` with a `5.x.x` status (or no status at all — Postfix's own
 * `failed` DSNs are always terminal) is a hard bounce; `delayed`, or a
 * `failed` carrying a `4.x.x` status, is soft. `delivered`/`relayed`/
 * `expanded` are not bounces.
 */
export function classifyDsnSeverity(fields: DeliveryStatusFields): "bounce_hard" | "bounce_soft" | null {
  const statusClass = fields.status?.trim()?.[0];
  if (statusClass === "5") return "bounce_hard";
  if (statusClass === "4") return "bounce_soft";
  const action = fields.action?.trim().toLowerCase();
  if (action === "failed") return "bounce_hard";
  if (action === "delayed") return "bounce_soft";
  return null;
}

/**
 * The Message-ID of the message a DSN bounced, so it can be matched against
 * `outreach_messages.message_id`. Prefers the embedded original message
 * (the `message/rfc822` attachment) over the DSN's own `References`, since
 * MTAs generally don't thread the bounce notification itself.
 */
export function extractOriginalMessageId(rfc822AttachmentText: string | null, references: string | null): string | null {
  const fromAttachment = rfc822AttachmentText?.match(/^Message-ID:\s*(<[^>]+>)/im)?.[1];
  if (fromAttachment) return fromAttachment;
  const refs = references?.match(/<[^\s<>]+>/g);
  return refs && refs.length > 0 ? refs[refs.length - 1] : null;
}
