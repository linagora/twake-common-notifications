CREATE TABLE "disabled_members" (
	"org_id" text,
	"user_nickname" text,
	"disabled_at" timestamp with time zone NOT NULL,
	CONSTRAINT "disabled_members_pkey" PRIMARY KEY("org_id","user_nickname")
);
--> statement-breakpoint
CREATE INDEX "disabled_members_person" ON "disabled_members" ("user_nickname");