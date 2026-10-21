import type {
  CaregiverConsentType,
  NotificationChannel,
  ProfileRelation,
  RroDomain,
  RroDomainStatus,
  RroState,
} from '@longeny/types';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  decimal,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  real,
  smallint,
  text,
  time,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

// ─────────────────────────────────────────────────────────────
// Enums — User Module
// ─────────────────────────────────────────────────────────────

export const userStatusEnum = pgEnum('user_status', [
  'active',
  'inactive',
  'suspended',
  'deactivated',
]);
export const genderEnum = pgEnum('gender', ['male', 'female', 'non_binary', 'prefer_not_to_say']);
export const fitnessLevelEnum = pgEnum('fitness_level', [
  'beginner',
  'intermediate',
  'advanced',
  'elite',
]);

// ─────────────────────────────────────────────────────────────
// Enums — Provider Module
// ─────────────────────────────────────────────────────────────

export const providerStatusEnum = pgEnum('provider_status', [
  'pending',
  'verified',
  'suspended',
  'rejected',
  'deactivated',
]);
export const verificationStatusEnum = pgEnum('verification_status', [
  'pending',
  'approved',
  'rejected',
]);
export const programStatusEnum = pgEnum('program_status', [
  'draft',
  'active',
  'paused',
  'archived',
]);
export const productStatusEnum = pgEnum('product_status', [
  'draft',
  'active',
  'out_of_stock',
  'archived',
]);
export const priceTypeEnum = pgEnum('price_type', [
  'one_time',
  'subscription_monthly',
  'subscription_yearly',
  'per_session',
  'free',
]);
export const dayOfWeekEnum = pgEnum('day_of_week', [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
]);

// ─────────────────────────────────────────────────────────────
// Enums — Provider Onboarding Module
// ─────────────────────────────────────────────────────────────

export const onboardingStatusEnum = pgEnum('onboarding_status', [
  'draft',
  'submitted',
  'under_review',
  'approved',
  'rejected',
]);

export const sectionStatusEnum = pgEnum('section_status', [
  'not_started',
  'in_progress',
  'completed',
]);

// ─────────────────────────────────────────────────────────────
// Enums — Marketplace Module
// ─────────────────────────────────────────────────────────────

export const entityTypeEnum = pgEnum('entity_type', ['provider', 'program', 'product']);
export const listingStatusEnum = pgEnum('listing_status', [
  'active',
  'inactive',
  'featured',
  'archived',
]);

// ─────────────────────────────────────────────────────────────
// Enums — Admin Module
// ─────────────────────────────────────────────────────────────

export const adminActionTypeEnum = pgEnum('admin_action_type', [
  'verify_provider',
  'suspend_provider',
  'reactivate_provider',
  'suspend_user',
  'reactivate_user',
  'delete_user',
  'moderate_content',
  'update_settings',
  'export_data',
  'approve_refund',
  'reject_refund',
]);
export const moderationStatusEnum = pgEnum('moderation_status', [
  'pending',
  'approved',
  'rejected',
  'escalated',
]);
export const flagTypeEnum = pgEnum('flag_type', [
  'inappropriate',
  'spam',
  'fake',
  'harmful',
  'copyright',
  'other',
]);
export const flagStatusEnum = pgEnum('flag_status', ['open', 'reviewing', 'resolved', 'dismissed']);

// ─────────────────────────────────────────────────────────────
// Enums — Progress Module
// ─────────────────────────────────────────────────────────────

export const metricTypeEnum = pgEnum('metric_type', [
  'weight',
  'steps',
  'sleep_hours',
  'water_oz',
  'calories',
  'mood',
  'energy',
  'stress',
  'custom',
]);
export const habitFrequencyEnum = pgEnum('habit_frequency', ['DAILY', 'WEEKLY', 'CUSTOM']);
export const reviewTargetTypeEnum = pgEnum('review_target_type', [
  'PROVIDER',
  'PROGRAM',
  'PRODUCT',
]);
export const reviewStatusEnum = pgEnum('review_status', [
  'PENDING',
  'APPROVED',
  'REJECTED',
  'FLAGGED',
]);
export const goalStatusEnum = pgEnum('goal_status', [
  'pending',
  'in_progress',
  'completed',
  'abandoned',
]);
export const reminderCategoryEnum = pgEnum('reminder_category', [
  'habit',
  'goal',
  'wellness',
  'custom',
]);

// ─────────────────────────────────────────────────────────────
// Enums — GDPR Module
// ─────────────────────────────────────────────────────────────

export const erasureStatusEnum = pgEnum('erasure_status', [
  'pending',
  'processing',
  'completed',
  'cancelled',
]);
export const exportTypeEnum = pgEnum('export_type', ['dsar', 'portable']);
export const exportStatusEnum = pgEnum('export_status', [
  'pending',
  'processing',
  'completed',
  'failed',
  'expired',
]);
export const breachSeverityEnum = pgEnum('breach_severity', ['low', 'medium', 'high', 'critical']);
export const remediationStatusEnum = pgEnum('remediation_status', [
  'investigating',
  'contained',
  'remediated',
  'closed',
]);

// ─────────────────────────────────────────────────────────────
// Tables — User Module
// ─────────────────────────────────────────────────────────────

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  auth_id: uuid('auth_id').notNull().unique(),
  email: text('email').notNull().unique(),
  first_name: varchar('first_name', { length: 100 }).notNull(),
  last_name: varchar('last_name', { length: 100 }).notNull(),
  phone_encrypted: text('phone_encrypted'),
  // Keyed HMAC-SHA256 of the phone number — see services/lookup-hash.ts.
  phone_hash: text('phone_hash'),
  avatar_url: text('avatar_url'),
  date_of_birth_encrypted: text('date_of_birth_encrypted'),
  gender: genderEnum('gender'),
  timezone: varchar('timezone', { length: 50 }).default('America/New_York').notNull(),
  status: userStatusEnum('status').default('active').notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const user_profiles = pgTable('user_profiles', {
  id: uuid('id').primaryKey().defaultRandom(),
  user_id: uuid('user_id').notNull().unique(),
  bio: text('bio'),
  address_encrypted: text('address_encrypted'),
  country: varchar('country', { length: 2 }).default('US').notNull(),
  health_goals: jsonb('health_goals').default([]).notNull(),
  dietary_preferences: jsonb('dietary_preferences').default([]).notNull(),
  fitness_level: fitnessLevelEnum('fitness_level'),
  wellness_interests: jsonb('wellness_interests').default([]).notNull(),
  preferred_session_type: varchar('preferred_session_type', { length: 50 }),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const health_profiles = pgTable('health_profiles', {
  id: uuid('id').primaryKey().defaultRandom(),
  user_id: uuid('user_id').notNull().unique(),
  profile_id: uuid('profile_id'), // RRO scoping — null = account owner's self record
  height_cm: decimal('height_cm', { precision: 5, scale: 1 }),
  weight_kg: decimal('weight_kg', { precision: 5, scale: 1 }),
  blood_type: varchar('blood_type', { length: 5 }),
  allergies_encrypted: text('allergies_encrypted'),
  medical_conditions_encrypted: text('medical_conditions_encrypted'),
  medications_encrypted: text('medications_encrypted'),
  emergency_contact_encrypted: text('emergency_contact_encrypted'),
  notes: text('notes'),
  last_checkup_date: date('last_checkup_date'),
  consent_health_sharing: boolean('consent_health_sharing').default(false).notNull(),
  consent_ai_analysis: boolean('consent_ai_analysis').default(false).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const onboarding_state = pgTable(
  'onboarding_state',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Not unique on its own any more: one paying account now holds one intake
    // per subject of care. The account-wide unique made the second profile's
    // first save fail with a constraint violation instead of creating its row.
    user_id: uuid('user_id').notNull(),
    profile_id: uuid('profile_id'), // RRO scoping — null = account owner's self record
    current_step: integer('current_step').default(1).notNull(),
    total_steps: integer('total_steps').default(5).notNull(),
    completed_steps: jsonb('completed_steps').default([]).notNull(),
    step_data: jsonb('step_data').default({}).notNull(),
    is_completed: boolean('is_completed').default(false).notNull(),
    started_at: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    completed_at: timestamp('completed_at', { withTimezone: true }),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('onboarding_state_profile_idx').on(table.profile_id),
    // Postgres treats NULLs as distinct, so this does not constrain rows left
    // unscoped by the backfill. Every write in the onboarding path sets profile_id.
    unique('onboarding_state_user_profile_unique').on(table.user_id, table.profile_id),
  ],
);

export const user_preferences = pgTable('user_preferences', {
  id: uuid('id').primaryKey().defaultRandom(),
  user_id: uuid('user_id').notNull().unique(),
  notification_email: boolean('notification_email').default(false).notNull(),
  notification_sms: boolean('notification_sms').default(false).notNull(),
  notification_push: boolean('notification_push').default(false).notNull(),
  language: varchar('language', { length: 5 }).default('en').notNull(),
  theme: varchar('theme', { length: 10 }).default('light').notNull(),
  newsletter: boolean('newsletter').default(false).notNull(),
  booking_reminders_hours: integer('booking_reminders_hours').default(24).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ─────────────────────────────────────────────────────────────
// Tables — Provider Module
// ─────────────────────────────────────────────────────────────

export const provider_categories = pgTable('provider_categories', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 100 }).notNull().unique(),
  slug: varchar('slug', { length: 100 }).notNull().unique(),
  description: text('description'),
  parent_id: uuid('parent_id'),
  icon_url: text('icon_url'),
  sort_order: integer('sort_order').default(0).notNull(),
  is_active: boolean('is_active').default(true).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const specialties = pgTable('specialties', {
  id: uuid('id').primaryKey().defaultRandom(),
  category_id: uuid('category_id'),
  name: varchar('name', { length: 100 }).notNull().unique(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const providers = pgTable('providers', {
  id: uuid('id').primaryKey().defaultRandom(),
  user_id: uuid('user_id').notNull().unique(),
  business_name: varchar('business_name', { length: 200 }).notNull(),
  display_name: varchar('display_name', { length: 200 }),
  bio: text('bio'),
  specialties: jsonb('specialties').default([]).notNull(),
  credentials: jsonb('credentials').default([]).notNull(),
  years_experience: integer('years_experience'),
  hourly_rate: decimal('hourly_rate', { precision: 8, scale: 2 }),
  currency: varchar('currency', { length: 3 }).default('USD').notNull(),
  location: jsonb('location'),
  service_area_radius_miles: integer('service_area_radius_miles'),
  offers_virtual: boolean('offers_virtual').default(true).notNull(),
  offers_in_person: boolean('offers_in_person').default(false).notNull(),
  status: providerStatusEnum('status').default('pending').notNull(),
  rating_avg: decimal('rating_avg', { precision: 3, scale: 2 }).default('0').notNull(),
  review_count: integer('review_count').default(0).notNull(),
  total_bookings: integer('total_bookings').default(0).notNull(),
  website_url: text('website_url'),
  social_links: jsonb('social_links'),
  cancellation_policy: text('cancellation_policy'),
  cancellation_hours: integer('cancellation_hours').default(24).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const provider_verification = pgTable(
  'provider_verification',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider_id: uuid('provider_id').notNull(),
    document_type: varchar('document_type', { length: 50 }).notNull(),
    document_url: text('document_url').notNull(),
    status: verificationStatusEnum('status').default('pending').notNull(),
    reviewer_id: uuid('reviewer_id'),
    reviewed_at: timestamp('reviewed_at', { withTimezone: true }),
    notes: text('notes'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // M-W13-1: the admin console's provider queue counts a provider's documents by status.
    index('provider_verification_provider_idx').on(table.provider_id, table.status),
  ],
);

export const programs = pgTable('programs', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider_id: uuid('provider_id').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  description: text('description').notNull(),
  short_description: varchar('short_description', { length: 500 }),
  category: varchar('category', { length: 100 }).notNull(),
  subcategory: varchar('subcategory', { length: 100 }),
  duration_weeks: integer('duration_weeks'),
  session_count: integer('session_count'),
  session_duration_minutes: integer('session_duration_minutes').default(60).notNull(),
  price: decimal('price', { precision: 10, scale: 2 }).notNull(),
  price_type: priceTypeEnum('price_type').default('one_time').notNull(),
  max_participants: integer('max_participants'),
  current_participants: integer('current_participants').default(0).notNull(),
  prerequisites: text('prerequisites'),
  what_to_expect: text('what_to_expect'),
  outcomes: jsonb('outcomes'),
  tags: jsonb('tags').default([]).notNull(),
  image_url: text('image_url'),
  is_featured: boolean('is_featured').default(false).notNull(),
  status: programStatusEnum('status').default('draft').notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const products = pgTable('products', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider_id: uuid('provider_id').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  description: text('description').notNull(),
  short_description: varchar('short_description', { length: 500 }),
  category: varchar('category', { length: 100 }).notNull(),
  price: decimal('price', { precision: 10, scale: 2 }).notNull(),
  compare_at_price: decimal('compare_at_price', { precision: 10, scale: 2 }),
  inventory_count: integer('inventory_count').default(0).notNull(),
  sku: varchar('sku', { length: 50 }),
  image_urls: jsonb('image_urls').default([]).notNull(),
  tags: jsonb('tags').default([]).notNull(),
  attributes: jsonb('attributes'),
  is_digital: boolean('is_digital').default(false).notNull(),
  digital_file_url: text('digital_file_url'),
  status: productStatusEnum('status').default('draft').notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const availability_rules = pgTable('availability_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider_id: uuid('provider_id').notNull(),
  day_of_week: dayOfWeekEnum('day_of_week').notNull(),
  start_time: time('start_time').notNull(),
  end_time: time('end_time').notNull(),
  timezone: varchar('timezone', { length: 50 }).default('America/New_York').notNull(),
  slot_duration_minutes: integer('slot_duration_minutes').default(60).notNull(),
  buffer_minutes: integer('buffer_minutes').default(15).notNull(),
  is_active: boolean('is_active').default(true).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const availability_overrides = pgTable('availability_overrides', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider_id: uuid('provider_id').notNull(),
  date: date('date').notNull(),
  start_time: time('start_time'),
  end_time: time('end_time'),
  is_blocked: boolean('is_blocked').default(false).notNull(),
  reason: varchar('reason', { length: 200 }),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ─────────────────────────────────────────────────────────────
// Tables — Provider Onboarding Module
// ─────────────────────────────────────────────────────────────

export const provider_onboarding = pgTable('provider_onboarding', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider_id: uuid('provider_id').notNull().unique(),
  status: onboardingStatusEnum('status').default('draft').notNull(),

  basic_identity: jsonb('basic_identity'),
  basic_identity_status: sectionStatusEnum('basic_identity_status')
    .default('not_started')
    .notNull(),
  professional_credentials: jsonb('professional_credentials'),
  professional_credentials_status: sectionStatusEnum('professional_credentials_status')
    .default('not_started')
    .notNull(),
  license_verification: jsonb('license_verification'),
  license_verification_status: sectionStatusEnum('license_verification_status')
    .default('not_started')
    .notNull(),
  practice_services: jsonb('practice_services'),
  practice_services_status: sectionStatusEnum('practice_services_status')
    .default('not_started')
    .notNull(),
  scheduling_setup: jsonb('scheduling_setup'),
  scheduling_setup_status: sectionStatusEnum('scheduling_setup_status')
    .default('not_started')
    .notNull(),
  marketplace_profile: jsonb('marketplace_profile'),
  marketplace_profile_status: sectionStatusEnum('marketplace_profile_status')
    .default('not_started')
    .notNull(),
  banking_commercial: jsonb('banking_commercial'),
  banking_commercial_status: sectionStatusEnum('banking_commercial_status')
    .default('not_started')
    .notNull(),
  platform_readiness: jsonb('platform_readiness'),
  platform_readiness_status: sectionStatusEnum('platform_readiness_status')
    .default('not_started')
    .notNull(),
  document_capability: jsonb('document_capability'),
  document_capability_status: sectionStatusEnum('document_capability_status')
    .default('not_started')
    .notNull(),
  compliance_consents: jsonb('compliance_consents'),
  compliance_consents_status: sectionStatusEnum('compliance_consents_status')
    .default('not_started')
    .notNull(),
  legal_declarations: jsonb('legal_declarations'),
  legal_declarations_status: sectionStatusEnum('legal_declarations_status')
    .default('not_started')
    .notNull(),
  trust_layer: jsonb('trust_layer'),
  trust_layer_status: sectionStatusEnum('trust_layer_status').default('not_started').notNull(),

  completed_sections: integer('completed_sections').default(0).notNull(),
  total_sections: integer('total_sections').default(12).notNull(),
  submitted_at: timestamp('submitted_at', { withTimezone: true }),
  reviewed_at: timestamp('reviewed_at', { withTimezone: true }),
  reviewer_notes: text('reviewer_notes'),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const provider_admin_checks = pgTable('provider_admin_checks', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider_id: uuid('provider_id').notNull(),
  onboarding_id: uuid('onboarding_id').notNull(),
  check_key: varchar('check_key', { length: 50 }).notNull(),
  is_checked: boolean('is_checked').default(false).notNull(),
  checked_by: uuid('checked_by'),
  checked_at: timestamp('checked_at', { withTimezone: true }),
  notes: text('notes'),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ─────────────────────────────────────────────────────────────
// Tables — Marketplace Module
// ─────────────────────────────────────────────────────────────

export const search_index = pgTable('search_index', {
  id: uuid('id').primaryKey().defaultRandom(),
  entity_type: entityTypeEnum('entity_type').notNull(),
  entity_id: uuid('entity_id').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  description: text('description'),
  category: varchar('category', { length: 100 }),
  subcategory: varchar('subcategory', { length: 100 }),
  tags: jsonb('tags').default([]).notNull(),
  specialties: jsonb('specialties').default([]).notNull(),
  location_city: varchar('location_city', { length: 100 }),
  location_state: varchar('location_state', { length: 50 }),
  location_lat: decimal('location_lat', { precision: 10, scale: 7 }),
  location_lng: decimal('location_lng', { precision: 10, scale: 7 }),
  price_min: decimal('price_min', { precision: 10, scale: 2 }),
  price_max: decimal('price_max', { precision: 10, scale: 2 }),
  rating_avg: decimal('rating_avg', { precision: 3, scale: 2 }).default('0').notNull(),
  review_count: integer('review_count').default(0).notNull(),
  provider_id: uuid('provider_id'),
  provider_name: varchar('provider_name', { length: 200 }),
  provider_verified: boolean('provider_verified').default(false).notNull(),
  offers_virtual: boolean('offers_virtual').default(false).notNull(),
  offers_in_person: boolean('offers_in_person').default(false).notNull(),
  ai_relevance_score: decimal('ai_relevance_score', { precision: 5, scale: 4 }),
  popularity_score: integer('popularity_score').default(0).notNull(),
  image_url: text('image_url'),
  status: listingStatusEnum('status').default('active').notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const featured_listings = pgTable('featured_listings', {
  id: uuid('id').primaryKey().defaultRandom(),
  entity_type: entityTypeEnum('entity_type').notNull(),
  entity_id: uuid('entity_id').notNull(),
  position: integer('position').default(0).notNull(),
  start_date: date('start_date').notNull(),
  end_date: date('end_date').notNull(),
  status: listingStatusEnum('status').default('active').notNull(),
  created_by: uuid('created_by'),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const categories = pgTable('categories', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 100 }).notNull().unique(),
  slug: varchar('slug', { length: 100 }).notNull().unique(),
  description: text('description'),
  parent_id: uuid('parent_id'),
  icon_url: text('icon_url'),
  listing_count: integer('listing_count').default(0).notNull(),
  sort_order: integer('sort_order').default(0).notNull(),
  is_active: boolean('is_active').default(true).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const saved_items = pgTable('saved_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  user_id: uuid('user_id').notNull(),
  entity_type: entityTypeEnum('entity_type').notNull(),
  entity_id: uuid('entity_id').notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ─────────────────────────────────────────────────────────────
// Tables — Admin Module
// ─────────────────────────────────────────────────────────────

export const admin_actions = pgTable(
  'admin_actions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    admin_id: uuid('admin_id').notNull(),
    action_type: adminActionTypeEnum('action_type').notNull(),
    target_type: varchar('target_type', { length: 50 }).notNull(),
    target_id: uuid('target_id').notNull(),
    details: jsonb('details'),
    reason: text('reason'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // M-W13-1: the admin console counts and pages admin actions by date.
    index('admin_actions_created_idx').on(table.created_at),
  ],
);

export const moderation_queue = pgTable('moderation_queue', {
  id: uuid('id').primaryKey().defaultRandom(),
  entity_type: varchar('entity_type', { length: 50 }).notNull(),
  entity_id: uuid('entity_id').notNull(),
  reason: text('reason').notNull(),
  reported_by: uuid('reported_by'),
  auto_flagged: boolean('auto_flagged').default(false).notNull(),
  auto_flag_source: varchar('auto_flag_source', { length: 50 }),
  priority: integer('priority').default(5).notNull(),
  status: moderationStatusEnum('status').default('pending').notNull(),
  assigned_to: uuid('assigned_to'),
  reviewed_by: uuid('reviewed_by'),
  reviewed_at: timestamp('reviewed_at', { withTimezone: true }),
  review_notes: text('review_notes'),
  action_taken: varchar('action_taken', { length: 100 }),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const platform_settings = pgTable('platform_settings', {
  key: varchar('key', { length: 100 }).primaryKey(),
  value: jsonb('value').notNull(),
  category: varchar('category', { length: 50 }).notNull(),
  description: text('description'),
  is_sensitive: boolean('is_sensitive').default(false).notNull(),
  updated_by: uuid('updated_by'),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const analytics_snapshots = pgTable('analytics_snapshots', {
  id: uuid('id').primaryKey().defaultRandom(),
  metric_type: varchar('metric_type', { length: 100 }).notNull(),
  metric_value: decimal('metric_value', { precision: 15, scale: 2 }).notNull(),
  dimensions: jsonb('dimensions'),
  period_start: timestamp('period_start', { withTimezone: true }).notNull(),
  period_end: timestamp('period_end', { withTimezone: true }).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const content_flags = pgTable('content_flags', {
  id: uuid('id').primaryKey().defaultRandom(),
  entity_type: varchar('entity_type', { length: 50 }).notNull(),
  entity_id: uuid('entity_id').notNull(),
  flag_type: flagTypeEnum('flag_type').notNull(),
  description: text('description'),
  reported_by: uuid('reported_by').notNull(),
  evidence_urls: jsonb('evidence_urls'),
  status: flagStatusEnum('status').default('open').notNull(),
  resolved_by: uuid('resolved_by'),
  resolved_at: timestamp('resolved_at', { withTimezone: true }),
  resolution_notes: text('resolution_notes'),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ─────────────────────────────────────────────────────────────
// Tables — Progress Module
// ─────────────────────────────────────────────────────────────

export const progress_entries = pgTable(
  'progress_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id').notNull(),
    profile_id: uuid('profile_id'), // RRO scoping — null = account owner's self record
    type: metricTypeEnum('type').notNull(),
    metric: varchar('metric', { length: 100 }),
    value: real('value').notNull(),
    unit: varchar('unit', { length: 20 }),
    notes: text('notes'),
    date: date('date').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('progress_entries_profile_idx').on(table.profile_id, table.date)],
);

export const habits = pgTable(
  'habits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id').notNull(),
    profile_id: uuid('profile_id'), // RRO scoping — null = account owner's self record
    title: varchar('title', { length: 200 }).notNull(),
    description: text('description'),
    category: varchar('category', { length: 50 }),
    frequency: habitFrequencyEnum('frequency').default('DAILY').notNull(),
    target_count: integer('target_count').default(1).notNull(),
    unit: varchar('unit', { length: 20 }),
    reminder_time: time('reminder_time'),
    is_active: boolean('is_active').default(true).notNull(),
    streak: integer('streak').default(0).notNull(),
    longest_streak: integer('longest_streak').default(0).notNull(),
    total_completions: integer('total_completions').default(0).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('habits_profile_idx').on(table.profile_id)],
);

export const habit_checkins = pgTable(
  'habit_checkins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    habit_id: uuid('habit_id').notNull(),
    user_id: uuid('user_id').notNull(),
    profile_id: uuid('profile_id'), // RRO scoping — null = account owner's self record
    date: date('date').notNull(),
    count: integer('count').default(1).notNull(),
    completed: boolean('completed').default(true).notNull(),
    notes: text('notes'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  // Denormalised from the parent habit so a per-profile, per-day count is one
  // indexed predicate rather than an IN (…) over every habit the profile owns.
  (table) => [index('habit_checkins_profile_idx').on(table.profile_id, table.date)],
);

export const achievements = pgTable('achievements', {
  id: uuid('id').primaryKey().defaultRandom(),
  user_id: uuid('user_id').notNull(),
  type: varchar('type', { length: 100 }).notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  description: text('description'),
  icon: varchar('icon', { length: 50 }),
  earned_at: timestamp('earned_at', { withTimezone: true }).defaultNow().notNull(),
  metadata: jsonb('metadata'),
});

export const reviews = pgTable('reviews', {
  id: uuid('id').primaryKey().defaultRandom(),
  user_id: uuid('user_id').notNull(),
  target_type: reviewTargetTypeEnum('target_type').notNull(),
  target_id: uuid('target_id').notNull(),
  rating: integer('rating').notNull(),
  title: varchar('title', { length: 200 }),
  comment: text('comment'),
  is_verified: boolean('is_verified').default(false).notNull(),
  is_moderated: boolean('is_moderated').default(false).notNull(),
  moderated_by: uuid('moderated_by'),
  moderated_at: timestamp('moderated_at', { withTimezone: true }),
  status: reviewStatusEnum('status').default('PENDING').notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const review_responses = pgTable('review_responses', {
  id: uuid('id').primaryKey().defaultRandom(),
  review_id: uuid('review_id').notNull().unique(),
  provider_id: uuid('provider_id').notNull(),
  response_text: text('response_text').notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const review_helpful_votes = pgTable('review_helpful_votes', {
  id: uuid('id').primaryKey().defaultRandom(),
  review_id: uuid('review_id').notNull(),
  user_id: uuid('user_id').notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ─────────────────────────────────────────────────────────────
// Tables — GDPR Module
// ─────────────────────────────────────────────────────────────

export const gdpr_erasure_requests = pgTable('gdpr_erasure_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  user_id: uuid('user_id').notNull(),
  status: erasureStatusEnum('status').default('pending').notNull(),
  requested_at: timestamp('requested_at', { withTimezone: true }).defaultNow().notNull(),
  grace_period_ends: timestamp('grace_period_ends', { withTimezone: true }).notNull(),
  services_completed: jsonb('services_completed').default({}).notNull(),
  completed_at: timestamp('completed_at', { withTimezone: true }),
  cancelled_at: timestamp('cancelled_at', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  /** V-W14-1: the certificate written when the erasure ran (no personal data in it). */
  certificate_id: uuid('certificate_id'),
  /** subject | admin | system: who made it happen. */
  executed_by: varchar('executed_by', { length: 10 }),
  /** The last failure, so a retry knows where it stopped. Never holds personal data. */
  last_error: text('last_error'),
});

/**
 * Append-only evidence that an erasure ran (V-W14-1). Holds NO personal data: the subject is the
 * SHA-256 of users.id (whoever holds the id can check a certificate; nobody can read the id back),
 * everything else is table names and counts. Written once, by the erasure orchestrator.
 */
export const gdpr_erasure_certificate = pgTable(
  'gdpr_erasure_certificate',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    request_id: uuid('request_id'),
    subject_hash: varchar('subject_hash', { length: 64 }).notNull(),
    executed_by: varchar('executed_by', { length: 10 }).notNull(),
    profile_count: integer('profile_count').notNull(),
    /** service to table to { action, rows, remaining } */
    report: jsonb('report').notNull(),
    registry_digest: varchar('registry_digest', { length: 64 }).notNull(),
    started_at: timestamp('started_at', { withTimezone: true }).notNull(),
    completed_at: timestamp('completed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('gdpr_erasure_certificate_subject_idx').on(table.subject_hash),
    check(
      'gdpr_erasure_certificate_executed_by_check',
      sql`${table.executed_by} IN ('subject','admin','system')`,
    ),
    check('gdpr_erasure_certificate_hash_check', sql`${table.subject_hash} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * The allow-list of the privileged erasure function (migration 0020): which append-only table may
 * be changed, through which column, how. Reference data written by migrations only. The registry
 * test compares it with the registry so a new append-only table cannot be forgotten.
 */
export const gdpr_privileged_target = pgTable(
  'gdpr_privileged_target',
  {
    table_name: varchar('table_name', { length: 63 }).notNull(),
    column_name: varchar('column_name', { length: 63 }).notNull(),
    /** delete | update */
    operation: varchar('operation', { length: 6 }).notNull(),
    /** For update: the columns it may overwrite. */
    settable: jsonb('settable'),
  },
  (table) => [
    uniqueIndex('gdpr_privileged_target_pk').on(
      table.table_name,
      table.column_name,
      table.operation,
    ),
  ],
);

export const data_export_requests = pgTable('data_export_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  user_id: uuid('user_id').notNull(),
  export_type: exportTypeEnum('export_type').notNull(),
  status: exportStatusEnum('status').default('pending').notNull(),
  requested_at: timestamp('requested_at', { withTimezone: true }).defaultNow().notNull(),
  file_url: text('file_url'),
  file_key: text('file_key'),
  expires_at: timestamp('expires_at', { withTimezone: true }),
  completed_at: timestamp('completed_at', { withTimezone: true }),
  downloaded_at: timestamp('downloaded_at', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const data_breach_register = pgTable('data_breach_register', {
  id: uuid('id').primaryKey().defaultRandom(),
  breach_type: varchar('breach_type', { length: 100 }).notNull(),
  severity: breachSeverityEnum('severity').notNull(),
  description: text('description').notNull(),
  detected_at: timestamp('detected_at', { withTimezone: true }).notNull(),
  data_categories_affected: jsonb('data_categories_affected').notNull(),
  estimated_users_affected: integer('estimated_users_affected').default(0).notNull(),
  containment_actions: text('containment_actions'),
  dpa_notified: boolean('dpa_notified').default(false).notNull(),
  dpa_notified_at: timestamp('dpa_notified_at', { withTimezone: true }),
  users_notified: boolean('users_notified').default(false).notNull(),
  users_notified_at: timestamp('users_notified_at', { withTimezone: true }),
  remediation_status: remediationStatusEnum('remediation_status')
    .default('investigating')
    .notNull(),
  resolved_at: timestamp('resolved_at', { withTimezone: true }),
  post_mortem_url: text('post_mortem_url'),
  reported_by: uuid('reported_by'),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ─────────────────────────────────────────────────────────────
// Tables — Goals, Engagement & Misc
// ─────────────────────────────────────────────────────────────

export const goals = pgTable(
  'goals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    user_id: uuid('user_id').notNull(),
    profile_id: uuid('profile_id'), // RRO scoping — null = account owner's self record
    title: varchar('title', { length: 200 }).notNull(),
    description: text('description'),
    target_value: decimal('target_value', { precision: 10, scale: 2 }),
    current_value: decimal('current_value', { precision: 10, scale: 2 }).default('0').notNull(),
    unit: varchar('unit', { length: 50 }),
    category: varchar('category', { length: 100 }),
    status: goalStatusEnum('status').default('pending').notNull(),
    start_date: date('start_date').notNull(),
    target_date: date('target_date'),
    completed_at: timestamp('completed_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('goals_profile_idx').on(table.profile_id)],
);

export const engagement_scores = pgTable('engagement_scores', {
  id: uuid('id').primaryKey().defaultRandom(),
  user_id: uuid('user_id').notNull(),
  score: decimal('score', { precision: 5, scale: 2 }).notNull(),
  login_count: integer('login_count').default(0).notNull(),
  booking_count: integer('booking_count').default(0).notNull(),
  progress_count: integer('progress_count').default(0).notNull(),
  last_active_at: timestamp('last_active_at', { withTimezone: true }).notNull(),
  calculated_at: timestamp('calculated_at', { withTimezone: true }).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const reminders = pgTable('reminders', {
  id: uuid('id').primaryKey().defaultRandom(),
  user_id: uuid('user_id').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  message: text('message'),
  reminder_type: reminderCategoryEnum('reminder_type').notNull(),
  related_id: uuid('related_id'),
  scheduled_at: timestamp('scheduled_at', { withTimezone: true }).notNull(),
  sent_at: timestamp('sent_at', { withTimezone: true }),
  is_active: boolean('is_active').default(true).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const search_history = pgTable('search_history', {
  id: uuid('id').primaryKey().defaultRandom(),
  user_id: uuid('user_id').notNull(),
  query: varchar('query', { length: 500 }).notNull(),
  filters: jsonb('filters').default({}).notNull(),
  results_count: integer('results_count').default(0).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const processed_events = pgTable('processed_events', {
  event_id: uuid('event_id').primaryKey(),
  event_type: varchar('event_type', { length: 100 }).notNull(),
  processed_at: timestamp('processed_at', { withTimezone: true }).defaultNow().notNull(),
});

// ─────────────────────────────────────────────────────────────
// Enums — Multi-Profile / Family (RRO) Module
// ─────────────────────────────────────────────────────────────

export const profileRelationEnum = pgEnum('profile_relation', [
  'self',
  'father',
  'mother',
  'spouse',
  'child',
  'sibling',
  'other',
]);
export const profileStatusEnum = pgEnum('profile_status', ['active', 'inactive']);
// The Postgres type name must not collide with the rro_state TABLE — Postgres
// creates a composite type per table. Values come from the shared taxonomy so a
// state cannot be added to the model without reaching the database.
export const rroStateEnum = pgEnum('rro_state_value', ['intake', 'reverse', 'restore', 'optimise']);
// The eight domains of the domain-level RRO framework and a domain's status.
// Literals for the same reason as the enums above; see the drift guard below.
export const rroDomainEnum = pgEnum('rro_domain', [
  'metabolic',
  'cardiovascular',
  'liver',
  'gut',
  'muscle_function',
  'brain_mental',
  'sleep_recovery',
  'nutrition_lifestyle',
]);
export const rroDomainStatusEnum = pgEnum('rro_domain_status', [
  'reverse',
  'restore',
  'optimise',
  'acute',
  'insufficient_data',
]);
export const consentStatusEnum = pgEnum('caregiver_consent_status', ['granted', 'revoked']);
// What a caregiver may do on the profile's behalf. This was varchar(100) with a
// length-only validator, so any string was stored: 'banana_pudding' returned 201
// and the append-only audit table recorded it immutably. An audit trail that
// faithfully preserves a value nothing can query is worse than no column.
export const caregiverConsentTypeEnum = pgEnum('caregiver_consent_type', [
  'care_coordination',
  'health_data',
  'ai_analysis',
  'notifications',
]);
export const notificationChannelEnum = pgEnum('notification_channel', ['sms', 'email', 'calendar']);
export const notificationStatusEnum = pgEnum('notification_status', ['queued', 'sent', 'failed']);

// ── Taxonomy drift guard ─────────────────────────────────────────────────────
// The values above are literals on purpose: drizzle-kit loads this file through
// a CJS require, and a runtime import from @longeny/types breaks migration
// generation. These assertions fail to compile if a database enum and the
// shared taxonomy ever disagree, which is the drift the literals would
// otherwise allow.
// Checked in both directions: one alone would allow the database to hold a
// value the taxonomy does not know, or the taxonomy to grow one the database
// cannot store.
type MustExtend<Sub extends Super, Super> = Sub;

type _DbStatesInTaxonomy = MustExtend<(typeof rroStateEnum.enumValues)[number], RroState>;
type _TaxonomyStatesInDb = MustExtend<RroState, (typeof rroStateEnum.enumValues)[number]>;

type _DbRelationsInTaxonomy = MustExtend<
  (typeof profileRelationEnum.enumValues)[number],
  ProfileRelation
>;
type _TaxonomyRelationsInDb = MustExtend<
  ProfileRelation,
  (typeof profileRelationEnum.enumValues)[number]
>;

type _DbChannelsInTaxonomy = MustExtend<
  (typeof notificationChannelEnum.enumValues)[number],
  NotificationChannel
>;
type _TaxonomyChannelsInDb = MustExtend<
  NotificationChannel,
  (typeof notificationChannelEnum.enumValues)[number]
>;

type _DbConsentTypesInTaxonomy = MustExtend<
  (typeof caregiverConsentTypeEnum.enumValues)[number],
  CaregiverConsentType
>;
type _TaxonomyConsentTypesInDb = MustExtend<
  CaregiverConsentType,
  (typeof caregiverConsentTypeEnum.enumValues)[number]
>;

type _DbDomainsInTaxonomy = MustExtend<(typeof rroDomainEnum.enumValues)[number], RroDomain>;
type _TaxonomyDomainsInDb = MustExtend<RroDomain, (typeof rroDomainEnum.enumValues)[number]>;

type _DbDomainStatusesInTaxonomy = MustExtend<
  (typeof rroDomainStatusEnum.enumValues)[number],
  RroDomainStatus
>;
type _TaxonomyDomainStatusesInDb = MustExtend<
  RroDomainStatus,
  (typeof rroDomainStatusEnum.enumValues)[number]
>;

// ─────────────────────────────────────────────────────────────
// Tables — Multi-Profile / Family (RRO) Module
//
// One authenticated account (users row) owns many profiles. A profile is the
// SUBJECT of care (self, a parent, a child). Parent profiles have NO login /
// credentials — they receive care indirectly and are reached only via
// notification_targets (SMS / email / calendar). All health data is scoped by
// profile_id; a null profile_id on legacy user-scoped rows means "the account
// owner's own (self) record".
// ─────────────────────────────────────────────────────────────

export const profiles = pgTable(
  'profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Owning authenticated account (users.id — the main/actor user).
    account_user_id: uuid('account_user_id').notNull(),
    relation: profileRelationEnum('relation').notNull(),
    is_self: boolean('is_self').default(false).notNull(),
    first_name: varchar('first_name', { length: 100 }).notNull(),
    last_name: varchar('last_name', { length: 100 }),
    // Parent/dependent contact — no auth account, reached via these + notification_targets.
    email: text('email'),
    phone_encrypted: text('phone_encrypted'),
    // Keyed HMAC-SHA256 of the phone number, never the number itself — see
    // services/lookup-hash.ts. Deterministic so a lookup needs no decryption;
    // keyed so a dump of this column is not a rainbow table away from plaintext.
    phone_hash: text('phone_hash'),
    date_of_birth_encrypted: text('date_of_birth_encrypted'),
    gender: genderEnum('gender'),
    avatar_url: text('avatar_url'),
    notes: text('notes'),
    status: profileStatusEnum('status').default('active').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('profiles_account_idx').on(table.account_user_id),
    index('profiles_account_status_idx').on(table.account_user_id, table.status),
    // V-W13-9 (G114): an account has at most ONE active self profile. Two user-provider
    // instances consuming the same registration event used to create one each. Partial, so a
    // retired (inactive) self profile does not count and a new one may follow it.
    uniqueIndex('profiles_one_active_self_idx')
      .on(table.account_user_id)
      .where(sql`${table.is_self} AND ${table.status} = 'active'`),
  ],
);

export const caregiver_consent = pgTable(
  'caregiver_consent',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    // The account that granted consent on the profile's behalf (users.id).
    account_user_id: uuid('account_user_id').notNull(),
    consent_type: caregiverConsentTypeEnum('consent_type').notNull(),
    status: consentStatusEnum('status').default('granted').notNull(),
    granted_by: uuid('granted_by').notNull(),
    granted_at: timestamp('granted_at', { withTimezone: true }).defaultNow().notNull(),
    revoked_at: timestamp('revoked_at', { withTimezone: true }),
    document_url: text('document_url'),
    notes: text('notes'),
    /**
     * How this consent was established (V-W14-1). Every row written through the caregiver-consent
     * route is the account holder's own word, so the default is `self_attested`; `verified_email`
     * / `guardian_attestation` live on `consent_verification`, and this column names the same
     * vocabulary so both tables can be read together.
     */
    verification_method: varchar('verification_method', { length: 24 })
      .default('self_attested')
      .notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('caregiver_consent_profile_idx').on(table.profile_id),
    index('caregiver_consent_account_idx').on(table.account_user_id),
    check(
      'caregiver_consent_method_check',
      sql`${table.verification_method} IN ('self_attested','verified_email','guardian_attestation','document')`,
    ),
  ],
);

export const caregiver_consent_audit = pgTable(
  'caregiver_consent_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    consent_id: uuid('consent_id').notNull(),
    profile_id: uuid('profile_id').notNull(),
    action: varchar('action', { length: 20 }).notNull(), // 'granted' | 'revoked' | 'updated'
    actor_user_id: uuid('actor_user_id').notNull(),
    metadata: jsonb('metadata'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('caregiver_consent_audit_profile_idx').on(table.profile_id, table.created_at)],
);

export const rro_state = pgTable('rro_state', {
  id: uuid('id').primaryKey().defaultRandom(),
  profile_id: uuid('profile_id').notNull().unique(),
  current_state: rroStateEnum('current_state').default('intake').notNull(),
  goal: text('goal'),
  entered_at: timestamp('entered_at', { withTimezone: true }).defaultNow().notNull(),
  // §8 override: a red flag forces review. §13 gate: the classifier only suggests.
  review_required: boolean('review_required').default(false).notNull(),
  review_reason: text('review_reason'),
  suggested_state: rroStateEnum('suggested_state'),
  suggested_by: varchar('suggested_by', { length: 50 }),
  suggested_at: timestamp('suggested_at', { withTimezone: true }),
  /** ai-content rro_classifications row the suggestion came from; the lead's confirm may cite it. */
  suggested_classification_id: uuid('suggested_classification_id'),
  suggested_rationale: text('suggested_rationale'),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const rro_transition = pgTable(
  'rro_transition',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    from_state: rroStateEnum('from_state'),
    to_state: rroStateEnum('to_state').notNull(),
    reason: text('reason'),
    source: varchar('source', { length: 50 }).default('system').notNull(), // 'clinician' | 'system' | 'patient' | 'admin'; 'ai_classifier' only in history, CHECK rro_transition_no_ai_source refuses new rows
    metadata: jsonb('metadata'),
    /** V-W12-6: the transition review the lead was shown when this stage was confirmed (null before it existed and for non-confirm moves). */
    review_snapshot: jsonb('review_snapshot'),
    /** V-W12-6: true when the lead confirmed a stage the review did not support (clinical judgement, note required). */
    override_of_review: boolean('override_of_review').default(false).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('rro_transition_profile_idx').on(table.profile_id, table.created_at),
    // V-W13-2: the admin report reads moves by date across every profile.
    index('rro_transition_created_idx').on(table.created_at),
    // An override is judged against a review, so the review it was judged against must be kept.
    check(
      'rro_transition_override_has_snapshot',
      sql`NOT ${table.override_of_review} OR ${table.review_snapshot} IS NOT NULL`,
    ),
  ],
);

// Per-domain status for a profile: one row per profile per domain. A domain with
// no evidence has no score and status 'insufficient_data'.
export const rro_domain_state = pgTable(
  'rro_domain_state',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    domain: rroDomainEnum('domain').notNull(),
    score: smallint('score'), // 0-4, null until there is evidence
    status: rroDomainStatusEnum('status').default('insufficient_data').notNull(),
    baseline_status: rroDomainStatusEnum('baseline_status'),
    /** V-W13-5: the score the lead confirmed when the baseline was fixed (null for a baseline set before 0014 with no score on record). */
    baseline_score: smallint('baseline_score'),
    /** V-W13-5: when the baseline was fixed (the confirming transaction). */
    baseline_at: timestamp('baseline_at', { withTimezone: true }),
    /** V-W13-5: the ai-content classification the confirm cited; null when none was cited or the baseline predates 0014. */
    baseline_classification_id: uuid('baseline_classification_id'),
    status_90d: rroDomainStatusEnum('status_90d'),
    goal_status: rroDomainStatusEnum('goal_status'),
    basis: jsonb('basis'),
    set_by: varchar('set_by', { length: 50 }).default('system').notNull(), // same vocabulary as rro_transition.source
    set_at: timestamp('set_at', { withTimezone: true }).defaultNow().notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('rro_domain_state_profile_domain_unique').on(table.profile_id, table.domain),
    index('rro_domain_state_profile_idx').on(table.profile_id),
    check(
      'rro_domain_state_score_range',
      sql`${table.score} IS NULL OR ${table.score} BETWEEN 0 AND 4`,
    ),
  ],
);

export const rro_domain_transition = pgTable(
  'rro_domain_transition',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    domain: rroDomainEnum('domain').notNull(),
    from_status: rroDomainStatusEnum('from_status'),
    to_status: rroDomainStatusEnum('to_status').notNull(),
    from_score: smallint('from_score'),
    to_score: smallint('to_score'),
    reason: text('reason'),
    source: varchar('source', { length: 50 }).default('system').notNull(),
    metadata: jsonb('metadata'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('rro_domain_transition_profile_domain_idx').on(
      table.profile_id,
      table.domain,
      table.created_at,
    ),
  ],
);

/**
 * V-W13-5: the lead's target for one domain, append-only (triggers in migration 0014 refuse
 * UPDATE and DELETE). A change of mind is a new row; the view `profile_domain_goal_current`
 * (latest row per profile and domain) is what the health map reads.
 */
export const profile_domain_goal = pgTable(
  'profile_domain_goal',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    domain: rroDomainEnum('domain').notNull(),
    /** 'restore' | 'optimise' (CHECK): the status the lead wants the domain to reach. */
    target_status: varchar('target_status', { length: 20 }).notNull(),
    note: text('note'),
    /** users.id of the lead who set it. */
    set_by_user_id: uuid('set_by_user_id').notNull(),
    set_at: timestamp('set_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('profile_domain_goal_profile_domain_idx').on(
      table.profile_id,
      table.domain,
      table.set_at,
    ),
    check(
      'profile_domain_goal_target_check',
      sql`${table.target_status} IN ('restore','optimise')`,
    ),
    check(
      'profile_domain_goal_note_check',
      sql`${table.note} IS NULL OR char_length(${table.note}) BETWEEN 1 AND 1000`,
    ),
  ],
);

export const notification_targets = pgTable(
  'notification_targets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    channel: notificationChannelEnum('channel').notNull(),
    destination_encrypted: text('destination_encrypted').notNull(),
    // Keyed HMAC-SHA256 of the destination — see services/lookup-hash.ts.
    destination_hash: text('destination_hash'),
    calendar_id: varchar('calendar_id', { length: 255 }),
    is_verified: boolean('is_verified').default(false).notNull(),
    is_active: boolean('is_active').default(true).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('notification_targets_profile_idx').on(table.profile_id)],
);

export const notification_log = pgTable(
  'notification_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    target_id: uuid('target_id'),
    channel: notificationChannelEnum('channel').notNull(),
    subject: varchar('subject', { length: 255 }),
    body: text('body'),
    status: notificationStatusEnum('status').default('queued').notNull(),
    sent_at: timestamp('sent_at', { withTimezone: true }),
    error: text('error'),
    metadata: jsonb('metadata'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('notification_log_profile_idx').on(table.profile_id, table.created_at),
    // M-W13-1: the admin console counts failed sends of the last 7 days; failures are a small part of the table.
    index('notification_log_failed_idx')
      .on(table.created_at, table.channel)
      .where(sql`${table.status} = 'failed'`),
    // One row per event (V-W13-8): a message that carries metadata.idempotency_key is claimed by
    // inserting its row, so a retry, a replay or a concurrent call cannot send twice.
    uniqueIndex('notification_log_idempotency_idx')
      .on(sql`((${table.metadata}->>'idempotency_key'))`)
      .where(sql`${table.metadata}->>'idempotency_key' IS NOT NULL`),
  ],
);

// ─────────────────────────────────────────────────────────────
// PHI ACCESS LOG
// ─────────────────────────────────────────────────────────────
// Append-only record of who touched whose health data, including denied
// attempts. There is no update or delete path for this table by design: an
// access review is only trustworthy if the rows cannot be edited after the
// fact.
// ─────────────────────────────────────────────────────────────

export const phi_access_log = pgTable(
  'phi_access_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Authenticated account, or 'anonymous' for an unauthenticated attempt.
    actor_id: varchar('actor_id', { length: 64 }).notNull(),
    actor_role: varchar('actor_role', { length: 50 }),
    // Subject of care whose data was touched, when the route names one.
    profile_id: uuid('profile_id'),
    action: varchar('action', { length: 100 }).notNull(),
    resource_type: varchar('resource_type', { length: 50 }),
    resource_id: varchar('resource_id', { length: 64 }),
    purpose: varchar('purpose', { length: 100 }).notNull(),
    method: varchar('method', { length: 10 }).notNull(),
    path: text('path').notNull(),
    status_code: integer('status_code').notNull(),
    success: boolean('success').notNull(),
    duration_ms: integer('duration_ms').notNull(),
    ip: varchar('ip', { length: 64 }),
    user_agent: text('user_agent'),
    correlation_id: varchar('correlation_id', { length: 100 }),
    /**
     * What a read returned, when the route says (V-W12-2: the sections of a case detail). Never
     * holds patient data, only names and counts. Null on every row the audit middleware writes.
     */
    detail: jsonb('detail'),
    occurred_at: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('phi_access_log_profile_idx').on(table.profile_id, table.occurred_at),
    index('phi_access_log_actor_idx').on(table.actor_id, table.occurred_at),
    // Denials are what an access review looks for first.
    index('phi_access_log_denied_idx').on(table.success, table.occurred_at),
    // M-W13-1: the admin console's "admin read" audit type reads the successful admin.* rows by date.
    // Those are a small part of a table that grows with every read; the predicate is the query's own.
    index('phi_access_log_admin_read_idx')
      .on(table.occurred_at)
      .where(sql`${table.success} AND ${table.action} LIKE 'admin.%'`),
  ],
);

// ─────────────────────────────────────────────────────────────
// D7 — weekly check-ins and adherence
//
// Created this week per the plan sheet; the endpoints that write them are
// Week 9. Scoped by profile, like everything else in the care model: a
// check-in is submitted by an account but is about one subject of care.
// ─────────────────────────────────────────────────────────────

export const checkInStatusEnum = pgEnum('check_in_status', ['submitted', 'reviewed']);

export const check_ins = pgTable(
  'check_ins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    /** Account that submitted it — the JWT sub. Kept for audit, never for scoping. */
    submitted_by_auth_id: uuid('submitted_by_auth_id').notNull(),
    /** Monday of the week the check-in covers, so one profile has one row per week. */
    week_starting: timestamp('week_starting', { withTimezone: true }).notNull(),
    /** Free-form answers; the question set is versioned with the care plan. */
    responses: jsonb('responses').default({}).notNull(),
    /** 0–10 self-reported, kept separate because every report trends it. */
    energy_score: integer('energy_score'),
    sleep_score: integer('sleep_score'),
    symptom_score: integer('symptom_score'),
    notes: text('notes'),
    status: checkInStatusEnum('status').default('submitted').notNull(),
    reviewed_by: uuid('reviewed_by'),
    reviewed_at: timestamp('reviewed_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('check_in_profile_week_unique').on(table.profile_id, table.week_starting),
    index('check_in_profile_idx').on(table.profile_id, table.week_starting),
  ],
);

/**
 * One adherence row per profile per week per plan item. Computed, not
 * submitted — a check-in says what happened, this says how much of the plan it
 * covered.
 */
export const adherence = pgTable(
  'adherence',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    care_plan_id: uuid('care_plan_id'),
    week_starting: timestamp('week_starting', { withTimezone: true }).notNull(),
    /** What the plan asked for, and what was actually done. */
    item_key: varchar('item_key', { length: 120 }).notNull(),
    target_count: integer('target_count').notNull(),
    completed_count: integer('completed_count').default(0).notNull(),
    /** 0–100, stored so reports do not recompute it per read. */
    adherence_pct: integer('adherence_pct').default(0).notNull(),
    computed_at: timestamp('computed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('adherence_profile_week_item_unique').on(
      table.profile_id,
      table.week_starting,
      table.item_key,
    ),
    index('adherence_profile_idx').on(table.profile_id, table.week_starting),
  ],
);

// ─────────────────────────────────────────────────────────────
// Week 10 — care team and care plans
//
// A patient is a PROFILE, never an account (D-3): a nutritionist added for the
// father must not see the mother. Role lives on the membership row, not on the
// provider, because the same clinician leads one patient's team and supports
// another's. Every rule the service layer relies on that a database can state
// is stated here as a partial unique index, so the rule survives a second
// caller that forgets it.
// ─────────────────────────────────────────────────────────────

export const careTeamRoleEnum = pgEnum('care_team_role', [
  'lead',
  'doctor',
  'physiotherapist',
  'nutrition',
  'coach',
  'ancillary',
]);
// pending_consent resolves to NO access: adding a member proposes, consent grants.
export const careTeamStatusEnum = pgEnum('care_team_status', [
  'pending_consent',
  'active',
  'removed',
]);
export const careTeamRemovedReasonEnum = pgEnum('care_team_removed_reason', [
  'lead_removed',
  'owner_removed',
  'profile_deactivated',
  'admin_removed',
]);
export const carePlanStatusEnum = pgEnum('care_plan_status', ['draft', 'active', 'archived']);
export const carePlanVersionStatusEnum = pgEnum('care_plan_version_status', [
  'draft',
  'approved',
  'superseded',
]);

export const care_team_member = pgTable(
  'care_team_member',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The patient. A profile, never an account. */
    profile_id: uuid('profile_id').notNull(),
    /** users.id of the clinician. */
    provider_user_id: uuid('provider_user_id').notNull(),
    role: careTeamRoleEnum('role').notNull(),
    is_lead: boolean('is_lead').default(false).notNull(),
    status: careTeamStatusEnum('status').default('pending_consent').notNull(),
    /** caregiver_consent.id for now; a patient-confirmed consent once verified consent ships. */
    consent_id: uuid('consent_id'),
    /**
     * What `consent_id` points at (V-W14-1): `caregiver_consent` (the account holder's own word,
     * every seat confirmed before part 2) or `verified_consent` (a `consent_verification` row the
     * patient, or an attested guardian, gave). Existing seats keep `caregiver_consent`.
     */
    consent_basis: varchar('consent_basis', { length: 20 }).default('caregiver_consent').notNull(),
    /** users.id of the lead or admin who proposed the member. */
    added_by: uuid('added_by').notNull(),
    removed_by: uuid('removed_by'),
    removed_at: timestamp('removed_at', { withTimezone: true }),
    removed_reason: careTeamRemovedReasonEnum('removed_reason'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('care_team_member_profile_status_idx').on(table.profile_id, table.status),
    index('care_team_member_provider_status_idx').on(table.provider_user_id, table.status),
    // Exactly one lead per profile among active rows — the database's rule, not
    // a service's good intentions. A pending or removed lead does not count.
    uniqueIndex('care_team_member_one_lead_idx')
      .on(table.profile_id)
      .where(sql`${table.is_lead} = true AND ${table.status} = 'active'`),
    // A provider holds at most one live seat per patient. Removed rows stay for
    // audit and must not block re-adding the same person later.
    uniqueIndex('care_team_member_live_seat_idx')
      .on(table.profile_id, table.provider_user_id)
      .where(sql`${table.status} <> 'removed'`),
    check(
      'care_team_member_consent_basis_check',
      sql`${table.consent_basis} IN ('caregiver_consent','verified_consent')`,
    ),
  ],
);

/** Append-only: no update or delete path exists for this table by design. */
export const care_team_audit = pgTable(
  'care_team_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    membership_id: uuid('membership_id').notNull(),
    profile_id: uuid('profile_id').notNull(),
    // 'added' | 'consented' | 'role_changed' | 'lead_transferred' | 'removed'
    action: varchar('action', { length: 30 }).notNull(),
    actor_user_id: uuid('actor_user_id').notNull(),
    metadata: jsonb('metadata'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('care_team_audit_profile_idx').on(table.profile_id, table.created_at),
    index('care_team_audit_membership_idx').on(table.membership_id),
  ],
);

export const care_plans = pgTable(
  'care_plans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    status: carePlanStatusEnum('status').default('draft').notNull(),
    current_version: integer('current_version').default(1).notNull(),
    /** users.id of the member who opened the plan. */
    created_by: uuid('created_by').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('care_plans_profile_status_idx').on(table.profile_id, table.status),
    // One active plan per profile. Drafts and archived plans are unconstrained.
    uniqueIndex('care_plans_one_active_idx')
      .on(table.profile_id)
      .where(sql`${table.status} = 'active'`),
  ],
);

/**
 * An approved version is never updated: editing creates version n+1 as a
 * draft, so what the patient was shown on a given date can always be proved.
 */
export const care_plan_versions = pgTable(
  'care_plan_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    care_plan_id: uuid('care_plan_id').notNull(),
    version: integer('version').notNull(),
    status: carePlanVersionStatusEnum('status').default('draft').notNull(),
    title: varchar('title', { length: 200 }).notNull(),
    summary: text('summary'),
    /**
     * Array of { item_key, label, category, frequency, target_count, instructions }.
     * item_key is what adherence.item_key joins on in Week 11.
     */
    items: jsonb('items').default([]).notNull(),
    notes_for_patient: text('notes_for_patient'),
    /**
     * Provenance of an AI-drafted version (P-W11-2): { provider, model, promptVersion,
     * sourceIds, generatedAt, fallbackFrom?, fallbackReason? }. Null for a version a
     * clinician wrote. Care team and admins only; the account holder never sees a draft.
     */
    generation: jsonb('generation'),
    created_by: uuid('created_by').notNull(),
    approved_by: uuid('approved_by'),
    approved_at: timestamp('approved_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('care_plan_versions_plan_version_unique').on(table.care_plan_id, table.version),
    index('care_plan_versions_plan_idx').on(table.care_plan_id, table.status),
  ],
);

// ─────────────────────────────────────────────────────────────
// CARE PLAN TASKS, CLINICIAN NOTES, CHECK-INS, OUTCOMES (Week 11)
// ─────────────────────────────────────────────────────────────
// Framework section 12 steps 7-8 (Intervention, Continuous measurement).
// Like the Week 10 tables these hold plain uuids rather than foreign keys: the
// services own the integrity rules, and every row is kept for audit when a
// profile is deactivated.
// ─────────────────────────────────────────────────────────────

export const carePlanTaskStatusEnum = pgEnum('care_plan_task_status', ['active', 'superseded']);
export const checkInSourceEnum = pgEnum('check_in_source', ['patient', 'caregiver', 'clinician']);

/**
 * One trackable line of an APPROVED care plan version, copied out of the
 * version's `items` jsonb in the same transaction that approves it. The copy is
 * what a check-in refers to: `item_key` is the join, and a task is never
 * edited, only superseded by the next approval, archive or profile deactivation.
 */
export const care_plan_task = pgTable(
  'care_plan_task',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    care_plan_id: uuid('care_plan_id').notNull(),
    plan_version_id: uuid('plan_version_id').notNull(),
    version: integer('version').notNull(),
    item_key: varchar('item_key', { length: 120 }).notNull(),
    label: varchar('label', { length: 200 }).notNull(),
    category: varchar('category', { length: 60 }),
    frequency: varchar('frequency', { length: 20 }).notNull(),
    target_count: integer('target_count').notNull(),
    instructions: text('instructions'),
    status: carePlanTaskStatusEnum('status').default('active').notNull(),
    active_from: timestamp('active_from', { withTimezone: true }).defaultNow().notNull(),
    superseded_at: timestamp('superseded_at', { withTimezone: true }),
  },
  (table) => [
    unique('care_plan_task_plan_version_item_unique').on(
      table.care_plan_id,
      table.version,
      table.item_key,
    ),
    index('care_plan_task_profile_status_idx').on(table.profile_id, table.status),
  ],
);

/** Append-only (trigger in migration 0008): a clinical note is never edited or deleted. */
export const clinician_note = pgTable(
  'clinician_note',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    /** users.id of the author. */
    author_user_id: uuid('author_user_id').notNull(),
    /** The author's care team role at the time of writing. */
    author_role: careTeamRoleEnum('author_role').notNull(),
    body: text('body').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    /** Set when the patient was erased and the profile id replaced by a random token (V-W14-1). Retention runs from created_at. */
    anonymised_at: timestamp('anonymised_at', { withTimezone: true }),
  },
  (table) => [
    index('clinician_note_profile_idx').on(table.profile_id, table.created_at),
    check('clinician_note_body_length', sql`char_length(${table.body}) BETWEEN 1 AND 5000`),
  ],
);

/** Append-only (trigger in migration 0008). One check-in per profile per calendar day. */
export const care_plan_check_in = pgTable(
  'care_plan_check_in',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    care_plan_id: uuid('care_plan_id').notNull(),
    /** users.id of the person who submitted it. */
    checked_in_by_user_id: uuid('checked_in_by_user_id').notNull(),
    check_in_date: date('check_in_date').notNull(),
    /** Array of { item_key, done_count }. */
    entries: jsonb('entries').default([]).notNull(),
    wellbeing_score: smallint('wellbeing_score'),
    note: text('note'),
    /** Derived from who called, never from the request body. */
    source: checkInSourceEnum('source').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('care_plan_check_in_profile_date_unique').on(table.profile_id, table.check_in_date),
    check(
      'care_plan_check_in_wellbeing_range',
      sql`${table.wellbeing_score} IS NULL OR ${table.wellbeing_score} BETWEEN 1 AND 5`,
    ),
    check(
      'care_plan_check_in_note_length',
      sql`${table.note} IS NULL OR char_length(${table.note}) <= 2000`,
    ),
  ],
);

/** One reminder per profile per day, whoever runs the job: the unique key is the claim. */
export const check_in_reminder_log = pgTable(
  'check_in_reminder_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    reminder_date: date('reminder_date').notNull(),
    /** pending while the send is in flight, then sent or failed. */
    notification_status: varchar('notification_status', { length: 20 }).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('check_in_reminder_log_profile_date_unique').on(table.profile_id, table.reminder_date),
  ],
);

/**
 * A measured period for one profile. Computed once and never replaced: the
 * Week 13 outcomes report reads these rows rather than recomputing history.
 */
export const profile_outcome = pgTable(
  'profile_outcome',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    period_start: date('period_start').notNull(),
    period_end: date('period_end').notNull(),
    /** 0-100, null when the period had no tasks to measure. */
    adherence_pct: decimal('adherence_pct', { precision: 5, scale: 2 }),
    check_in_count: integer('check_in_count').notNull(),
    rro_state: rroStateEnum('rro_state').notNull(),
    /** { domain: status } at compute time; empty before any domain classification. */
    domain_statuses: jsonb('domain_statuses').default({}).notNull(),
    plan_version: integer('plan_version'),
    computed_at: timestamp('computed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('profile_outcome_profile_period_unique').on(
      table.profile_id,
      table.period_start,
      table.period_end,
    ),
    index('profile_outcome_profile_idx').on(table.profile_id, table.period_end),
    // V-W13-2: the admin report reads the outcome rows whose period ended in a range.
    index('profile_outcome_period_end_idx').on(table.period_end),
    // M-W13-1: "the newest row of each profile" (admin adherence distribution) as an index-only
    // scan, already in profile order: no heap fetch, no sort. adherence_pct rides in the key
    // because the schema builder cannot declare INCLUDE.
    index('profile_outcome_latest_idx').on(
      table.profile_id,
      table.period_end.desc().nullsFirst(),
      table.computed_at.desc().nullsFirst(),
      table.id,
      table.adherence_pct,
    ),
  ],
);

// ─────────────────────────────────────────────────────────────
// V-W12-5 — profile red flags (framework section 8)
//
// A red flag puts a profile into "clinical review required" until a lead clinician clears
// it. A row is raised once and answered once: the only UPDATE the database accepts is
// open -> cleared (with who, when and why), and DELETE is refused (trigger in migration 0010).
// No foreign key to profiles, like every neighbouring care table: the append-only trigger
// would turn an ON DELETE CASCADE from account erasure into a failed erasure.
// ─────────────────────────────────────────────────────────────

export const profile_red_flags = pgTable(
  'profile_red_flags',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    /** The nine section 8 codes, `acute` (a domain scored 4, classifier only) or `other` (clinician, with a note). */
    flag_key: varchar('flag_key', { length: 60 }).notNull(),
    /** classifier | clinician */
    source: varchar('source', { length: 20 }).notNull(),
    /** JWT sub of the clinician; null for a classifier flag. */
    raised_by_auth_id: uuid('raised_by_auth_id'),
    raised_at: timestamp('raised_at', { withTimezone: true }).defaultNow().notNull(),
    /** What matched (classifier) or why the clinician raised it. */
    note: text('note'),
    /** ai-content rro_classifications.id the flag came from; null for a clinician flag. */
    classification_id: uuid('classification_id'),
    /** open | cleared */
    status: varchar('status', { length: 10 }).default('open').notNull(),
    cleared_by_auth_id: uuid('cleared_by_auth_id'),
    cleared_at: timestamp('cleared_at', { withTimezone: true }),
    clear_note: text('clear_note'),
  },
  (table) => [
    index('profile_red_flags_profile_status_idx').on(table.profile_id, table.status),
    // The same classification never raises the same flag twice (a redelivered request is a no-op).
    uniqueIndex('profile_red_flags_classification_flag_idx')
      .on(table.profile_id, table.classification_id, table.flag_key)
      .where(sql`${table.classification_id} IS NOT NULL`),
    // A newer classification that finds the same flag still open does not stack a second one.
    uniqueIndex('profile_red_flags_open_classifier_idx')
      .on(table.profile_id, table.flag_key)
      .where(sql`${table.status} = 'open' AND ${table.source} = 'classifier'`),
    check(
      'profile_red_flags_key_check',
      sql`${table.flag_key} IN ('very_abnormal_glucose','severe_hypertension','acute_neurological_symptoms','unexplained_weight_loss','gi_bleeding','major_deterioration','severe_depression_or_suicidality','suspected_serious_disease','significant_medication_complication','acute','other')`,
    ),
    check('profile_red_flags_source_check', sql`${table.source} IN ('classifier','clinician')`),
    check('profile_red_flags_status_check', sql`${table.status} IN ('open','cleared')`),
    check(
      'profile_red_flags_cleared_check',
      sql`(${table.status} = 'cleared' AND ${table.cleared_by_auth_id} IS NOT NULL AND ${table.cleared_at} IS NOT NULL AND ${table.clear_note} IS NOT NULL AND char_length(${table.clear_note}) BETWEEN 1 AND 2000) OR (${table.status} = 'open' AND ${table.cleared_by_auth_id} IS NULL AND ${table.cleared_at} IS NULL AND ${table.clear_note} IS NULL)`,
    ),
    check(
      'profile_red_flags_source_fields_check',
      sql`(${table.source} = 'clinician' AND ${table.raised_by_auth_id} IS NOT NULL AND ${table.classification_id} IS NULL) OR (${table.source} = 'classifier' AND ${table.classification_id} IS NOT NULL AND ${table.raised_by_auth_id} IS NULL)`,
    ),
    check(
      'profile_red_flags_note_check',
      sql`(${table.note} IS NULL OR char_length(${table.note}) <= 2000) AND (${table.flag_key} <> 'other' OR (${table.note} IS NOT NULL AND char_length(${table.note}) >= 1))`,
    ),
    // `acute` is the classifier's key; a clinician names a section 8 term or `other`.
    check(
      'profile_red_flags_acute_classifier_check',
      sql`${table.flag_key} <> 'acute' OR ${table.source} = 'classifier'`,
    ),
  ],
);

// ─────────────────────────────────────────────────────────────
// V-W12-3 — outcome review and reassessment trigger (framework section 12 step 9)
//
// No foreign keys to profiles, like every neighbouring care table: the append-only triggers
// would turn an ON DELETE CASCADE from account erasure into a failed erasure.
// ─────────────────────────────────────────────────────────────

/**
 * The lead's decision at a review point. Append-only (trigger in migration 0012): a review is
 * never edited or deleted, a later review supersedes it by being newer. `review_point` freezes
 * what the lead was shown (stage, adherence, open flags, transition outcome) so the decision can
 * be judged later against what was known then.
 */
export const care_outcome_review = pgTable(
  'care_outcome_review',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    /** continue | adjust_plan | step_back_review | discharge_to_optimise_monitoring */
    decision: varchar('decision', { length: 40 }).notNull(),
    note: text('note').notNull(),
    /** users.id of the lead who decided. */
    reviewed_by_user_id: uuid('reviewed_by_user_id').notNull(),
    /** The confirmed stage when the decision was made. */
    rro_state: rroStateEnum('rro_state').notNull(),
    /** care_plans.current_version of the active plan, null when there is none. */
    plan_version: integer('plan_version'),
    /** What the lead was shown. */
    review_point: jsonb('review_point').notNull(),
    /** reassessment_trigger.id this review closed, if the lead named one. */
    resolved_reassessment_id: uuid('resolved_reassessment_id'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    /** Set when the patient was erased and the profile id replaced by a random token (V-W14-1). */
    anonymised_at: timestamp('anonymised_at', { withTimezone: true }),
  },
  (table) => [
    index('care_outcome_review_profile_idx').on(table.profile_id, table.created_at),
    // V-W13-2: the admin report counts decisions by date across every profile.
    index('care_outcome_review_created_idx').on(table.created_at),
    check(
      'care_outcome_review_decision_check',
      sql`${table.decision} IN ('continue','adjust_plan','step_back_review','discharge_to_optimise_monitoring')`,
    ),
    check(
      'care_outcome_review_note_check',
      sql`char_length(btrim(${table.note})) BETWEEN 1 AND 2000`,
    ),
  ],
);

/**
 * A reassessment waiting for the care team (framework section 12 step 9, decision F8): queued at
 * the end of the observation period and on every new report or check-in. At most one is PENDING
 * per profile and reason, so a burst of events does not stack; once it is done a new event queues
 * a new one. The only update the database accepts is pending -> done (trigger in migration 0012).
 */
export const reassessment_trigger = pgTable(
  'reassessment_trigger',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    /** observation_period | new_report | check_in */
    reason: varchar('reason', { length: 30 }).notNull(),
    /** What queued it: the report id, the check-in id, or `period:<ISO start>` for the observation period. */
    source_ref: varchar('source_ref', { length: 120 }).notNull(),
    /** pending | done */
    status: varchar('status', { length: 10 }).default('pending').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    done_at: timestamp('done_at', { withTimezone: true }),
    /** users.id of the lead who closed it. */
    done_by_user_id: uuid('done_by_user_id'),
    done_note: text('done_note'),
    /** care_outcome_review.id that closed it, when the lead did so with a review. */
    resolved_by_review_id: uuid('resolved_by_review_id'),
  },
  (table) => [
    index('reassessment_trigger_profile_idx').on(table.profile_id, table.status, table.created_at),
    // Events arriving while one is pending do not stack.
    uniqueIndex('reassessment_trigger_one_pending_idx')
      .on(table.profile_id, table.reason)
      .where(sql`${table.status} = 'pending'`),
    // One observation-period trigger per profile and period, whatever its status: a scan run
    // again after the lead closed it must not queue the same period a second time.
    uniqueIndex('reassessment_trigger_period_once_idx')
      .on(table.profile_id, table.source_ref)
      .where(sql`${table.reason} = 'observation_period'`),
    check(
      'reassessment_trigger_reason_check',
      sql`${table.reason} IN ('observation_period','new_report','check_in')`,
    ),
    check('reassessment_trigger_status_check', sql`${table.status} IN ('pending','done')`),
    check(
      'reassessment_trigger_done_check',
      sql`(${table.status} = 'pending' AND ${table.done_at} IS NULL AND ${table.done_by_user_id} IS NULL AND ${table.done_note} IS NULL AND ${table.resolved_by_review_id} IS NULL) OR (${table.status} = 'done' AND ${table.done_at} IS NOT NULL AND ${table.done_by_user_id} IS NOT NULL)`,
    ),
    check(
      'reassessment_trigger_note_check',
      sql`${table.done_note} IS NULL OR char_length(${table.done_note}) BETWEEN 1 AND 2000`,
    ),
  ],
);

// ─────────────────────────────────────────────────────────────
// Verified consent by email — part 1 (V-W13-4, CARRY-FORWARD A2)
// ─────────────────────────────────────────────────────────────

/**
 * One request to a person, by email, for their own word that the account holder may manage their
 * care on this platform. Until now consent was self-attested (`caregiver_consent.granted_by` is
 * always the caller); this is the table that records a person answering for themselves.
 *
 *  - `respondent`: who is asked. `subject` is the person the profile describes (an adult
 *    dependent); `guardian` is the person answering for a minor. Decided from the date of birth
 *    and the threshold of the jurisdiction in force WHEN the request was made, and both are
 *    written onto the row: the threshold will change, rows taken under the old rule still have to
 *    make sense.
 *  - The link carries a signed token; only its SHA-256 is stored (`token_hash`). A re-send or a
 *    reminder rotates it (the previous link stops working). `revoke_token_hash` is set when the
 *    person verifies: the confirmation email carries a second link that withdraws consent
 *    without an account.
 *  - `pending` is usable and labelled, but blocks AI analysis and every provider surface.
 *
 * At most one request per profile is `pending` or `verified` (partial unique index); the CHECKs
 * make each status carry exactly its own timestamps.
 */
export const consent_verification = pgTable(
  'consent_verification',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profile_id: uuid('profile_id').notNull(),
    /** users.id of the account holder who asked. */
    requester_user_id: uuid('requester_user_id').notNull(),
    /** subject | guardian */
    respondent: varchar('respondent', { length: 10 }).notNull(),
    /**
     * Where the link goes. Plain, like profiles.email: the address is needed to send. Never logged
     * unmasked. NULL only for a guardian attestation (V-W14-1): nothing was sent.
     */
    recipient_email: text('recipient_email'),
    /** Jurisdiction key in force when the request was made (config), e.g. IN-DPDP. */
    jurisdiction: varchar('jurisdiction', { length: 20 }).notNull(),
    /** The age threshold of that jurisdiction at that moment. */
    threshold_age: integer('threshold_age').notNull(),
    /** adult | minor | unknown: how the date of birth classified the subject. */
    age_band: varchar('age_band', { length: 10 }).notNull(),
    /** What is being consented to (caregiver consent types). */
    scope: jsonb('scope').notNull(),
    status: varchar('status', { length: 10 }).default('pending').notNull(),
    /** NULL only for a guardian attestation (V-W14-1): there is no link to sign. */
    token_hash: text('token_hash'),
    revoke_token_hash: text('revoke_token_hash'),
    /**
     * How the consent was established (V-W14-1): `verified_email` (the person, or their guardian,
     * answered the emailed link) or `guardian_attestation` (the account holder declared that the
     * person can never answer: `attestation_*`). Visible to the care team beside the status.
     */
    verification_method: varchar('verification_method', { length: 24 })
      .default('verified_email')
      .notNull(),
    /** minor_no_email | incapacity | deceased_guardian | other_cannot_respond */
    attestation_category: varchar('attestation_category', { length: 30 }),
    attestation_reason: text('attestation_reason'),
    /** Version key of the declaration wording the account holder accepted (config/consent-wording.ts). */
    attestation_declaration_version: varchar('attestation_declaration_version', { length: 20 }),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    reminders_sent: integer('reminders_sent').default(0).notNull(),
    last_sent_at: timestamp('last_sent_at', { withTimezone: true }),
    resend_count: integer('resend_count').default(0).notNull(),
    resent_at: timestamp('resent_at', { withTimezone: true }),
    verified_at: timestamp('verified_at', { withTimezone: true }),
    declined_at: timestamp('declined_at', { withTimezone: true }),
    revoked_at: timestamp('revoked_at', { withTimezone: true }),
    expired_at: timestamp('expired_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('consent_verification_profile_idx').on(table.profile_id, table.created_at),
    index('consent_verification_pending_idx')
      .on(table.expires_at)
      .where(sql`${table.status} = 'pending'`),
    uniqueIndex('consent_verification_one_open_idx')
      .on(table.profile_id)
      .where(sql`${table.status} IN ('pending','verified')`),
    uniqueIndex('consent_verification_token_idx').on(table.token_hash),
    check(
      'consent_verification_respondent_check',
      sql`${table.respondent} IN ('subject','guardian')`,
    ),
    check(
      'consent_verification_status_check',
      sql`${table.status} IN ('pending','verified','expired','declined','revoked')`,
    ),
    check(
      'consent_verification_age_band_check',
      sql`${table.age_band} IN ('adult','minor','unknown')`,
    ),
    check('consent_verification_threshold_check', sql`${table.threshold_age} BETWEEN 1 AND 100`),
    check(
      'consent_verification_method_check',
      sql`${table.verification_method} IN ('verified_email','guardian_attestation')`,
    ),
    check(
      'consent_verification_method_coherence_check',
      sql`(${table.verification_method} = 'verified_email' AND ${table.token_hash} IS NOT NULL AND ${table.recipient_email} IS NOT NULL AND ${table.attestation_category} IS NULL AND ${table.attestation_reason} IS NULL AND ${table.attestation_declaration_version} IS NULL)
        OR (${table.verification_method} = 'guardian_attestation' AND ${table.status} = 'verified' AND ${table.token_hash} IS NULL AND ${table.revoke_token_hash} IS NULL AND ${table.attestation_category} IN ('minor_no_email','incapacity','deceased_guardian','other_cannot_respond') AND char_length(${table.attestation_reason}) >= 20 AND ${table.attestation_declaration_version} IS NOT NULL)`,
    ),
    check('consent_verification_reminders_check', sql`${table.reminders_sent} BETWEEN 0 AND 10`),
    check('consent_verification_resend_check', sql`${table.resend_count} BETWEEN 0 AND 1`),
    check(
      'consent_verification_status_coherence_check',
      sql`(${table.status} = 'pending' AND ${table.verified_at} IS NULL AND ${table.declined_at} IS NULL AND ${table.revoked_at} IS NULL AND ${table.expired_at} IS NULL AND ${table.revoke_token_hash} IS NULL)
        OR (${table.status} = 'verified' AND ${table.verified_at} IS NOT NULL AND ${table.declined_at} IS NULL AND ${table.revoked_at} IS NULL AND ${table.expired_at} IS NULL)
        OR (${table.status} = 'declined' AND ${table.declined_at} IS NOT NULL AND ${table.verified_at} IS NULL AND ${table.revoked_at} IS NULL AND ${table.expired_at} IS NULL AND ${table.revoke_token_hash} IS NULL)
        OR (${table.status} = 'expired' AND ${table.expired_at} IS NOT NULL AND ${table.verified_at} IS NULL AND ${table.declined_at} IS NULL AND ${table.revoked_at} IS NULL AND ${table.revoke_token_hash} IS NULL)
        OR (${table.status} = 'revoked' AND ${table.verified_at} IS NOT NULL AND ${table.revoked_at} IS NOT NULL AND ${table.declined_at} IS NULL AND ${table.expired_at} IS NULL)`,
    ),
    check(
      'consent_verification_resend_coherence_check',
      sql`(${table.resend_count} = 0 AND ${table.resent_at} IS NULL) OR (${table.resend_count} = 1 AND ${table.resent_at} IS NOT NULL)`,
    ),
  ],
);

/**
 * Append-only (trigger in enforce-append-only.sql): every step of a consent request. `actor_kind`
 * says who: the account holder (`requester`), the person answering through the link (`respondent`,
 * no account, so `actor_user_id` is null) or the scan (`system`). Never holds a token or an address.
 */
export const consent_verification_audit = pgTable(
  'consent_verification_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    verification_id: uuid('verification_id').notNull(),
    profile_id: uuid('profile_id').notNull(),
    /** requested | reminded | resent | verified | declined | expired | revoked */
    action: varchar('action', { length: 20 }).notNull(),
    actor_kind: varchar('actor_kind', { length: 12 }).notNull(),
    actor_user_id: uuid('actor_user_id'),
    metadata: jsonb('metadata'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('consent_verification_audit_profile_idx').on(table.profile_id, table.created_at),
    index('consent_verification_audit_verification_idx').on(
      table.verification_id,
      table.created_at,
    ),
    check(
      'consent_verification_audit_action_check',
      sql`${table.action} IN ('requested','reminded','resent','verified','declined','expired','revoked','attested')`,
    ),
    check(
      'consent_verification_audit_actor_check',
      sql`${table.actor_kind} IN ('requester','respondent','system') AND (${table.actor_kind} <> 'requester' OR ${table.actor_user_id} IS NOT NULL)`,
    ),
  ],
);
