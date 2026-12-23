CREATE TABLE "record_status_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"field_id" uuid NOT NULL,
	"from_option_id" uuid,
	"to_option_id" uuid,
	"from_label" text,
	"to_label" text,
	"from_category" text,
	"to_category" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" "change_source" DEFAULT 'human' NOT NULL,
	"origin" text DEFAULT 'write' NOT NULL,
	CONSTRAINT "record_status_changes_key_uq" UNIQUE NULLS NOT DISTINCT("record_id","field_id","at","from_option_id","to_option_id"),
	CONSTRAINT "record_status_changes_origin_check" CHECK ("record_status_changes"."origin" IN ('write', 'replay', 'backfill'))
);
--> statement-breakpoint
ALTER TABLE "record_status_changes" ADD CONSTRAINT "record_status_changes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_status_changes" ADD CONSTRAINT "record_status_changes_database_id_databases_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_status_changes" ADD CONSTRAINT "record_status_changes_record_id_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "record_status_changes_db_field_at_idx" ON "record_status_changes" USING btree ("database_id","field_id","at");