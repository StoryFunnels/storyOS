CREATE TABLE "time_off_bookings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"pairs" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "time_off_bookings_kind_valid" CHECK ("time_off_bookings"."kind" IN ('vacation', 'swap')),
	CONSTRAINT "time_off_bookings_range_valid" CHECK ("time_off_bookings"."end_date" >= "time_off_bookings"."start_date"),
	CONSTRAINT "time_off_bookings_pairs_match_kind" CHECK (("time_off_bookings"."kind" = 'swap') = ("time_off_bookings"."pairs" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD CONSTRAINT "time_off_bookings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "time_off_bookings_workspace_idx" ON "time_off_bookings" USING btree ("workspace_id","start_date");