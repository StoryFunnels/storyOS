CREATE TABLE "time_off_extra_days" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"year" integer NOT NULL,
	"days" real NOT NULL,
	"note" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "time_off_extra_days_valid" CHECK ("time_off_extra_days"."days" <> 0 AND "time_off_extra_days"."days" >= -366 AND "time_off_extra_days"."days" <= 366)
);
--> statement-breakpoint
CREATE TABLE "time_off_leave_types" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "time_off_terms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"country" text,
	"allowance_days" real,
	"working_weekdays" integer[],
	"carry_over" boolean,
	"added_holidays" jsonb,
	"removed_holidays" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "time_off_terms_allowance_valid" CHECK ("time_off_terms"."allowance_days" IS NULL OR ("time_off_terms"."allowance_days" >= 0 AND "time_off_terms"."allowance_days" <= 366))
);
--> statement-breakpoint
CREATE TABLE "time_off_workspace_terms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"country" text,
	"allowance_days" real,
	"working_weekdays" integer[],
	"carry_over" boolean,
	"added_holidays" jsonb,
	"removed_holidays" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "time_off_workspace_terms_allowance_valid" CHECK ("time_off_workspace_terms"."allowance_days" IS NULL OR ("time_off_workspace_terms"."allowance_days" >= 0 AND "time_off_workspace_terms"."allowance_days" <= 366))
);
--> statement-breakpoint
ALTER TABLE "time_off_bookings" DROP CONSTRAINT "time_off_bookings_kind_valid";--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD COLUMN "leave_type_id" uuid;--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD COLUMN "half_day" text;--> statement-breakpoint
ALTER TABLE "time_off_extra_days" ADD CONSTRAINT "time_off_extra_days_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_off_leave_types" ADD CONSTRAINT "time_off_leave_types_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_off_terms" ADD CONSTRAINT "time_off_terms_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_off_workspace_terms" ADD CONSTRAINT "time_off_workspace_terms_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "time_off_extra_days_person_idx" ON "time_off_extra_days" USING btree ("workspace_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "time_off_leave_types_name_uq" ON "time_off_leave_types" USING btree ("workspace_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "time_off_terms_person_uq" ON "time_off_terms" USING btree ("workspace_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "time_off_workspace_terms_uq" ON "time_off_workspace_terms" USING btree ("workspace_id");--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD CONSTRAINT "time_off_bookings_leave_type_id_time_off_leave_types_id_fk" FOREIGN KEY ("leave_type_id") REFERENCES "public"."time_off_leave_types"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD CONSTRAINT "time_off_bookings_leave_type_match_kind" CHECK (("time_off_bookings"."kind" = 'custom') = ("time_off_bookings"."leave_type_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD CONSTRAINT "time_off_bookings_half_day_valid" CHECK ("time_off_bookings"."half_day" IS NULL OR ("time_off_bookings"."half_day" IN ('am', 'pm') AND "time_off_bookings"."kind" <> 'swap' AND "time_off_bookings"."start_date" = "time_off_bookings"."end_date"));--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD CONSTRAINT "time_off_bookings_kind_valid" CHECK ("time_off_bookings"."kind" IN ('vacation', 'swap', 'sick', 'unpaid', 'custom'));