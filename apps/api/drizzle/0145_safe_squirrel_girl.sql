ALTER TABLE "time_off_bookings" ADD COLUMN "status" text DEFAULT 'approved' NOT NULL;--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD COLUMN "approver_id" text;--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD COLUMN "requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD COLUMN "decided_by" text;--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD COLUMN "decided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD COLUMN "decision_note" text;--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD COLUMN "request_note" text;--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD COLUMN "reminded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "time_off_terms" ADD COLUMN "approver_id" text;--> statement-breakpoint
CREATE INDEX "time_off_bookings_pending_idx" ON "time_off_bookings" USING btree ("workspace_id") WHERE "time_off_bookings"."status" = 'pending';--> statement-breakpoint
ALTER TABLE "time_off_bookings" ADD CONSTRAINT "time_off_bookings_status_valid" CHECK ("time_off_bookings"."status" IN ('pending', 'approved', 'declined'));