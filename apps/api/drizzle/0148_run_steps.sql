CREATE TABLE "agent_run_steps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"wake_id" uuid NOT NULL,
	"run_id" uuid,
	"seq" integer NOT NULL,
	"claim_nonce" text NOT NULL,
	"client_seq" integer NOT NULL,
	"tool" text NOT NULL,
	"target_kind" text,
	"target_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_wakes" ADD COLUMN "steps_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_wakes" ADD COLUMN "steps_capped" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_run_steps" ADD CONSTRAINT "agent_run_steps_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_run_steps" ADD CONSTRAINT "agent_run_steps_wake_id_agent_wakes_id_fk" FOREIGN KEY ("wake_id") REFERENCES "public"."agent_wakes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_run_steps_wake_seq_uq" ON "agent_run_steps" USING btree ("wake_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_run_steps_once_uq" ON "agent_run_steps" USING btree ("wake_id","claim_nonce","client_seq");--> statement-breakpoint
CREATE INDEX "agent_run_steps_created_idx" ON "agent_run_steps" USING btree ("created_at");