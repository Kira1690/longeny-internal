import { AppError } from '@longeny/errors';
import type { ApiErrorResponse } from '@longeny/types';
import { createLogger } from '@longeny/utils';
import Elysia from 'elysia';

const logger = createLogger('error-handler');

/**
 * Elysia plugin: catch AppError instances and format as ApiErrorResponse.
 * Sanitizes PII from error details and logs with correlation ID.
 * For non-AppError, returns generic 500.
 * Register as the FIRST plugin in the app chain (.use(errorHandler())).
 */
export const errorHandler = () =>
  new Elysia({ name: 'error-handler' }).onError(
    { as: 'global' },
    ({ error, request, set, code }) => {
      const correlationId = request.headers.get('X-Correlation-ID') || 'unknown';

      // AppError must be checked FIRST — Elysia v1.4 sets code='NOT_FOUND' for any
      // thrown error with statusCode 404, which masks our AppError(404, 'NOT_FOUND')
      // behind the generic "Route not found" message if Elysia codes are checked first.
      if (error instanceof AppError) {
        if (!error.isOperational) {
          logger.error(
            { err: error, correlationId, statusCode: error.statusCode },
            'Non-operational error occurred',
          );
        } else {
          logger.warn(
            {
              code: error.code,
              message: error.message,
              correlationId,
              statusCode: error.statusCode,
            },
            'Operational error',
          );
        }

        set.status = error.statusCode;

        const response: ApiErrorResponse = {
          success: false,
          error: {
            code: error.code,
            message: error.message,
            details: error.isOperational ? error.metadata : undefined,
          },
          meta: {
            timestamp: new Date().toISOString(),
            requestId: correlationId,
          },
        };

        return response;
      }

      // Elysia built-in errors (checked after AppError to avoid masking 404 AppErrors)
      if (code === 'NOT_FOUND') {
        set.status = 404;
        return {
          success: false,
          error: { code: 'NOT_FOUND', message: 'Route not found' },
          meta: { timestamp: new Date().toISOString(), requestId: correlationId },
        };
      }

      // A body that is not valid JSON is the caller's mistake, not ours.
      if (code === 'PARSE') {
        set.status = 400;
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'Request body could not be read' },
          meta: { timestamp: new Date().toISOString(), requestId: correlationId },
        };
      }

      if (code === 'VALIDATION') {
        set.status = 400;
        return {
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Request validation failed',
            details: validationDetails(error),
          },
          meta: { timestamp: new Date().toISOString(), requestId: correlationId },
        };
      }

      // A value the CLIENT sent that Postgres refuses to read (a malformed uuid in a path, a number
      // out of range, a string too long for its column, an impossible date): SQLSTATE class 22.
      // These used to surface as 500 on every route that passes a path id straight to a query
      // (V-W14-2: the cross-service matrix found it in four services). It is the caller's mistake,
      // so 400, and the response says nothing about the column, the query or the value.
      if (isClientDataFault(error)) {
        logger.warn({ correlationId, sqlState: sqlState(error) }, 'Rejected malformed input');
        set.status = 400;
        return {
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'A value in the request has the wrong format',
          },
          meta: { timestamp: new Date().toISOString(), requestId: correlationId },
        };
      }

      // A service this one depends on could not be reached (its socket refused or dropped). The
      // caller did nothing wrong and the failure is not a bug here: 503, retryable, and the body
      // names no host, port or path (V-W14-2).
      if (isUpstreamUnreachable(error)) {
        logger.error({ err: error, correlationId }, 'Upstream unreachable');
        set.status = 503;
        return {
          success: false,
          error: {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'A service this request depends on is not reachable right now',
          },
          meta: { timestamp: new Date().toISOString(), requestId: correlationId },
        };
      }

      // Unhandled / non-operational error
      logger.error({ err: error, correlationId }, 'Unhandled error');

      set.status = 500;

      const response: ApiErrorResponse = {
        success: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An unexpected error occurred',
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: correlationId,
        },
      };

      return response;
    },
  );

/**
 * Which fields failed, and why — never what was sent.
 *
 * A bare "Request validation failed" gives a client nothing to act on, and every
 * validated route in the repo returned exactly that. The field path and the
 * validator's own message are enough to fix the request; the submitted values
 * are not included, because request bodies carry passwords and health data and
 * this response is logged and shown to users.
 */
function validationDetails(
  error: unknown,
): { fields: Array<{ field: string; message: string }> } | undefined {
  // Zod (via the standard-schema bridge) reports `issues`; Elysia's own
  // TypeBox validation reports a single `path`/`message` pair.
  const candidate = error as {
    issues?: Array<{ path?: Array<string | number>; message?: string }>;
    all?: Array<{ path?: string; message?: string; schema?: unknown }>;
    path?: string;
    message?: string;
  };

  if (Array.isArray(candidate.issues) && candidate.issues.length > 0) {
    return {
      fields: candidate.issues.map((issue) => ({
        field: (issue.path ?? []).join('.') || '(root)',
        message: issue.message ?? 'Invalid value',
      })),
    };
  }

  if (Array.isArray(candidate.all) && candidate.all.length > 0) {
    return {
      fields: candidate.all
        .filter((entry) => entry.message)
        .map((entry) => ({
          field: (entry.path ?? '').replace(/^\//, '').replace(/\//g, '.') || '(root)',
          message: entry.message as string,
        })),
    };
  }

  if (typeof candidate.path === 'string') {
    return {
      fields: [
        {
          field: candidate.path.replace(/^\//, '').replace(/\//g, '.') || '(root)',
          message: candidate.message ?? 'Invalid value',
        },
      ],
    };
  }

  return undefined;
}

/** SQLSTATE of a database error, looking through wrappers (`cause`) that ORMs add. */
function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const e = current as { code?: unknown; name?: unknown; cause?: unknown };
    if (e.name === 'PostgresError' && typeof e.code === 'string') return e.code;
    current = e.cause;
  }
  return undefined;
}

/** Class 22 = "data exception": the statement was fine, the value the client supplied was not. */
export function isClientDataFault(error: unknown): boolean {
  return sqlState(error)?.startsWith('22') ?? false;
}

const UPSTREAM_CODES = new Set([
  'ConnectionRefused',
  'ConnectionClosed',
  'FailedToOpenSocket',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECT_TIMEOUT',
]);

export function isUpstreamUnreachable(error: unknown): boolean {
  const e = error as { code?: unknown; name?: unknown } | null;
  if (!e || typeof e !== 'object') return false;
  return (typeof e.code === 'string' && UPSTREAM_CODES.has(e.code)) || e.name === 'TimeoutError';
}
