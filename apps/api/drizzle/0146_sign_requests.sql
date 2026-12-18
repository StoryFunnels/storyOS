CREATE TABLE "sign_request_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"signer_id" uuid,
	"type" text NOT NULL,
	"actor_id" text,
	"source" "change_source",
	"ip" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sign_request_signers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"fields" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"token_version" integer DEFAULT 1 NOT NULL,
	"invited_at" timestamp with time zone,
	"opened_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"signed_at" timestamp with time zone,
	"declined_at" timestamp with time zone,
	"decline_note" text,
	"code_hash" text,
	"code_expires_at" timestamp with time zone,
	"code_sent_at" timestamp with time zone,
	"code_failures" integer DEFAULT 0 NOT NULL,
	"locked_at" timestamp with time zone,
	"last_reminded_at" timestamp with time zone,
	"signature_kind" text,
	"signature_text" text,
	"signature_image_key" text,
	"signed_date" date,
	"agreed" boolean,
	"field_values" jsonb,
	"ip" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sign_signers_status_valid" CHECK ("sign_request_signers"."status" IN ('pending', 'sent', 'opened', 'verified', 'signed', 'declined'))
);
--> statement-breakpoint
CREATE TABLE "sign_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"database_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"in_order" boolean DEFAULT false NOT NULL,
	"message" text,
	"due_date" date,
	"expires_at" timestamp with time zone,
	"terms_kind" text NOT NULL,
	"terms_snapshot" text,
	"terms_hash" text,
	"terms_storage_key" text,
	"terms_attachment_id" uuid,
	"terms_filename" text,
	"terms_pages" integer,
	"on_signed" jsonb,
	"void_reason" text,
	"seal_status" text,
	"sealed_storage_key" text,
	"sealed_hash" text,
	"sealed_size" integer,
	"sealed_filename" text,
	"sealed_attachment_id" uuid,
	"created_by" text,
	"created_source" "change_source",
	"sent_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sign_requests_status_valid" CHECK ("sign_requests"."status" IN ('draft', 'sent', 'partly_signed', 'signed', 'declined', 'expired', 'revoked', 'voided')),
	CONSTRAINT "sign_requests_terms_kind_valid" CHECK ("sign_requests"."terms_kind" IN ('record', 'attachment')),
	CONSTRAINT "sign_requests_seal_status_valid" CHECK ("sign_requests"."seal_status" IS NULL OR "sign_requests"."seal_status" IN ('pending', 'sealing', 'sealed', 'failed')),
	CONSTRAINT "sign_requests_void_reason_valid" CHECK ("sign_requests"."void_reason" IS NULL OR "sign_requests"."void_reason" IN ('terms_changed', 'record_deleted'))
);
--> statement-breakpoint
ALTER TABLE "sign_request_events" ADD CONSTRAINT "sign_request_events_request_id_sign_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."sign_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sign_request_events" ADD CONSTRAINT "sign_request_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sign_request_events" ADD CONSTRAINT "sign_request_events_signer_id_sign_request_signers_id_fk" FOREIGN KEY ("signer_id") REFERENCES "public"."sign_request_signers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sign_request_signers" ADD CONSTRAINT "sign_request_signers_request_id_sign_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."sign_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sign_request_signers" ADD CONSTRAINT "sign_request_signers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sign_requests" ADD CONSTRAINT "sign_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sign_requests" ADD CONSTRAINT "sign_requests_database_id_databases_id_fk" FOREIGN KEY ("database_id") REFERENCES "public"."databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sign_requests" ADD CONSTRAINT "sign_requests_record_id_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sign_events_request_idx" ON "sign_request_events" USING btree ("request_id","created_at");--> statement-breakpoint
CREATE INDEX "sign_events_signer_idx" ON "sign_request_events" USING btree ("signer_id","type","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sign_signers_request_email_uidx" ON "sign_request_signers" USING btree ("request_id","email");--> statement-breakpoint
CREATE INDEX "sign_signers_request_idx" ON "sign_request_signers" USING btree ("request_id","position");--> statement-breakpoint
CREATE INDEX "sign_signers_email_idx" ON "sign_request_signers" USING btree ("workspace_id","email");--> statement-breakpoint
CREATE INDEX "sign_requests_record_idx" ON "sign_requests" USING btree ("record_id","created_at");--> statement-breakpoint
CREATE INDEX "sign_requests_workspace_idx" ON "sign_requests" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "sign_requests_open_idx" ON "sign_requests" USING btree ("workspace_id") WHERE "sign_requests"."status" IN ('sent', 'partly_signed');