import type { RequestContext } from '@longeny/middleware';
import type { TransitionReviewService } from '../services/transition-review.service.js';

type Store = Pick<RequestContext, 'userId' | 'userRoles'>;

/** Thin: who sees the criteria and who sees only a summary is decided in TransitionReviewService. */
export class TransitionReviewController {
  constructor(private readonly service: TransitionReviewService) {}

  get = async ({ params, store }: { params: Record<string, string>; store: Store }) => {
    const data = await this.service.get(
      { authId: store.userId, roles: store.userRoles ?? [] },
      params.id as string,
    );
    return { success: true, data };
  };
}
