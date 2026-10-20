import type { RroDomain } from '@longeny/types';
import type { DraftItem } from './types.js';

/**
 * The care plan line templates the deterministic drafter chooses from.
 *
 * Each template has a stable id (the `item_key`, which Week 11 adherence joins on), the
 * domain it serves, and the item it produces. Wording is plain language and about habits:
 * no diagnosis, no medication, no dose. The set is small on purpose: a clinician reviews
 * every draft and edits freely; this is a starting point, not a protocol.
 *
 * `restore` marks the lines that suit a domain that is controlled but needs rebuilding;
 * a domain in `reverse` or `acute` gets every line for it, one in `restore` only those
 * marked, and one in `optimise` none (the maintenance set below applies instead).
 */
export interface DraftTemplate {
  domain: RroDomain;
  /** Also used for a domain in `restore`. Lines without it are for `reverse`/`acute` only. */
  restore: boolean;
  item: Omit<DraftItem, 'item_key'> & { item_key: string };
}

const SAFE_STOP = 'Stop and tell your care team if you feel unwell.';

export const DRAFT_TEMPLATES: readonly DraftTemplate[] = [
  // ── metabolic ──
  {
    domain: 'metabolic',
    restore: true,
    item: {
      item_key: 'metabolic_limit_refined_sugar',
      label: 'Limit refined sugar',
      category: 'nutrition',
      frequency: 'daily',
      target_count: 1,
      instructions:
        'Swap sweets, sugary drinks and white-flour snacks for whole foods such as fruit, nuts or yoghurt. Tick this off on days you kept to it.',
    },
  },
  {
    domain: 'metabolic',
    restore: false,
    item: {
      item_key: 'metabolic_fibre_first_meals',
      label: 'Start meals with vegetables and protein',
      category: 'nutrition',
      frequency: 'daily',
      target_count: 2,
      instructions:
        'Eat the vegetables and protein on your plate before the starchy food, at two meals a day.',
    },
  },
  {
    domain: 'metabolic',
    restore: true,
    item: {
      item_key: 'metabolic_walk_after_meals',
      label: 'Walk for 10 minutes after a main meal',
      category: 'training',
      frequency: 'daily',
      target_count: 1,
      instructions: `An easy pace is enough. ${SAFE_STOP}`,
    },
  },
  {
    domain: 'metabolic',
    restore: false,
    item: {
      item_key: 'metabolic_fasting_glucose_check',
      label: 'Fasting glucose check',
      category: 'monitoring',
      frequency: 'weekly',
      target_count: 1,
      instructions:
        'Once a week, before eating in the morning, take your glucose reading with the meter your care team agreed with you and note the number.',
    },
  },
  // ── cardiovascular ──
  {
    domain: 'cardiovascular',
    restore: true,
    item: {
      item_key: 'cardiovascular_steady_cardio',
      label: 'Steady cardio session',
      category: 'training',
      frequency: 'weekly',
      target_count: 3,
      instructions: `30 minutes of brisk walking, cycling or swimming at a pace where you can still talk. ${SAFE_STOP}`,
    },
  },
  {
    domain: 'cardiovascular',
    restore: false,
    item: {
      item_key: 'cardiovascular_less_processed_food',
      label: 'Cut back on processed and fried food',
      category: 'nutrition',
      frequency: 'daily',
      target_count: 1,
      instructions:
        'Choose home-cooked meals, and keep packaged snacks, processed meats and fried food for occasional treats.',
    },
  },
  {
    domain: 'cardiovascular',
    restore: false,
    item: {
      item_key: 'cardiovascular_blood_pressure_log',
      label: 'Blood pressure reading',
      category: 'monitoring',
      frequency: 'weekly',
      target_count: 3,
      instructions:
        'Sit quietly for five minutes, then take your reading with your home monitor and note it. Share the notes at your next review.',
    },
  },
  // ── liver ──
  {
    domain: 'liver',
    restore: true,
    item: {
      item_key: 'liver_alcohol_free_days',
      label: 'Alcohol-free day',
      category: 'lifestyle',
      frequency: 'weekly',
      target_count: 5,
      instructions: 'Aim for at least five days a week with no alcohol.',
    },
  },
  {
    domain: 'liver',
    restore: false,
    item: {
      item_key: 'liver_whole_food_meals',
      label: 'Whole-food meal in place of a processed one',
      category: 'nutrition',
      frequency: 'daily',
      target_count: 2,
      instructions: 'Build two meals a day from vegetables, pulses, whole grains and lean protein.',
    },
  },
  // ── gut ──
  {
    domain: 'gut',
    restore: true,
    item: {
      item_key: 'gut_plant_variety',
      label: 'Eat a variety of plant foods',
      category: 'nutrition',
      frequency: 'daily',
      target_count: 5,
      instructions:
        'Try five different vegetables, fruits, pulses, nuts or whole grains over the day.',
    },
  },
  {
    domain: 'gut',
    restore: false,
    item: {
      item_key: 'gut_meal_symptom_note',
      label: 'Note how your digestion felt',
      category: 'monitoring',
      frequency: 'daily',
      target_count: 1,
      instructions:
        'A short note each evening about bloating, bowel habits and what you ate. It helps your care team see patterns.',
    },
  },
  // ── muscle_function ──
  {
    domain: 'muscle_function',
    restore: true,
    item: {
      item_key: 'muscle_function_strength_session',
      label: 'Strength training session',
      category: 'training',
      frequency: 'weekly',
      target_count: 2,
      instructions: `Work the main muscle groups with body weight, bands or light weights, building up slowly. ${SAFE_STOP}`,
    },
  },
  {
    domain: 'muscle_function',
    restore: true,
    item: {
      item_key: 'muscle_function_protein_meals',
      label: 'Include protein at each meal',
      category: 'nutrition',
      frequency: 'daily',
      target_count: 3,
      instructions: 'Eggs, fish, poultry, pulses, dairy or tofu at breakfast, lunch and dinner.',
    },
  },
  {
    domain: 'muscle_function',
    restore: false,
    item: {
      item_key: 'muscle_function_balance_practice',
      label: 'Balance practice',
      category: 'training',
      frequency: 'weekly',
      target_count: 3,
      instructions: `Five minutes of standing on one leg near a support, or slow heel-to-toe walking. ${SAFE_STOP}`,
    },
  },
  // ── brain_mental ──
  {
    domain: 'brain_mental',
    restore: true,
    item: {
      item_key: 'brain_mental_calm_break',
      label: 'Ten-minute calm break',
      category: 'lifestyle',
      frequency: 'daily',
      target_count: 1,
      instructions: 'Slow breathing, a quiet walk or any screen-free pause that helps you unwind.',
    },
  },
  {
    domain: 'brain_mental',
    restore: false,
    item: {
      item_key: 'brain_mental_social_contact',
      label: 'Time with someone you enjoy',
      category: 'lifestyle',
      frequency: 'weekly',
      target_count: 2,
      instructions: 'A call, a visit or a shared activity.',
    },
  },
  // ── sleep_recovery ──
  {
    domain: 'sleep_recovery',
    restore: true,
    item: {
      item_key: 'sleep_recovery_regular_bedtime',
      label: 'Go to bed within the same 30-minute window',
      category: 'lifestyle',
      frequency: 'daily',
      target_count: 1,
      instructions: 'Keep your bedtime and wake time steady, including at weekends.',
    },
  },
  {
    domain: 'sleep_recovery',
    restore: true,
    item: {
      item_key: 'sleep_recovery_screen_free_wind_down',
      label: 'Screen-free hour before bed',
      category: 'lifestyle',
      frequency: 'daily',
      target_count: 1,
      instructions: 'Dim the lights and put phones and laptops away an hour before sleep.',
    },
  },
  {
    domain: 'sleep_recovery',
    restore: false,
    item: {
      item_key: 'sleep_recovery_sleep_note',
      label: 'Note how you slept',
      category: 'monitoring',
      frequency: 'daily',
      target_count: 1,
      instructions:
        'Each morning, note roughly when you fell asleep, woke up and how rested you feel.',
    },
  },
  // ── nutrition_lifestyle ──
  {
    domain: 'nutrition_lifestyle',
    restore: true,
    item: {
      item_key: 'nutrition_lifestyle_balanced_plate',
      label: 'Balanced plate at main meals',
      category: 'nutrition',
      frequency: 'daily',
      target_count: 3,
      instructions:
        'Half vegetables, a quarter protein, a quarter whole grains or starchy vegetables.',
    },
  },
  {
    domain: 'nutrition_lifestyle',
    restore: true,
    item: {
      item_key: 'nutrition_lifestyle_daily_movement',
      label: 'Move through the day',
      category: 'training',
      frequency: 'daily',
      target_count: 1,
      instructions:
        'Aim for regular walking or light activity, and stand up and move every hour or so.',
    },
  },
  {
    domain: 'nutrition_lifestyle',
    restore: false,
    item: {
      item_key: 'nutrition_lifestyle_water',
      label: 'Drink water through the day',
      category: 'nutrition',
      frequency: 'daily',
      target_count: 1,
      instructions: 'Keep water within reach and choose it over sugary drinks.',
    },
  },
];

/** When no domain needs correcting or rebuilding: keep what is working, review on a schedule. */
export const MAINTENANCE_TEMPLATES: readonly Omit<DraftTemplate, 'restore'>[] = [
  {
    domain: 'muscle_function',
    item: {
      item_key: 'muscle_function_maintain_strength_session',
      label: 'Strength training session',
      category: 'training',
      frequency: 'weekly',
      target_count: 2,
      instructions: `Keep a steady strength routine. ${SAFE_STOP}`,
    },
  },
  {
    domain: 'cardiovascular',
    item: {
      item_key: 'cardiovascular_maintain_cardio_session',
      label: 'Cardio session',
      category: 'training',
      frequency: 'weekly',
      target_count: 3,
      instructions: `Brisk walking, cycling or swimming. ${SAFE_STOP}`,
    },
  },
  {
    domain: 'nutrition_lifestyle',
    item: {
      item_key: 'nutrition_lifestyle_maintain_balanced_plate',
      label: 'Balanced plate at main meals',
      category: 'nutrition',
      frequency: 'daily',
      target_count: 3,
      instructions: 'Half vegetables, a quarter protein, a quarter whole grains.',
    },
  },
  {
    domain: 'sleep_recovery',
    item: {
      item_key: 'sleep_recovery_maintain_regular_bedtime',
      label: 'Keep a regular bedtime',
      category: 'lifestyle',
      frequency: 'daily',
      target_count: 1,
      instructions: 'Go to bed and wake at similar times every day.',
    },
  },
];
