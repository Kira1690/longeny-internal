import { swagger } from '@elysiajs/swagger';
import { EventPublisher } from '@longeny/events';
import { corsMiddleware, errorHandler, requestContext, requestLogger } from '@longeny/middleware';
import { Elysia } from 'elysia';
import { config, redisUrl } from './config/index.js';

import { AdminService } from './services/admin.service.js';
import { MailerService } from './services/mailer.service.js';
import { MarketplaceService } from './services/marketplace.service.js';
import { OnboardingService } from './services/onboarding.service.js';
import { ParentNotificationService } from './services/parent-notification.service.js';
import { ProfileService } from './services/profile.service.js';
import { ProgressService } from './services/progress.service.js';
import { ProviderService } from './services/provider.service.js';
// Services
import { UserService } from './services/user.service.js';

import { AdminConsoleController } from './controllers/admin-console.controller.js';
import { AdminController } from './controllers/admin.controller.js';
import { CarePlanController } from './controllers/care-plan.controller.js';
import { CareReviewController } from './controllers/care-review.controller.js';
import { CareTeamController } from './controllers/care-team.controller.js';
import { CareTrackingController } from './controllers/care-tracking.controller.js';
import { CaseDetailController } from './controllers/case-detail.controller.js';
import { ConsentVerificationController } from './controllers/consent-verification.controller.js';
import { DashboardController } from './controllers/dashboard.controller.js';
import { GdprController } from './controllers/gdpr.controller.js';
import { HealthMapController } from './controllers/health-map.controller.js';
import { InternalController } from './controllers/internal.controller.js';
import { MarketplaceController } from './controllers/marketplace.controller.js';
import { OnboardingController } from './controllers/onboarding.controller.js';
import { OutcomesReportingController } from './controllers/outcomes-reporting.controller.js';
import { ProfileController } from './controllers/profile.controller.js';
import { ProgressController } from './controllers/progress.controller.js';
import { ProviderController } from './controllers/provider.controller.js';
import { RedFlagController } from './controllers/red-flag.controller.js';
import { RroConfirmController } from './controllers/rro-confirm.controller.js';
import { TransitionReviewController } from './controllers/transition-review.controller.js';
// Controllers
import { UserController } from './controllers/user.controller.js';
import { AdherenceService } from './services/adherence.service.js';
import { AdminConsoleService } from './services/admin-console.service.js';
import { CarePlanTaskService } from './services/care-plan-task.service.js';
import { CarePlanService } from './services/care-plan.service.js';
import { CareTeamService } from './services/care-team.service.js';
import { CaseDetailService } from './services/case-detail.service.js';
import { CheckInReminderService } from './services/check-in-reminder.service.js';
import { CheckInService } from './services/check-in.service.js';
import { ClinicianNoteService } from './services/clinician-note.service.js';
import { ConsentVerificationService } from './services/consent-verification.service.js';
import { DashboardService } from './services/dashboard.service.js';
import { HealthMapService } from './services/health-map.service.js';
import { OutcomeReviewService } from './services/outcome-review.service.js';
import { OutcomesReportingService } from './services/outcomes-reporting.service.js';
import { ProviderQueueService } from './services/provider-queue.service.js';
import { ReassessmentService } from './services/reassessment.service.js';
import { RedFlagService } from './services/red-flag.service.js';
import { RroConfirmService } from './services/rro-confirm.service.js';
import { RroDomainService } from './services/rro-domain.service.js';
import { TransitionReviewService } from './services/transition-review.service.js';

// Routes
import { gdprService } from './gdpr/gdpr.service.js';
import { buildRoutes } from './routes/index.js';

export function createApp() {
  // ── Infrastructure ──
  const publisher = new EventPublisher(redisUrl, 'user-provider-service');

  // ── Services (no PrismaClient — Drizzle db is module-level) ──
  const userService = new UserService(config.ENCRYPTION_KEY);
  const providerService = new ProviderService();
  const marketplaceService = new MarketplaceService();
  const adminService = new AdminService();
  const progressService = new ProgressService();
  const onboardingService = new OnboardingService();
  const mailerService = new MailerService();
  const parentNotifier = new ParentNotificationService(mailerService);
  const profileService = new ProfileService(config.ENCRYPTION_KEY, mailerService, parentNotifier);

  // ── Controllers ──
  const userController = new UserController(userService, publisher);
  const providerController = new ProviderController(providerService, publisher);
  const marketplaceController = new MarketplaceController(marketplaceService);
  const adminController = new AdminController(adminService);
  const progressController = new ProgressController(progressService);
  const internalController = new InternalController(userService, providerService);
  const onboardingController = new OnboardingController(onboardingService, publisher);
  const consentVerificationService = new ConsentVerificationService(
    profileService,
    mailerService,
    config.ENCRYPTION_KEY,
  );
  const profileController = new ProfileController(
    profileService,
    publisher,
    consentVerificationService,
  );
  const carePlanController = new CarePlanController(
    new CarePlanService(profileService, parentNotifier),
  );
  const careTeam = new CareTeamService();
  const careTeamController = new CareTeamController(
    careTeam,
    profileService,
    new ProviderQueueService(),
  );
  const transitionReview = new TransitionReviewService();
  const transitionReviewController = new TransitionReviewController(transitionReview);
  const caseDetailController = new CaseDetailController(
    new CaseDetailService(careTeam, transitionReview),
  );
  const healthMapService = new HealthMapService(careTeam, transitionReview);
  const healthMapController = new HealthMapController(healthMapService);
  const dashboardController = new DashboardController(new DashboardService(healthMapService));
  const outcomesReportingController = new OutcomesReportingController(
    new OutcomesReportingService(),
  );
  const adminConsoleController = new AdminConsoleController(new AdminConsoleService());
  const consentVerificationController = new ConsentVerificationController(
    consentVerificationService,
  );
  const careReviewController = new CareReviewController(
    new OutcomeReviewService(careTeam, transitionReview),
    new ReassessmentService(careTeam, profileService, transitionReview),
  );
  const rroConfirmController = new RroConfirmController(
    new RroConfirmService(
      careTeam,
      profileService,
      new RroDomainService(profileService),
      transitionReview,
    ),
  );
  const redFlagController = new RedFlagController(
    new RedFlagService(mailerService, parentNotifier),
  );

  const checkInReminders = new CheckInReminderService(profileService);
  const careTrackingController = new CareTrackingController(
    new CarePlanTaskService(),
    new ClinicianNoteService(),
    new CheckInService(),
    new AdherenceService(profileService),
    checkInReminders,
  );

  // ── Elysia app ──
  const app = new Elysia()
    .use(
      swagger({
        path: '/docs',
        documentation: {
          info: {
            title: 'LONGENY User & Provider Service API',
            version: '1.0.0',
            description:
              'User profiles, onboarding, health data, provider management, marketplace, admin, and progress tracking',
          },
          tags: [
            {
              name: 'Users',
              description: 'User profile, health profile, preferences, onboarding, GDPR',
            },
            {
              name: 'Profiles',
              description:
                'Multi-profile / family (RRO) — dependent profiles, consent, RRO state, notifications',
            },
            {
              name: 'Care Team',
              description:
                'Who looks after a patient — propose, confirm (owner), lead transfer, removal',
            },
            {
              name: 'RRO Gate',
              description:
                'Physician-confirm gate — the lead physician confirms or modifies the suggested RRO state',
            },
            {
              name: 'Red Flags',
              description:
                'Clinical review required — raise, list and clear red flags; plan approval and stage changes wait while one is open',
            },
            {
              name: 'Outcome Review',
              description:
                'Review points for the lead physician — outcome review, decisions, reassessments queued by the observation period, reports and check-ins',
            },
            {
              name: 'Case Detail',
              description:
                'The clinician workspace read of one patient — every section for the active care team, each degrading on its own',
            },
            {
              name: 'Health Map',
              description:
                'The RRO Health Map — baseline, current, 90-day and goal per domain, with why, working on and next; the lead sets the goals',
            },
            {
              name: 'Dashboard',
              description:
                "The account holder's home screen: one call per profile, and a list of the account's profiles for the profile switcher",
            },
            {
              name: 'Reports',
              description:
                "Outcomes and reporting: a provider's transitions and adherence across their patients, and the admin aggregates with small-cell suppression",
            },
            {
              name: 'Verified Consent',
              description:
                'A person’s own word by email: request, read, re-send once (account holder)',
            },
            {
              name: 'Verified Consent (public link)',
              description:
                'The emailed link: what it asks, agree, decline or withdraw. No login; the signed token is the credential',
            },
            {
              name: 'Care Plans',
              description: 'Versioned care plans per profile — draft, approve, archive',
            },
            {
              name: 'Care Plan Tasks',
              description: 'The trackable lines of the approved care plan',
            },
            {
              name: 'Clinician Notes',
              description: 'Append-only clinical notes, care team only',
            },
            {
              name: 'Check-ins',
              description: 'Daily record of what was done against the care plan',
            },
            {
              name: 'Adherence',
              description: 'Adherence over a window, and stored per-period outcomes',
            },
            { name: 'Providers', description: 'Public provider listings, categories, slots' },
            {
              name: 'Provider Management',
              description:
                'Provider registration, profile, availability, programs, products, stats',
            },
            { name: 'Marketplace', description: 'Search and explore wellness marketplace' },
            { name: 'Admin', description: 'Admin moderation, provider verification, analytics' },
            { name: 'Progress', description: 'User health metrics, habits, goals' },
            {
              name: 'Provider Onboarding',
              description: 'Multi-step physician onboarding form (12 sections)',
            },
            {
              name: 'Admin Onboarding Review',
              description: 'Admin verification checklist and approval',
            },
            {
              name: 'Internal',
              description:
                'Service-to-service endpoints (HMAC-signed) — not reachable from the browser',
            },
          ],
          components: {
            securitySchemes: {
              BearerAuth: {
                type: 'http',
                scheme: 'bearer',
                bearerFormat: 'JWT',
              },
            },
          },
        },
      }),
    )
    .use(errorHandler())
    .use(requestContext())
    .use(requestLogger('user-provider-service'))
    .use(corsMiddleware(config.CORS_ORIGIN.split(',')))
    .get('/health', () => ({
      status: 'healthy',
      service: 'user-provider-service',
      timestamp: new Date().toISOString(),
    }))
    .use(
      buildRoutes({
        user: userController,
        provider: providerController,
        marketplace: marketplaceController,
        admin: adminController,
        progress: progressController,
        internal: internalController,
        onboarding: onboardingController,
        profile: profileController,
        carePlan: carePlanController,
        careTeam: careTeamController,
        careReview: careReviewController,
        careTracking: careTrackingController,
        rroConfirm: rroConfirmController,
        redFlag: redFlagController,
        transitionReview: transitionReviewController,
        caseDetail: caseDetailController,
        healthMap: healthMapController,
        dashboard: dashboardController,
        outcomesReporting: outcomesReportingController,
        adminConsole: adminConsoleController,
        consentVerification: consentVerificationController,
        gdpr: new GdprController(gdprService),
        profileService,
      }),
    );

  return { app, publisher, userService, profileService, checkInReminders };
}
