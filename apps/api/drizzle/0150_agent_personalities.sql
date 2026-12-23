CREATE TABLE "agent_personalities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"personality" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"avatar" jsonb,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_personalities_agent_uq" UNIQUE("agent_id")
);
--> statement-breakpoint
ALTER TABLE "agent_personalities" ADD CONSTRAINT "agent_personalities_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_personalities" ADD CONSTRAINT "agent_personalities_agent_id_records_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_personalities_workspace_idx" ON "agent_personalities" USING btree ("workspace_id");