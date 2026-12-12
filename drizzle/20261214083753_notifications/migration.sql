CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text,
	"user_nickname" text NOT NULL,
	"user_email" text NOT NULL,
	"app" text NOT NULL,
	"source" text NOT NULL,
	"event" text NOT NULL,
	"object_type" text NOT NULL,
	"object_id" text NOT NULL,
	"object" jsonb NOT NULL,
	"priority" text NOT NULL,
	"title" text NOT NULL,
	"redirect" text NOT NULL,
	"actor_nickname" text,
	"actor_email" text,
	"count" integer DEFAULT 1 NOT NULL,
	"preview" text,
	"origin_refs" text[] DEFAULT '{}'::text[] NOT NULL,
	"actions" jsonb DEFAULT '[]' NOT NULL,
	"last_fact_at" timestamp with time zone NOT NULL,
	"read_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notifications" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_group" ON "notifications" ("user_nickname","app","event","object_type","object_id");--> statement-breakpoint
CREATE INDEX "notifications_list" ON "notifications" ("user_nickname","last_fact_at","id");--> statement-breakpoint
CREATE INDEX "notifications_unread" ON "notifications" ("user_nickname") WHERE "read_at" is null and "archived_at" is null;--> statement-breakpoint
CREATE POLICY "own" ON "notifications" AS PERMISSIVE FOR ALL TO public USING ("notifications"."user_nickname" = current_setting('app.user_nickname', true) or current_setting('app.service', true) = 'on') WITH CHECK ("notifications"."user_nickname" = current_setting('app.user_nickname', true) or current_setting('app.service', true) = 'on');