import { BadRequestError } from '@longeny/errors';
import type { RequestContext } from '@longeny/middleware';
import {
  type RedFlagClearInput,
  type RedFlagRaiseInput,
  redFlagListQuerySchema,
} from '@longeny/validators';
import type { RedFlagService } from '../services/red-flag.service.js';

type Store = Pick<RequestContext, 'userId' | 'userRoles'>;

/** Thin: every rule, including who may raise, clear and read, lives in RedFlagService. */
export class RedFlagController {
  constructor(private readonly service: RedFlagService) {}

  private caller(store: Store) {
    return { authId: store.userId, roles: store.userRoles ?? [] };
  }

  raise = async ({
    params,
    body,
    store,
    set,
  }: {
    params: Record<string, string>;
    body: RedFlagRaiseInput;
    store: Store;
    set: { status?: number | string };
  }) => {
    const data = await this.service.raise(this.caller(store), params.id as string, body);
    set.status = 201;
    return { success: true, data };
  };

  clear = async ({
    params,
    body,
    store,
  }: { params: Record<string, string>; body: RedFlagClearInput; store: Store }) => {
    const data = await this.service.clear(
      this.caller(store),
      params.id as string,
      params.flagId as string,
      body,
    );
    return { success: true, data };
  };

  list = async ({
    params,
    query,
    store,
  }: { params: Record<string, string>; query: unknown; store: Store }) => {
    const parsed = redFlagListQuerySchema.safeParse(query ?? {});
    if (!parsed.success) {
      throw new BadRequestError('Request validation failed', 'VALIDATION_ERROR', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const data = await this.service.list(
      this.caller(store),
      params.id as string,
      parsed.data.status,
    );
    return { success: true, data };
  };
}
