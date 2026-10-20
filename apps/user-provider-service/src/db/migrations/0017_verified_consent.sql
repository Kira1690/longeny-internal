CREATE TABLE IF NOT EXISTS "consent_verification" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"requester_user_id" uuid NOT NULL,
	"respondent" varchar(10) NOT NULL,
	"recipient_email" text NOT NULL,
	"jurisdiction" varchar(20) NOT NULL,
	"threshold_age" integer NOT NULL,
	"age_band" varchar(10) NOT NULL,
	"scope" jsonb NOT NULL,
	"status" varchar(10) DEFAULT 'pending' NOT NULL,
	"token_hash" text NOT NULL,
	"revoke_token_hash" text,
	"expires_at" timestamp with time zone NOT NULL,
	"reminders_sent" integer DEFAULT 0 NOT NULL,
	"last_sent_at" timestamp with time zone,
	"resend_count" integer DEFAULT 0 NOT NULL,
	"resent_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"declined_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"expired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consent_verification_respondent_check" CHECK ("consent_verification"."respondent" IN ('subject','guardian')),
	CONSTRAINT "consent_verification_status_check" CHECK ("consent_verification"."status" IN ('pending','verified','expired','declined','revoked')),
	CONSTRAINT "consent_verification_age_band_check" CHECK ("consent_verification"."age_band" IN ('adult','minor','unknown')),
	CONSTRAINT "consent_verification_threshold_check" CHECK ("consent_verification"."threshold_age" BETWEEN 1 AND 100),
	CONSTRAINT "consent_verification_reminders_check" CHECK ("consent_verification"."reminders_sent" BETWEEN 0 AND 10),
	CONSTRAINT "consent_verification_resend_check" CHECK ("consent_verification"."resend_count" BETWEEN 0 AND 1),
	CONSTRAINT "consent_verification_status_coherence_check" CHECK (("consent_verification"."status" = 'pending' AND "consent_verification"."verified_at" IS NULL AND "consent_verification"."declined_at" IS NULL AND "consent_verification"."revoked_at" IS NULL AND "consent_verification"."expired_at" IS NULL AND "consent_verification"."revoke_token_hash" IS NULL)
        OR ("consent_verification"."status" = 'verified' AND "consent_verification"."verified_at" IS NOT NULL AND "consent_verification"."declined_at" IS NULL AND "consent_verification"."revoked_at" IS NULL AND "consent_verification"."expired_at" IS NULL)
        OR ("consent_verification"."status" = 'declined' AND "consent_verification"."declined_at" IS NOT NULL AND "consent_verification"."verified_at" IS NULL AND "consent_verification"."revoked_at" IS NULL AND "consent_verification"."expired_at" IS NULL AND "consent_verification"."revoke_token_hash" IS NULL)
        OR ("consent_verification"."status" = 'expired' AND "consent_verification"."expired_at" IS NOT NULL AND "consent_verification"."verified_at" IS NULL AND "consent_verification"."declined_at" IS NULL AND "consent_verification"."revoked_at" IS NULL AND "consent_verification"."revoke_token_hash" IS NULL)
        OR ("consent_verification"."status" = 'revoked' AND "consent_verification"."verified_at" IS NOT NULL AND "consent_verification"."revoked_at" IS NOT NULL AND "consent_verification"."declined_at" IS NULL AND "consent_verification"."expired_at" IS NULL)),
	CONSTRAINT "consent_verification_resend_coherence_check" CHECK (("consent_verification"."resend_count" = 0 AND "consent_verification"."resent_at" IS NULL) OR ("consent_verification"."resend_count" = 1 AND "consent_verification"."resent_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "consent_verification_audit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"verification_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"action" varchar(20) NOT NULL,
	"actor_kind" varchar(12) NOT NULL,
	"actor_user_id" uuid,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consent_verification_audit_action_check" CHECK ("consent_verification_audit"."action" IN ('requested','reminded','resent','verified','declined','expired','revoked')),
	CONSTRAINT "consent_verification_audit_actor_check" CHECK ("consent_verification_audit"."actor_kind" IN ('requester','respondent','system') AND ("consent_verification_audit"."actor_kind" <> 'requester' OR "consent_verification_audit"."actor_user_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "consent_verification_profile_idx" ON "consent_verification" USING btree ("profile_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "consent_verification_pending_idx" ON "consent_verification" USING btree ("expires_at") WHERE "consent_verification"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "consent_verification_one_open_idx" ON "consent_verification" USING btree ("profile_id") WHERE "consent_verification"."status" IN ('pending','verified');--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "consent_verification_token_idx" ON "consent_verification" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "consent_verification_audit_profile_idx" ON "consent_verification_audit" USING btree ("profile_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "consent_verification_audit_verification_idx" ON "consent_verification_audit" USING btree ("verification_id","created_at");