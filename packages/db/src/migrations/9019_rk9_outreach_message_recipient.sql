-- RK9-1444: the address that an outreach mail was handed out for. An opt-out link names the
-- message, not the address, and somebody can edit the prospect's address after the mail has left.
-- Additive, no backfill: NULL = handed out before this migration. An older server ignores it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "outreach_messages" ADD COLUMN IF NOT EXISTS "recipient_email" text;
