-- RK9-1450: what an opt-out needs after somebody has deleted the prospect. The messages go with
-- the prospect, so an old opt-out link or a threaded mail to unsub@ would find nothing.
-- New empty fork table, no backfill: what was deleted before this is gone. A row lives until
-- expires_at (180 days after the last mail). An older server ignores the table.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "outreach_opt_out_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid,
	"unsubscribe_token" text,
	"message_id" text,
	"addresses" text[] NOT NULL,
	"recipient_proven" boolean NOT NULL,
	"sent_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "outreach_opt_out_keys" ADD CONSTRAINT "outreach_opt_out_keys_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
	WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "outreach_opt_out_keys_unsubscribe_token_unique_idx" ON "outreach_opt_out_keys" USING btree ("unsubscribe_token") WHERE "unsubscribe_token" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outreach_opt_out_keys_message_id_idx" ON "outreach_opt_out_keys" USING btree ("message_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outreach_opt_out_keys_expires_at_idx" ON "outreach_opt_out_keys" USING btree ("expires_at");
