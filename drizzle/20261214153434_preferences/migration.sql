CREATE TABLE "preferences" (
	"user_nickname" text,
	"app" text,
	"event" text,
	"channel" text,
	"enabled" boolean NOT NULL,
	"frequency" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "preferences_pkey" PRIMARY KEY("user_nickname","app","event","channel")
);
--> statement-breakpoint
ALTER TABLE "preferences" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "own" ON "preferences" AS PERMISSIVE FOR ALL TO public USING ("preferences"."user_nickname" = current_setting('app.user_nickname', true) or current_setting('app.service', true) = 'on') WITH CHECK ("preferences"."user_nickname" = current_setting('app.user_nickname', true) or current_setting('app.service', true) = 'on');