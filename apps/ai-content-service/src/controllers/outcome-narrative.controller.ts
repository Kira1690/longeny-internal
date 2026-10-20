import type { RequestContext } from '@longeny/middleware';
import type { OutcomeNarrativeService } from '../services/outcome-narrative/service.js';

interface Ctx {
  params: { profileId: string };
  query: { limit?: number };
  store: RequestContext;
  request: Request;
  set: { status?: number | string };
}

/** Outcome-review narrative (P-W13-1). Thin: every rule lives in `OutcomeNarrativeService`. */
export class OutcomeNarrativeController {
  constructor(private readonly service: OutcomeNarrativeService) {}

  generate = async ({ params, store, request, set }: Ctx) => {
    // Set before the checks so a refusal is audited against the profile that was named.
    store.auditProfileId = params.profileId;
    const data = await this.service.generate(
      { userId: store.userId, permissions: store.userPermissions },
      params.profileId,
      request.headers.get('authorization') ?? '',
    );
    set.status = 201;
    return { success: true, data };
  };

  list = async ({ params, query, store, request }: Ctx) => {
    store.auditProfileId = params.profileId;
    const data = await this.service.list(
      params.profileId,
      request.headers.get('authorization') ?? '',
      query.limit ?? 10,
    );
    return { success: true, data };
  };
}
