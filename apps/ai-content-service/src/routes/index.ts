import { NotFoundError } from '@longeny/errors';
import { and, eq, ne } from 'drizzle-orm';
import { Elysia } from 'elysia';
import { config } from '../config/index.js';
import { AdminController } from '../controllers/admin.controller.js';
import { CarePlanDraftController } from '../controllers/care-plan-draft.controller.js';
import { DocumentGenController } from '../controllers/document-gen.controller.js';
import { DocumentController } from '../controllers/document.controller.js';
import { IntakeController } from '../controllers/intake.controller.js';
import { InternalController } from '../controllers/internal.controller.js';
import { KbController } from '../controllers/kb.controller.js';
import { MatchingController } from '../controllers/matching.controller.js';
import { NotificationController } from '../controllers/notification.controller.js';
import { OnboardingController } from '../controllers/onboarding.controller.js';
import { OutcomeNarrativeController } from '../controllers/outcome-narrative.controller.js';
import { PostOnboardingController } from '../controllers/post-onboarding.controller.js';
import { ProviderController } from '../controllers/provider.controller.js';
import { RagController } from '../controllers/rag.controller.js';
import { ReadingsController } from '../controllers/readings.controller.js';
import { RecommendationController } from '../controllers/recommendation.controller.js';
import { ReportSectionsController } from '../controllers/report-sections.controller.js';
import { ReportController } from '../controllers/report.controller.js';
import { RroAiController } from '../controllers/rro-ai.controller.js';
import { RroDomainController } from '../controllers/rro-domain.controller.js';
import { SchedulingController } from '../controllers/scheduling.controller.js';
import { SessionController } from '../controllers/session.controller.js';
import { db } from '../db/index.js';
import { documents } from '../db/schema.js';
import { GdprService } from '../gdpr/gdpr.service.js';
import { AdminService } from '../services/admin.service.js';
import { BedrockService } from '../services/bedrock.service.js';
import { getDictionary } from '../services/biomarkers/dictionary.js';
import { BedrockExtractionModel } from '../services/biomarkers/extraction-model.js';
import { createDbExtractionService } from '../services/biomarkers/extraction-store.js';
import { CarePlanDraftService } from '../services/care-plan-draft/service.js';
import { DocumentGenService } from '../services/document-gen.service.js';
import { DocumentService } from '../services/document.service.js';
import { EmbeddingService } from '../services/embedding.service.js';
import { IntakeService } from '../services/intake.service.js';
import { KbUploadService } from '../services/kb-upload.service.js';
import { MatchingService } from '../services/matching.service.js';
import { NotificationService } from '../services/notification.service.js';
import { OnboardingAgentService } from '../services/onboarding-agent.service.js';
import { OnboardingOwnershipService } from '../services/onboarding-ownership.service.js';
import { OutcomeNarrativeService } from '../services/outcome-narrative/service.js';
import { PostOnboardingService } from '../services/post-onboarding.service.js';
import { ProfileAccessService } from '../services/profile-access.service.js';
import { ProviderProfileService } from '../services/provider-profile.service.js';
import { ReadingsService } from '../services/readings.service.js';
import { RecommendationService } from '../services/recommendation.service.js';
import type { ReportReader } from '../services/report-reader/reader.js';
import { ReportSectionsService } from '../services/report-sections.service.js';
import { BedrockSectionsWriter } from '../services/report-sections/bedrock-writer.js';
import { RulesSectionsWriter } from '../services/report-sections/rules-writer.js';
import { ReportService } from '../services/report.service.js';
import { RroAiService } from '../services/rro-ai.service.js';
import { S3Service } from '../services/s3.service.js';
import { SafetyService } from '../services/safety.service.js';
import { SchedulingService } from '../services/scheduling.service.js';
import { SessionService } from '../services/session.service.js';
import { createAdminRoutes } from './admin.routes.js';
import { createCarePlanDraftRoutes } from './care-plan-draft.routes.js';
import { createDocumentGenRoutes } from './document-gen.routes.js';
import { createDocumentRoutes } from './document.routes.js';
import { createIntakeRoutes } from './intake.routes.js';
import { createInternalRoutes } from './internal.routes.js';
import { createKbRoutes } from './kb.routes.js';
import { createMatchingRoutes } from './matching.routes.js';
import { createNotificationRoutes } from './notification.routes.js';
import { createOnboardingRoutes } from './onboarding.routes.js';
import { createOutcomeNarrativeRoutes } from './outcome-narrative.routes.js';
import { createPostOnboardingRoutes } from './post-onboarding.routes.js';
import { createProviderRoutes } from './provider.routes.js';
import { createRagRoutes } from './rag.routes.js';
import { createReadingsRoutes } from './readings.routes.js';
import { createRecommendationRoutes } from './recommendation.routes.js';
import { createReportSectionsRoutes } from './report-sections.routes.js';
import { createReportRoutes } from './report.routes.js';
import { createRroAiRoutes } from './rro-ai.routes.js';
import { createRroDomainRoutes } from './rro-domain.routes.js';
import { createSchedulingRoutes } from './scheduling.routes.js';
import { createSessionRoutes } from './session.routes.js';

export function createRoutes(reader: ReportReader | null = null) {
  // ── Initialize services (no PrismaClient — Drizzle db is module-level) ──
  const bedrockService = new BedrockService();
  const embeddingService = new EmbeddingService(bedrockService);
  const safetyService = new SafetyService();
  const s3Service = new S3Service();
  const recommendationService = new RecommendationService(
    bedrockService,
    embeddingService,
    safetyService,
  );
  const documentGenService = new DocumentGenService(bedrockService, safetyService, s3Service);
  const documentService = new DocumentService(s3Service);
  const adminService = new AdminService(embeddingService);
  const onboardingAgentService = new OnboardingAgentService();
  const onboardingOwnershipService = new OnboardingOwnershipService();
  const sessionService = new SessionService();
  const providerProfileService = new ProviderProfileService();
  const kbUploadService = new KbUploadService(s3Service);
  const matchingService = new MatchingService(onboardingOwnershipService);
  const postOnboardingService = new PostOnboardingService();
  const schedulingService = new SchedulingService();
  const notificationService = new NotificationService();
  const profileAccessService = new ProfileAccessService();
  const reportService = new ReportService(s3Service, profileAccessService, reader);
  // ── Lab values and benchmarks ──
  const dictionary = getDictionary();
  const extractionModel = new BedrockExtractionModel();
  const reportRef = async (reportId: string) => {
    const [row] = await db
      .select({
        id: documents.id,
        profile_id: documents.profile_id,
        processing_status: documents.processing_status,
        rro_state_at_upload: documents.rro_state_at_upload,
      })
      .from(documents)
      .where(and(eq(documents.id, reportId), ne(documents.status, 'deleted')))
      .limit(1);
    if (!row || !row.profile_id) throw new NotFoundError('Report');
    return { ...row, profile_id: row.profile_id };
  };
  // The HTTP route is audited by its own middleware, which also records the
  // refusals that never reach the service; the service audit would double it.
  const extraction = createDbExtractionService({
    dictionary,
    model: extractionModel,
    loadReport: reportRef,
    audit: async () => {},
  });
  // The signed internal route has no middleware, so the service writes the row.
  const internalExtraction = createDbExtractionService({
    dictionary,
    model: extractionModel,
    loadReport: reportRef,
  });
  const readingsService = new ReadingsService(profileAccessService, reportService, dictionary);
  const readingsController = new ReadingsController(readingsService, reportService, extraction);
  const sectionsWriter =
    config.RRO_AI_PROVIDER === 'bedrock' ? new BedrockSectionsWriter() : new RulesSectionsWriter();
  const reportSectionsController = new ReportSectionsController(
    new ReportSectionsService(reportService, readingsService, sectionsWriter),
  );
  const intakeService = new IntakeService();
  const rroAiService = new RroAiService(intakeService);

  // ── Initialize controllers ──
  const recommendationController = new RecommendationController(recommendationService);
  const documentGenController = new DocumentGenController(documentGenService);
  const documentController = new DocumentController(documentService, profileAccessService);
  const reportController = new ReportController(reportService);
  const internalController = new InternalController(
    null,
    embeddingService,
    documentService,
    new GdprService(s3Service),
  );
  const adminController = new AdminController(embeddingService, adminService);
  const onboardingController = new OnboardingController(
    onboardingAgentService,
    onboardingOwnershipService,
  );
  const sessionController = new SessionController(sessionService, onboardingOwnershipService);
  const providerController = new ProviderController(providerProfileService);
  const kbController = new KbController(kbUploadService);
  const ragController = new RagController();
  const matchingController = new MatchingController(matchingService);
  const postOnboardingController = new PostOnboardingController(postOnboardingService);
  const schedulingController = new SchedulingController(schedulingService);
  const notificationController = new NotificationController(notificationService);
  const intakeController = new IntakeController(intakeService, profileAccessService);
  const rroAiController = new RroAiController(rroAiService, profileAccessService);
  const rroDomainController = new RroDomainController(profileAccessService);
  const carePlanDraftController = new CarePlanDraftController(new CarePlanDraftService());
  const outcomeNarrativeController = new OutcomeNarrativeController(new OutcomeNarrativeService());

  return new Elysia()
    .use(createOnboardingRoutes(onboardingController))
    .use(createSessionRoutes(sessionController))
    .use(createProviderRoutes(providerController))
    .use(createKbRoutes(kbController))
    .use(createRagRoutes(ragController))
    .use(createRecommendationRoutes(recommendationController))
    .use(createDocumentGenRoutes(documentGenController))
    .use(createAdminRoutes(adminController))
    .use(createDocumentRoutes(documentController))
    .use(createReportRoutes(reportController))
    .use(createReadingsRoutes(readingsController))
    .use(createReportSectionsRoutes(reportSectionsController))
    .use(createInternalRoutes(internalController, internalExtraction))
    .use(createMatchingRoutes(matchingController))
    .use(createPostOnboardingRoutes(postOnboardingController))
    .use(createSchedulingRoutes(schedulingController))
    .use(createNotificationRoutes(notificationController))
    .use(createIntakeRoutes(intakeController))
    .use(createRroAiRoutes(rroAiController))
    .use(createRroDomainRoutes(rroDomainController))
    .use(createCarePlanDraftRoutes(carePlanDraftController))
    .use(createOutcomeNarrativeRoutes(outcomeNarrativeController));
}
