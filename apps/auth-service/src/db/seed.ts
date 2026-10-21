import { and, eq } from 'drizzle-orm';
import { config } from '../config/index.js';
import { db } from './index.js';
import { credentials, permissions, role_permissions, roles, user_roles } from './schema.js';
import { testCredentialsAllowed } from './seed-guard.js';

// ─────────────────────────────────────────────────────────────
// Permission definitions
// ─────────────────────────────────────────────────────────────

const permissionDefs = [
  { name: 'users:read', resource: 'users', action: 'read', description: 'View user profiles' },
  { name: 'users:write', resource: 'users', action: 'write', description: 'Update user profiles' },
  {
    name: 'users:delete',
    resource: 'users',
    action: 'delete',
    description: 'Delete user accounts',
  },
  {
    name: 'providers:read',
    resource: 'providers',
    action: 'read',
    description: 'View provider profiles',
  },
  {
    name: 'providers:write',
    resource: 'providers',
    action: 'write',
    description: 'Update provider profiles',
  },
  {
    name: 'providers:verify',
    resource: 'providers',
    action: 'verify',
    description: 'Verify provider credentials',
  },
  { name: 'bookings:read', resource: 'bookings', action: 'read', description: 'View bookings' },
  {
    name: 'bookings:write',
    resource: 'bookings',
    action: 'write',
    description: 'Create and update bookings',
  },
  {
    name: 'bookings:cancel',
    resource: 'bookings',
    action: 'cancel',
    description: 'Cancel bookings',
  },
  {
    name: 'payments:read',
    resource: 'payments',
    action: 'read',
    description: 'View payment information',
  },
  { name: 'payments:write', resource: 'payments', action: 'write', description: 'Create payments' },
  {
    name: 'payments:refund',
    resource: 'payments',
    action: 'refund',
    description: 'Process payment refunds',
  },
  { name: 'documents:read', resource: 'documents', action: 'read', description: 'View documents' },
  {
    name: 'documents:write',
    resource: 'documents',
    action: 'write',
    description: 'Create and update documents',
  },
  {
    name: 'documents:share',
    resource: 'documents',
    action: 'share',
    description: 'Share documents with others',
  },
  {
    name: 'admin:users',
    resource: 'admin',
    action: 'users',
    description: 'Administer user accounts',
  },
  {
    name: 'admin:providers',
    resource: 'admin',
    action: 'providers',
    description: 'Administer provider accounts',
  },
  {
    name: 'admin:analytics',
    resource: 'admin',
    action: 'analytics',
    description: 'View platform analytics',
  },
  {
    name: 'admin:moderation',
    resource: 'admin',
    action: 'moderation',
    description: 'Moderate platform content',
  },
  {
    name: 'admin:settings',
    resource: 'admin',
    action: 'settings',
    description: 'Manage platform settings',
  },
  // ── Multi-profile / family (RRO) ──
  {
    name: 'profiles:read',
    resource: 'profiles',
    action: 'read',
    description: 'View profiles owned by the account',
  },
  {
    name: 'profiles:write',
    resource: 'profiles',
    action: 'write',
    description: 'Create, update and deactivate profiles',
  },
  {
    name: 'consent:grant',
    resource: 'consent',
    action: 'grant',
    description: 'Record caregiver consent on a dependent profile',
  },
  // Intake is the clinical questionnaire the RRO classification is derived from.
  // Separate from `rro:*` because a patient fills it in and a clinician only
  // reads it — the same split the workspace surface needs in Week 8.
  {
    name: 'intake:read',
    resource: 'intake',
    action: 'read',
    description: 'View submitted RRO intake for a profile',
  },
  {
    name: 'intake:write',
    resource: 'intake',
    action: 'write',
    description: 'Submit RRO intake for a profile',
  },
  {
    name: 'rro:read',
    resource: 'rro',
    action: 'read',
    description: 'View RRO state and transition history',
  },
  {
    name: 'rro:write',
    resource: 'rro',
    action: 'write',
    description: 'Record RRO state transitions',
  },
  // Health tracking is its own resource. It was briefly guarded by `users:*`,
  // which reads as "manage user accounts" — a provider needs to see a patient's
  // progress without being able to edit their account.
  {
    name: 'progress:read',
    resource: 'progress',
    action: 'read',
    description: 'View health metrics, habits, goals and check-ins for a profile',
  },
  {
    name: 'progress:write',
    resource: 'progress',
    action: 'write',
    description: 'Record health metrics, habits, goals and check-ins for a profile',
  },
  // ── Care team and care plans (Week 10) ──
  // Permissions are the coarse gate. Which profiles a provider may touch, and
  // whether they are that profile's lead, is the service layer's decision from
  // the membership row — holding care_plan:approve approves nothing by itself.
  {
    name: 'care_team:read',
    resource: 'care_team',
    action: 'read',
    description: 'View the care team of a profile',
  },
  {
    name: 'care_team:manage',
    resource: 'care_team',
    action: 'manage',
    description: 'Add, re-role, transfer lead and remove care team members',
  },
  {
    name: 'care_plan:read',
    resource: 'care_plan',
    action: 'read',
    description: 'View care plans for a profile',
  },
  {
    name: 'care_plan:write',
    resource: 'care_plan',
    action: 'write',
    description: 'Draft care plans and new versions for a profile',
  },
  {
    name: 'care_plan:approve',
    resource: 'care_plan',
    action: 'approve',
    description: "Approve a care plan version (the profile's lead only)",
  },
  // ── Tasks, notes, check-ins, adherence (Week 11) ──
  // Coarse gates again. Who may touch which profile (owner, active team member) and
  // what each may do is decided from the profile and the membership row in the service.
  {
    name: 'care_plan_task:read',
    resource: 'care_plan_task',
    action: 'read',
    description: 'View the tasks of the active care plan for a profile',
  },
  {
    name: 'clinician_note:read',
    resource: 'clinician_note',
    action: 'read',
    description: "Read a patient's clinician notes (care team only)",
  },
  {
    name: 'clinician_note:write',
    resource: 'clinician_note',
    action: 'write',
    description: "Add a clinician note to a patient's record (care team only, append-only)",
  },
  {
    name: 'check_in:read',
    resource: 'check_in',
    action: 'read',
    description: 'View the care plan check-ins of a profile',
  },
  {
    name: 'check_in:write',
    resource: 'check_in',
    action: 'write',
    description: 'Record a care plan check-in for a profile',
  },
  {
    name: 'adherence:read',
    resource: 'adherence',
    action: 'read',
    description: 'View adherence and stored outcomes for a profile',
  },
  // ── Red flags / clinical review (Week 12) ──
  // Coarse gates; who may act on which profile is decided from the membership row. Raising
  // needs an active care team seat, clearing the active lead's seat. The account holder holds
  // none: a flag is a clinician's record.
  {
    name: 'red_flag:read',
    resource: 'red_flag',
    action: 'read',
    description: 'List the red flags of a profile (care team only)',
  },
  {
    name: 'red_flag:raise',
    resource: 'red_flag',
    action: 'raise',
    description: 'Raise a red flag on a profile (active care team members)',
  },
  {
    name: 'red_flag:clear',
    resource: 'red_flag',
    action: 'clear',
    description: 'Clear a red flag on a profile with a note (the active lead only)',
  },
  // ── Outcome review and reassessments (Week 12, V-W12-3) ──
  // Coarse gates; the service narrows them: reading needs an active care team seat (or admin),
  // deciding and closing need the active lead's seat. The account holder holds none.
  {
    name: 'outcome_review:read',
    resource: 'outcome_review',
    action: 'read',
    description: 'Read the outcome review of a profile (care team and admins)',
  },
  {
    name: 'outcome_review:write',
    resource: 'outcome_review',
    action: 'write',
    description: 'Record an outcome review decision on a profile (the active lead only)',
  },
  {
    name: 'reassessment:read',
    resource: 'reassessment',
    action: 'read',
    description: 'List the reassessments queued for a profile (care team and admins)',
  },
  {
    name: 'reassessment:resolve',
    resource: 'reassessment',
    action: 'resolve',
    description: 'Close a queued reassessment (the active lead only)',
  },
  // ── Clinician workspace (Week 12, V-W12-2) ──
  // The aggregated case detail. Coarse gate; the service narrows it to the active care team of
  // the profile. The account holder and admins hold the permission or not, and are refused (403)
  // by the service either way: the case view is the clinicians' record.
  {
    name: 'case:read',
    resource: 'case',
    action: 'read',
    description: "Read a patient's aggregated case detail (active care team members only)",
  },
  // ── RRO Health Map (Week 13, V-W13-5) ──
  // Coarse gates; the service decides the audience. Reading: the account holder (owner view) and
  // the care team (full view); an admin with no seat is refused by the service. Setting a goal:
  // the active lead only, judged from the membership row.
  {
    name: 'health_map:read',
    resource: 'health_map',
    action: 'read',
    description:
      "Read a profile's RRO health map (account holder: plain view; care team: full view)",
  },
  {
    name: 'health_map:write',
    resource: 'health_map',
    action: 'write',
    description: "Set a domain goal on a profile's health map (the active lead only)",
  },
  // ── User dashboard (Week 13, V-W13-1) ──
  // Coarse gate; the service decides: the account holder of the profile only (the care team and
  // admins are refused 403, they have the case detail).
  {
    name: 'dashboard:read',
    resource: 'dashboard',
    action: 'read',
    description: "Read the account holder's dashboard (own profiles only)",
  },
  // ── Outcomes and reporting (Week 13, V-W13-2) ──
  // Coarse gates; the service decides. `reports:read` is a provider's own transitions and adherence
  // reports (an admin holds it too and is refused 403 by the service: no seats, no caseload).
  // `admin_reports:read` is the platform-wide aggregates, admins only.
  {
    name: 'reports:read',
    resource: 'reports',
    action: 'read',
    description: "Read a provider's own transitions and adherence reports (providers only)",
  },
  {
    name: 'admin_reports:read',
    resource: 'admin_reports',
    action: 'read',
    description: 'Read the platform-wide outcome aggregates (admins only, small cells suppressed)',
  },
  // ── Admin console (Week 13, V-W13-3) ──
  // The console cards: summary aggregates, provider verification queue, security audit trail.
  // Admins only (the route also requires the admin or super_admin role).
  {
    name: 'admin_console:read',
    resource: 'admin_console',
    action: 'read',
    description: 'Read the admin console cards (summary, provider queue, audit trail)',
  },
];

const rolePermissionMap: Record<string, string[]> = {
  user: [
    'users:read',
    'users:write',
    'providers:read',
    'bookings:read',
    'bookings:write',
    'bookings:cancel',
    'payments:read',
    'payments:write',
    'documents:read',
    'documents:write',
    'documents:share',
    // The account owner manages their own family profiles and consents on
    // behalf of dependents who have no login of their own.
    'profiles:read',
    'profiles:write',
    'consent:grant',
    'intake:read',
    'intake:write',
    'rro:read',
    'progress:read',
    'progress:write',
    // The account owner reads the team and the approved plan; removing a member
    // needs no permission at all, it is their family member's data.
    'care_team:read',
    'care_plan:read',
    // The account holder reads the tasks and records check-ins for themselves and
    // their dependents. Clinician notes are the team's, so they get none.
    'care_plan_task:read',
    'check_in:read',
    'check_in:write',
    'adherence:read',
    // The account holder reads the plain-language health map of their profiles.
    'health_map:read',
    // The account holder's home screen and profile switcher.
    'dashboard:read',
  ],
  provider: [
    'users:read',
    'providers:read',
    'providers:write',
    'bookings:read',
    'bookings:write',
    'bookings:cancel',
    'payments:read',
    'documents:read',
    'documents:write',
    'documents:share',
    // A provider reads the profiles assigned to them; which those are is the
    // service layer's decision. No profile writes, no consent authority.
    'profiles:read',
    // A clinician reads a patient's intake; the patient submits it.
    'intake:read',
    'rro:read',
    'rro:write',
    // A provider reads a patient's progress; only the patient records it.
    'progress:read',
    // Seeded broadly, narrowed in the service: manage and approve need the
    // is_lead membership row on that profile, write needs a drafting role, and
    // a provider with no membership reaches nothing.
    'care_team:read',
    'care_team:manage',
    'care_plan:read',
    'care_plan:write',
    'care_plan:approve',
    // Narrowed in the service to the active members of the profile's care team.
    'care_plan_task:read',
    'clinician_note:read',
    'clinician_note:write',
    'check_in:read',
    'check_in:write',
    'adherence:read',
    // Narrowed in the service: raise needs an active seat, clear needs the lead's seat.
    'red_flag:read',
    'red_flag:raise',
    'red_flag:clear',
    // Narrowed in the service: reading needs an active seat, deciding and closing the lead's.
    'outcome_review:read',
    'outcome_review:write',
    'reassessment:read',
    'reassessment:resolve',
    // Narrowed in the service to the active members of the profile's care team.
    'case:read',
    // Narrowed in the service: reading needs an active seat, setting a goal the lead's.
    'health_map:read',
    'health_map:write',
    // A provider's own caseload reports; narrowed in the service to the caller's active seats.
    'reports:read',
  ],
  admin: permissionDefs.map((p) => p.name),
  super_admin: permissionDefs.map((p) => p.name),
};

async function upsertRole(name: string, description: string, isSystem: boolean) {
  const [existing] = await db.select().from(roles).where(eq(roles.name, name)).limit(1);
  if (existing) return existing;
  const [created] = await db
    .insert(roles)
    .values({ name, description, is_system: isSystem })
    .returning();
  return created;
}

async function upsertPermission(perm: (typeof permissionDefs)[0]) {
  const [existing] = await db
    .select()
    .from(permissions)
    .where(eq(permissions.name, perm.name))
    .limit(1);
  if (existing) return existing;
  const [created] = await db.insert(permissions).values(perm).returning();
  return created;
}

/** Published fallbacks. Only ever reachable in development and test — see
 *  seedTestCredentials. */
const DEV_ADMIN_PASSWORD = 'Admin123!@#';
const DEV_SUPER_ADMIN_PASSWORD = 'SuperAdmin123!@#';

/**
 * Roles and permissions are reference data and are seeded everywhere. These two
 * accounts are not: they are active, email-verified, and hold admin and
 * super_admin with a password that is either committed to this repository or
 * supplied by the operator. Seeding them anywhere but a developer machine or a
 * test run hands that environment an administrator whose password is public, so
 * the caller gates this on NODE_ENV.
 */
async function seedTestCredentials(roleMap: Record<string, string>) {
  // Second lock (the caller already checks NODE_ENV): this function can never create the accounts
  // outside development and test, whoever calls it, and never with a published default password.
  if (!testCredentialsAllowed(config.NODE_ENV)) {
    throw new Error(
      `Refusing to seed test credentials: NODE_ENV=${config.NODE_ENV} (they exist only in development and test)`,
    );
  }

  const targets = [
    {
      label: 'admin',
      email: 'admin@longeny.com',
      password: config.SEED_ADMIN_PASSWORD ?? DEV_ADMIN_PASSWORD,
      fromEnv: config.SEED_ADMIN_PASSWORD !== undefined,
      roleId: roleMap.admin,
    },
    {
      label: 'super_admin',
      email: 'superadmin@longeny.com',
      password: config.SEED_SUPER_ADMIN_PASSWORD ?? DEV_SUPER_ADMIN_PASSWORD,
      fromEnv: config.SEED_SUPER_ADMIN_PASSWORD !== undefined,
      roleId: roleMap.super_admin,
    },
  ];

  for (const target of targets) {
    console.log(`Creating test ${target.label} credential...`);

    let [credential] = await db
      .select()
      .from(credentials)
      .where(eq(credentials.email, target.email))
      .limit(1);

    if (!credential) {
      const passwordHash = await Bun.password.hash(target.password, {
        algorithm: 'bcrypt',
        cost: 12,
      });

      [credential] = await db
        .insert(credentials)
        .values({
          email: target.email,
          password_hash: passwordHash,
          status: 'active',
          email_verified: true,
          last_password_change: new Date(),
        })
        .returning();
    }

    const [existingRole] = await db
      .select()
      .from(user_roles)
      .where(
        and(eq(user_roles.credential_id, credential.id), eq(user_roles.role_id, target.roleId)),
      )
      .limit(1);

    if (!existingRole) {
      await db.insert(user_roles).values({
        credential_id: credential.id,
        role_id: target.roleId,
      });
    }

    const source = target.fromEnv
      ? 'environment-supplied password'
      : 'development default password';
    console.log(`  Created ${target.label} credential: ${target.email} (${source})`);
  }
}

async function main() {
  console.log('Seeding auth database...\n');

  // --- Roles ---
  console.log('Creating roles...');
  const userRole = await upsertRole('user', 'Regular platform user/consumer', true);
  const providerRole = await upsertRole('provider', 'Wellness provider or coach', true);
  const adminRole = await upsertRole('admin', 'Platform administrator', true);
  const superAdminRole = await upsertRole(
    'super_admin',
    'Super administrator with full approval authority',
    true,
  );

  const roleMap: Record<string, string> = {
    user: userRole.id,
    provider: providerRole.id,
    admin: adminRole.id,
    super_admin: superAdminRole.id,
  };
  console.log('  Created 4 roles: user, provider, admin, super_admin');

  // --- Permissions ---
  console.log('Creating permissions...');
  const createdPerms = await Promise.all(permissionDefs.map(upsertPermission));
  const permMap = Object.fromEntries(createdPerms.map((p) => [p.name, p.id]));
  console.log(`  Created ${createdPerms.length} permissions`);

  // --- Role-Permission mappings ---
  console.log('Mapping permissions to roles...');
  let mappingCount = 0;
  for (const [roleName, permNames] of Object.entries(rolePermissionMap)) {
    const roleId = roleMap[roleName];
    if (!roleId) continue;
    for (const permName of permNames) {
      const permId = permMap[permName];
      if (!permId) continue;
      const [existing] = await db
        .select()
        .from(role_permissions)
        .where(
          and(eq(role_permissions.role_id, roleId), eq(role_permissions.permission_id, permId)),
        )
        .limit(1);
      if (!existing) {
        await db.insert(role_permissions).values({ role_id: roleId, permission_id: permId });
        mappingCount++;
      }
    }
  }
  console.log(`  Created ${mappingCount} role-permission mappings`);

  if (testCredentialsAllowed(config.NODE_ENV)) {
    await seedTestCredentials(roleMap);
  } else {
    console.log(`Skipping test credentials: NODE_ENV=${config.NODE_ENV}.`);
    console.log(
      '  Administrators for this environment are created by registering and assigning the role.',
    );
  }

  console.log('\nSeed completed successfully!');
}

// The database pool keeps the process alive, so exit explicitly: the deploy hook
// runs this on every release and must be able to tell "finished" from "hung".
main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('Seed failed:', error);
    process.exit(1);
  });
