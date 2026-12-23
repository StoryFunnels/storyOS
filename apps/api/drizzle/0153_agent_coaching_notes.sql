CREATE TABLE "agent_coaching_notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"agent_record_id" uuid NOT NULL,
	"text" text NOT NULL,
	"source_run_id" uuid,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_coaching_notes" ADD CONSTRAINT "agent_coaching_notes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_coaching_notes" ADD CONSTRAINT "agent_coaching_notes_agent_record_id_records_id_fk" FOREIGN KEY ("agent_record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_coaching_notes" ADD CONSTRAINT "agent_coaching_notes_source_run_id_records_id_fk" FOREIGN KEY ("source_run_id") REFERENCES "public"."records"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_coaching_notes_agent_idx" ON "agent_coaching_notes" USING btree ("agent_record_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_coaching_notes_workspace_idx" ON "agent_coaching_notes" USING btree ("workspace_id");