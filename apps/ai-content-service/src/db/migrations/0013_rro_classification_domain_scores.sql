ALTER TABLE "rro_classifications" ADD COLUMN "domain_scores" jsonb;--> statement-breakpoint
ALTER TABLE "rro_classifications" ADD COLUMN "suggested_state" "rro_state_value";--> statement-breakpoint
ALTER TABLE "rro_classifications" ADD COLUMN "config_version" varchar(40);--> statement-breakpoint
ALTER TABLE "rro_classifications" ADD COLUMN "rules_version" varchar(40);