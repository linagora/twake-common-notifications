ALTER TABLE "notifications" ADD COLUMN "action_id" text;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "action_state" text;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "action_code" text;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "action_claim" uuid;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "action_attempts" integer;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "action_next_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "notifications_action_due" ON "notifications" ("action_next_at") WHERE "action_state" = 'pending';