import { BadRequestError } from '@longeny/errors';
import type { RequestContext } from '@longeny/middleware';
import type { CarePlanService } from '../services/care-plan.service.js';
import type { CarePlanContent, CarePlanDraftInput } from '../validators/index.js';

type Store = Pick<RequestContext, 'userId' | 'userRoles'>;
interface ProfileParams {
  id: string;
}
interface InternalProfileParams {
  profileId: string;
}
interface PlanParams extends ProfileParams {
  planId: string;
}

/** CarePlanController — shapes requests in and responses out; every rule lives in the service. */
export class CarePlanController {
  constructor(private carePlanService: CarePlanService) {}

  private caller(store: Store) {
    return { authId: store.userId, roles: store.userRoles };
  }

  listPlans = async ({ params, store }: { params: ProfileParams; store: Store }) => {
    const data = await this.carePlanService.listPlans(this.caller(store), params.id);
    return { success: true, data };
  };

  createPlan = async ({
    params,
    body,
    store,
    set,
  }: {
    params: ProfileParams;
    body: CarePlanContent;
    store: Store;
    set: { status?: number | string };
  }) => {
    const data = await this.carePlanService.createPlan(this.caller(store), params.id, body);
    set.status = 201;
    return { success: true, data };
  };

  getPlan = async ({ params, store }: { params: PlanParams; store: Store }) => {
    const data = await this.carePlanService.getPlan(this.caller(store), params.id, params.planId);
    return { success: true, data };
  };

  getVersion = async ({
    params,
    store,
  }: {
    params: PlanParams & { version: string };
    store: Store;
  }) => {
    const version = Number(params.version);
    if (!Number.isInteger(version) || version < 1) {
      throw new BadRequestError('version must be a positive integer');
    }
    const data = await this.carePlanService.getVersion(
      this.caller(store),
      params.id,
      params.planId,
      version,
    );
    return { success: true, data };
  };

  updatePlan = async ({
    params,
    body,
    store,
  }: {
    params: PlanParams;
    body: CarePlanContent;
    store: Store;
  }) => {
    const data = await this.carePlanService.updatePlan(
      this.caller(store),
      params.id,
      params.planId,
      body,
    );
    return { success: true, data };
  };

  approvePlan = async ({ params, store }: { params: PlanParams; store: Store }) => {
    const data = await this.carePlanService.approvePlan(
      this.caller(store),
      params.id,
      params.planId,
    );
    return { success: true, data };
  };

  archivePlan = async ({ params, store }: { params: PlanParams; store: Store }) => {
    const data = await this.carePlanService.archivePlan(
      this.caller(store),
      params.id,
      params.planId,
    );
    return { success: true, data };
  };

  // ── Internal (HMAC) ──

  getActivePlanForService = async ({ params }: { params: InternalProfileParams }) => {
    const data = await this.carePlanService.getActiveForService(params.profileId);
    return { success: true, data };
  };

  getDraftStateForService = async ({ params }: { params: InternalProfileParams }) => {
    const data = await this.carePlanService.getDraftStateForService(params.profileId);
    return { success: true, data };
  };

  createAiDraft = async ({
    params,
    body,
    set,
  }: {
    params: InternalProfileParams;
    body: CarePlanDraftInput;
    set: { status?: number | string };
  }) => {
    const data = await this.carePlanService.createAiDraft(params.profileId, body);
    set.status = 201;
    return { success: true, data };
  };
}
