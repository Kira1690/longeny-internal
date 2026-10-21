import { BadRequestError } from '@longeny/errors';
import type { ZodTypeAny, z } from 'zod';
import type { ConsentVerificationService } from '../services/consent-verification.service.js';
import {
  consentAttestSchema,
  consentScanSchema,
  consentTokenSchema,
  consentVerificationRequestSchema,
} from '../validators/index.js';

function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value ?? {});
  if (!parsed.success) {
    throw new BadRequestError('Request validation failed', 'VALIDATION_ERROR', {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return parsed.data;
}

/** The token can come on the query string (the email link) or in a POST body. Never logged. */
function tokenFrom(query: unknown, body: unknown): string {
  const fromQuery = (query as { token?: unknown } | undefined)?.token;
  const fromBody = (body as { token?: unknown } | null | undefined)?.token;
  // A missing token is the same answer as a wrong one: the service raises the generic 404.
  const candidate = fromQuery ?? fromBody;
  const parsed = consentTokenSchema.safeParse({ token: candidate });
  return parsed.success ? parsed.data.token : '';
}

interface OwnerCtx {
  params: { id: string };
  body?: unknown;
  store: { userId: string };
  set: { status?: number | string };
}
interface LinkCtx {
  query?: unknown;
  body?: unknown;
}

export class ConsentVerificationController {
  constructor(private readonly consent: ConsentVerificationService) {}

  request = async ({ params, body, store, set }: OwnerCtx) => {
    const input = parse(consentVerificationRequestSchema, body);
    const data = await this.consent.request(store.userId, params.id, input);
    set.status = 201;
    return { success: true, data };
  };

  attest = async ({ params, body, store, set }: OwnerCtx) => {
    const input = parse(consentAttestSchema, body);
    const data = await this.consent.attest(store.userId, params.id, input);
    set.status = 201;
    return { success: true, data };
  };

  get = async ({ params, store }: OwnerCtx) => {
    const data = await this.consent.getForOwner(store.userId, params.id);
    return { success: true, data };
  };

  resend = async ({ params, store }: OwnerCtx) => {
    const data = await this.consent.resend(store.userId, params.id);
    return { success: true, data };
  };

  // ── Public (no login) ──

  info = async ({ query }: LinkCtx) => {
    const data = await this.consent.publicInfo(tokenFrom(query, undefined));
    return { success: true, data };
  };

  verify = async ({ query, body }: LinkCtx) => {
    const data = await this.consent.respond(tokenFrom(query, body), 'agree');
    return { success: true, data };
  };

  decline = async ({ query, body }: LinkCtx) => {
    const data = await this.consent.respond(tokenFrom(query, body), 'decline');
    return { success: true, data };
  };

  // ── Internal ──

  scan = async ({ body }: { body?: unknown }) => {
    const { asOf } = parse(consentScanSchema, typeof body === 'object' ? body : {});
    const data = await this.consent.scan(asOf ? new Date(asOf) : new Date());
    return { success: true, data };
  };

  gate = async ({ params }: { params: { profileId: string } }) => {
    const state = await this.consent.gateFor(params.profileId);
    return {
      success: true,
      data: { consentStatus: state.status, blocks: state.blocks },
    };
  };
}
