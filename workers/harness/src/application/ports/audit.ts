import { GovernanceEvent } from '../../domain/governance/audit';

/** Append-only contract implemented by audit persistence adapters. */
export interface AuditSink {
  append(event: GovernanceEvent): Promise<void>;
}
