CREATE TABLE "seen_events" (
	"source" text,
	"id" text,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seen_events_pkey" PRIMARY KEY("source","id")
);
--> statement-breakpoint
CREATE INDEX "seen_events_seen_at" ON "seen_events" ("seen_at");