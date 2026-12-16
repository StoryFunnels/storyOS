ALTER TYPE "public"."access_role" ADD VALUE 'none';--> statement-breakpoint
CREATE TABLE "team_members" (
	"team_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_members_team_id_user_id_pk" PRIMARY KEY("team_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "teams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "access_grants" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "access_grants" ADD COLUMN "team_id" uuid;--> statement-breakpoint
ALTER TABLE "access_grants" ADD COLUMN "overrides_teams" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "invites" ADD COLUMN "teams" jsonb;--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "teams" ADD CONSTRAINT "teams_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "team_members_user_idx" ON "team_members" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "teams_workspace_name_uq" ON "teams" USING btree ("workspace_id",lower("name"));--> statement-breakpoint
ALTER TABLE "access_grants" ADD CONSTRAINT "access_grants_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "access_grants_team_idx" ON "access_grants" USING btree ("workspace_id","team_id");--> statement-breakpoint
CREATE UNIQUE INDEX "access_grants_team_space_uq" ON "access_grants" USING btree ("team_id","space_id") WHERE "access_grants"."team_id" IS NOT NULL AND "access_grants"."space_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "access_grants_team_database_uq" ON "access_grants" USING btree ("team_id","database_id") WHERE "access_grants"."team_id" IS NOT NULL AND "access_grants"."database_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "access_grants" ADD CONSTRAINT "access_grants_subject_xor" CHECK (("access_grants"."user_id" IS NULL) <> ("access_grants"."team_id" IS NULL));--> statement-breakpoint
ALTER TABLE "access_grants" ADD CONSTRAINT "access_grants_team_scope" CHECK ("access_grants"."team_id" IS NULL OR "access_grants"."record_id" IS NULL);--> statement-breakpoint
ALTER TABLE "access_grants" ADD CONSTRAINT "access_grants_exception_personal" CHECK (NOT "access_grants"."overrides_teams" OR "access_grants"."team_id" IS NULL);