import { limit, rateLimit, requireAuth, requireRole } from '@longeny/middleware';
import { UserRole } from '@longeny/types';
import { Elysia } from 'elysia';
import type { DocumentGenController } from '../controllers/document-gen.controller.js';

export function createDocumentGenRoutes(controller: DocumentGenController) {
  const authRequired = requireAuth();
  const providerRequired = requireRole(UserRole.PROVIDER);

  return new Elysia({ prefix: '/ai/documents' })
    .use(authRequired)
    .use(providerRequired)
    .use(rateLimit(limit('ai.generate')))
    .use(rateLimit(limit('ai-content.read')))
    .post('/prescription', controller.generatePrescription)
    .post('/nutrition-plan', controller.generateNutritionPlan)
    .post('/training-plan', controller.generateTrainingPlan)
    .get('/', controller.listDocuments)
    .get('/:id', controller.getDocument)
    .patch('/:id/finalize', controller.finalizeDocument)
    .post('/:id/share', controller.shareDocument)
    .get('/:id/download', controller.downloadDocument);
}
