-- RK9-1288: one row per recipient address whose mailbox was probed with SMTP RCPT TO.
-- GLOBAL (no company_id), like outreach_suppressions: an address is probed once for the whole
-- instance, and the daily limits protect one shared IP. The address is stored as a SHA-256 hash,
-- and the remote server's text is not stored. New empty fork table; no existing table changes.
CREATE TABLE IF NOT EXISTS "outreach_mailbox_probes" (
	"email_hash" text PRIMARY KEY NOT NULL,
	"mx_group" text NOT NULL,
	"outcome" text NOT NULL,
	"stage" text,
	"smtp_code" integer,
	"enhanced_code" text,
	"probed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outreach_mailbox_probes_probed_at_idx" ON "outreach_mailbox_probes" USING btree ("probed_at");
