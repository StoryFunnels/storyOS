CREATE TYPE "public"."agent_contract_status" AS ENUM('signed', 'superseded');--> statement-breakpoint
CREATE TABLE "agent_contracts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" "agent_contract_status" DEFAULT 'signed' NOT NULL,
	"snapshot" jsonb NOT NULL,
	"snapshot_hash" text NOT NULL,
	"signed_by" text NOT NULL,
	"signed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_contracts_agent_version_uq" UNIQUE("agent_id","version")
);
--> statement-breakpoint
ALTER TABLE "agent_contracts" ADD CONSTRAINT "agent_contracts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_contracts" ADD CONSTRAINT "agent_contracts_agent_id_records_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_contracts_one_signed_uq" ON "agent_contracts" USING btree ("agent_id") WHERE "agent_contracts"."status" = 'signed';--> statement-breakpoint
CREATE INDEX "agent_contracts_workspace_idx" ON "agent_contracts" USING btree ("workspace_id");