export type GovernanceEventType = 'authorization' | 'limit' | 'redaction' | 'verdict';

export interface GovernanceEvent {
  type: GovernanceEventType;
  runId: string;
  at: string;
  allowed: boolean;
  reason: string;
  details?: Record<string, string | number | boolean>;
}

/** Minimal append-only port; persistence belongs to infrastructure. */
export interface AuditSink {
  append(event: GovernanceEvent): Promise<void>;
}

/**
 *
 */
export class MemoryAuditSink implements AuditSink {
  public readonly events: GovernanceEvent[] = [];

  /**
   * @param event - Governance decision to append to the audit history.
   */
  public async append(event: GovernanceEvent): Promise<void> {
    this.events.push({ ...event });
  }
}
