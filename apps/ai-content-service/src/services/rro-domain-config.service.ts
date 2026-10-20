// ─────────────────────────────────────────────────────────────
// Active RRO domain configuration
// ─────────────────────────────────────────────────────────────
// The scoring engine reads its rules from here. The stored jsonb is validated on
// every read: a config that does not parse is an error, never a partial score.
// ─────────────────────────────────────────────────────────────

import type { RroDomainConfigV1 } from '@longeny/types';
import { parseRroDomainConfig } from '@longeny/validators';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { rro_domain_config } from '../db/schema.js';

export interface ActiveDomainConfig {
  version: string;
  config: RroDomainConfigV1;
  activatedAt: Date;
}

export class DomainConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DomainConfigError';
  }
}

export async function getActiveDomainConfig(): Promise<ActiveDomainConfig> {
  const [row] = await db
    .select()
    .from(rro_domain_config)
    .where(eq(rro_domain_config.status, 'active'))
    .limit(1);
  if (!row) throw new DomainConfigError('No active RRO domain config. Run db:seed-rro-domain.');

  let config: RroDomainConfigV1;
  try {
    config = parseRroDomainConfig(row.config);
  } catch (e) {
    throw new DomainConfigError(
      `Active RRO domain config ${row.version} is invalid: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (config.version !== row.version) {
    throw new DomainConfigError(
      `Active RRO domain config row says ${row.version} but its body says ${config.version}`,
    );
  }
  return { version: row.version, config, activatedAt: row.activated_at as Date };
}
