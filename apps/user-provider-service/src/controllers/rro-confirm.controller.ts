import type { RequestContext } from '@longeny/middleware';
import type { RroConfirmInput } from '@longeny/validators';
import type { CareTeamActor } from '../services/care-team.service.js';
import type { RroConfirmService } from '../services/rro-confirm.service.js';

interface Ctx {
  params: { id: string };
  body: RroConfirmInput;
  store: RequestContext;
}

/** Thin: every rule, including who may confirm, lives in RroConfirmService and CareTeamService. */
export class RroConfirmController {
  constructor(private readonly confirmService: RroConfirmService) {}

  confirm = async ({ params, body, store }: Ctx) => {
    const actor: CareTeamActor = {
      authId: store.userId,
      roles: store.userRoles ?? [],
      permissions: store.userPermissions ?? [],
    };
    const data = await this.confirmService.confirm(actor, params.id, body);
    return { success: true, data };
  };
}
