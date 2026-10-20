import { BadRequestError } from '@longeny/errors';
import {
  type CareTeamChangeInput,
  providerQueueQuerySchema,
  uuidSchema,
} from '@longeny/validators';
import type { z } from 'zod';
import type { CareTeamActor, CareTeamService } from '../services/care-team.service.js';
import type { ProfileService } from '../services/profile.service.js';
import type { ProviderQueueService } from '../services/provider-queue.service.js';
import {
  type addCareTeamMemberSchema,
  providerAccessQuerySchema,
  type updateCareTeamMemberSchema,
} from '../validators/index.js';

type Store = { userId: string; userRoles?: readonly string[]; userPermissions?: readonly string[] };
type Params = Record<string, string>;
type Status = { status?: number | string };

/**
 * CareTeamController — shapes requests in and responses out. Every rule,
 * including who may do what, lives in CareTeamService.
 *
 * `store.userId` is the JWT `sub` (auth_id); roles and permissions come from the
 * same verified token.
 */
export class CareTeamController {
  constructor(
    private careTeam: CareTeamService,
    private profileService: ProfileService,
    private providerQueue: ProviderQueueService,
  ) {}

  private actor(store: Store): CareTeamActor {
    return {
      authId: store.userId,
      roles: store.userRoles ?? [],
      permissions: store.userPermissions ?? [],
    };
  }

  list = async ({ params, store }: { params: Params; store: Store }) => {
    const data = await this.careTeam.list(this.actor(store), params.id);
    return { success: true, data };
  };

  add = async ({
    params,
    body,
    store,
    set,
  }: {
    params: Params;
    body: z.infer<typeof addCareTeamMemberSchema>;
    store: Store;
    set: Status;
  }) => {
    const data = await this.careTeam.add(this.actor(store), params.id, body);
    set.status = 201;
    return { success: true, data };
  };

  change = async ({
    params,
    body,
    store,
  }: { params: Params; body: CareTeamChangeInput; store: Store }) => {
    const data = await this.careTeam.change(this.actor(store), params.id, body);
    return { success: true, data };
  };

  consent = async ({ params, store }: { params: Params; store: Store }) => {
    const data = await this.careTeam.consent(this.actor(store), params.id, params.mid);
    return { success: true, data };
  };

  update = async ({
    params,
    body,
    store,
  }: {
    params: Params;
    body: z.infer<typeof updateCareTeamMemberSchema>;
    store: Store;
  }) => {
    const data = await this.careTeam.update(this.actor(store), params.id, params.mid, body);
    return { success: true, data };
  };

  remove = async ({ params, store }: { params: Params; store: Store }) => {
    const data = await this.careTeam.remove(this.actor(store), params.id, params.mid);
    return { success: true, data };
  };

  /**
   * The provider queue (V-W12-1). The same path as before, extended additively: `data` is still
   * the array of the caller's patients (each row gained fields), `meta` carries the total.
   */
  myPatients = async ({ query, store }: { query: unknown; store: Store }) => {
    const parsed = providerQueueQuerySchema.safeParse(query ?? {});
    if (!parsed.success) {
      throw new BadRequestError('Request validation failed', 'VALIDATION_ERROR', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const { data, meta } = await this.providerQueue.list(
      { authId: store.userId, roles: store.userRoles ?? [] },
      parsed.data,
    );
    return { success: true, data, meta };
  };

  /**
   * HMAC-authenticated. `providerId` is the provider's auth id (JWT `sub`),
   * which is what the calling service holds. A deactivated or unknown profile
   * is 404 like everywhere else; "no access" is a 200 with `hasAccess: false`.
   */
  providerAccess = async ({ params, query }: { params: Params; query: unknown }) => {
    const parsed = providerAccessQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestError('providerId must be a UUID');
    if (!uuidSchema.safeParse(params.profileId).success)
      throw new BadRequestError('profileId must be a UUID');

    await this.profileService.assertActiveProfileForService(params.profileId);
    const data = await this.careTeam.resolveProviderAccess(
      { authId: parsed.data.providerId },
      params.profileId,
    );
    return { success: true, data };
  };
}
