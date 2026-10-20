import { BadRequestError } from '@longeny/errors';
import { uuidSchema } from '@longeny/validators';

/**
 * Ids in the path reach uuid columns; a malformed one would fail the cast inside Postgres and
 * surface as a 500. It is a client error.
 */
export function assertUuid(value: string, name: string): void {
  if (!uuidSchema.safeParse(value).success) throw new BadRequestError(`${name} must be a UUID`);
}
