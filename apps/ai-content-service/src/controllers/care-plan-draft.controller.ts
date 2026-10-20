import type { RequestContext } from '@longeny/middleware';
import type { CarePlanDraftService } from '../services/care-plan-draft/service.js';

interface Ctx {
  params: { profileId: string };
  store: RequestContext;
  set: { status?: number | string };
}

/** Care plan draft generation (P-W11-2). Thin: every rule lives in `CarePlanDraftService`. */
export class CarePlanDraftController {
  constructor(private readonly service: CarePlanDraftService) {}

  generate = async ({ params, store, set }: Ctx) => {
    // Set before the checks so a refusal is audited against the profile that was named.
    store.auditProfileId = params.profileId;
    const data = await this.service.generate(
      { userId: store.userId, userRole: store.userRole, userRoles: store.userRoles },
      params.profileId,
    );
    set.status = 201;
    return { success: true, data };
  };
}
