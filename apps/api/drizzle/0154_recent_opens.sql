CREATE TABLE "recent_opens" (
	"workspace_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recent_opens_workspace_id_user_id_kind_target_id_pk" PRIMARY KEY("workspace_id","user_id","kind","target_id"),
	CONSTRAINT "recent_opens_kind_valid" CHECK ("recent_opens"."kind" IN ('database', 'view', 'document', 'record'))
);
--> statement-breakpoint
ALTER TABLE "recent_opens" ADD CONSTRAINT "recent_opens_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recent_opens_user_recent_idx" ON "recent_opens" USING btree ("workspace_id","user_id","opened_at" DESC NULLS LAST);