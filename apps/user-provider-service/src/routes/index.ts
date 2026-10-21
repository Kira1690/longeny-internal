import { Elysia } from 'elysia';
import type { AdminConsoleController } from '../controllers/admin-console.controller.js';
import type { AdminController } from '../controllers/admin.controller.js';
import type { CarePlanController } from '../controllers/care-plan.controller.js';
import type { CareReviewController } from '../controllers/care-review.controller.js';
import type { CareTeamController } from '../controllers/care-team.controller.js';
import type { CareTrackingController } from '../controllers/care-tracking.controller.js';
import type { CaseDetailController } from '../controllers/case-detail.controller.js';
import type { ConsentVerificationController } from '../controllers/consent-verification.controller.js';
import type { DashboardController } from '../controllers/dashboard.controller.js';
import type { GdprController } from '../controllers/gdpr.controller.js';
import type { HealthMapController } from '../controllers/health-map.controller.js';
import type { InternalController } from '../controllers/internal.controller.js';
import type { MarketplaceController } from '../controllers/marketplace.controller.js';
import type { OnboardingController } from '../controllers/onboarding.controller.js';
import type { OutcomesReportingController } from '../controllers/outcomes-reporting.controller.js';
import type { ProfileController } from '../controllers/profile.controller.js';
import type { ProgressController } from '../controllers/progress.controller.js';
import type { ProviderController } from '../controllers/provider.controller.js';
import type { RedFlagController } from '../controllers/red-flag.controller.js';
import type { RroConfirmController } from '../controllers/rro-confirm.controller.js';
import type { TransitionReviewController } from '../controllers/transition-review.controller.js';
import type { UserController } from '../controllers/user.controller.js';
import type { ProfileService } from '../services/profile.service.js';
import { createAdminConsoleRoutes } from './admin-console.routes.js';
import { createAdminRoutes } from './admin.routes.js';
import { createCarePlanInternalRoutes, createCarePlanRoutes } from './care-plan.routes.js';
import { createCareReviewInternalRoutes, createCareReviewRoutes } from './care-review.routes.js';
import { createCareTeamInternalRoutes, createCareTeamRoutes } from './care-team.routes.js';
import {
  createCareTrackingInternalRoutes,
  createCareTrackingRoutes,
} from './care-tracking.routes.js';
import { createCaseDetailRoutes } from './case-detail.routes.js';
import {
  createConsentInternalRoutes,
  createConsentPublicRoutes,
  createConsentVerificationRoutes,
} from './consent-verification.routes.js';
import { createDashboardRoutes } from './dashboard.routes.js';
import {
  createGdprAdminRoutes,
  createGdprInternalRoutes,
  createGdprUserRoutes,
} from './gdpr.routes.js';
import { createHealthMapRoutes } from './health-map.routes.js';
import { createInternalRoutes } from './internal.routes.js';
import { createMarketplaceRoutes } from './marketplace.routes.js';
import { createOnboardingRoutes } from './onboarding.routes.js';
import { createOutcomesReportingRoutes } from './outcomes-reporting.routes.js';
import { createProfileRoutes } from './profile.routes.js';
import { createProgressRoutes } from './progress.routes.js';
import { createProviderRoutes } from './provider.routes.js';
import { createRedFlagRoutes } from './red-flag.routes.js';
import { createRroConfirmRoutes } from './rro-confirm.routes.js';
import { createTransitionReviewRoutes } from './transition-review.routes.js';
import { createUserRoutes } from './user.routes.js';

interface Controllers {
  user: UserController;
  provider: ProviderController;
  marketplace: MarketplaceController;
  admin: AdminController;
  progress: ProgressController;
  internal: InternalController;
  onboarding: OnboardingController;
  profile: ProfileController;
  carePlan: CarePlanController;
  careTeam: CareTeamController;
  careReview: CareReviewController;
  careTracking: CareTrackingController;
  rroConfirm: RroConfirmController;
  redFlag: RedFlagController;
  transitionReview: TransitionReviewController;
  caseDetail: CaseDetailController;
  healthMap: HealthMapController;
  dashboard: DashboardController;
  outcomesReporting: OutcomesReportingController;
  adminConsole: AdminConsoleController;
  consentVerification: ConsentVerificationController;
  gdpr: GdprController;
  /** The service itself, for middleware that must re-check ownership. */
  profileService: ProfileService;
}

export function buildRoutes(controllers: Controllers) {
  return new Elysia()
    .use(createUserRoutes(controllers.user, controllers.profileService))
    .use(createGdprUserRoutes(controllers.gdpr))
    .use(createGdprAdminRoutes(controllers.gdpr))
    .use(createGdprInternalRoutes(controllers.gdpr))
    .use(createProviderRoutes(controllers.provider))
    .use(createMarketplaceRoutes(controllers.marketplace))
    .use(createAdminRoutes(controllers.admin))
    .use(createProgressRoutes(controllers.progress, controllers.profileService))
    .use(createProfileRoutes(controllers.profile))
    .use(createInternalRoutes(controllers.internal, controllers.profile))
    .use(createConsentVerificationRoutes(controllers.consentVerification))
    .use(createConsentPublicRoutes(controllers.consentVerification))
    .use(createConsentInternalRoutes(controllers.consentVerification))
    .use(createCareTeamRoutes(controllers.careTeam))
    .use(createRroConfirmRoutes(controllers.rroConfirm))
    .use(createRedFlagRoutes(controllers.redFlag))
    .use(createTransitionReviewRoutes(controllers.transitionReview))
    .use(createCaseDetailRoutes(controllers.caseDetail))
    .use(createHealthMapRoutes(controllers.healthMap))
    .use(createDashboardRoutes(controllers.dashboard))
    .use(createOutcomesReportingRoutes(controllers.outcomesReporting))
    .use(createAdminConsoleRoutes(controllers.adminConsole))
    .use(createCareReviewRoutes(controllers.careReview))
    .use(createCareReviewInternalRoutes(controllers.careReview))
    .use(createCareTeamInternalRoutes(controllers.careTeam))
    .use(createCarePlanRoutes(controllers.carePlan))
    .use(createCarePlanInternalRoutes(controllers.carePlan))
    .use(createCareTrackingRoutes(controllers.careTracking))
    .use(createCareTrackingInternalRoutes(controllers.careTracking))
    .use(createOnboardingRoutes(controllers.onboarding));
}
