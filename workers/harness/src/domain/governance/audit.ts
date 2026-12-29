export type GovernanceEventType = 'authorization' | 'limit' | 'redaction' | 'verdict';

export interface GovernanceEvent {
  type: GovernanceEventType;
  runId: string;
  at: string;
  allowed: boolean;
  reason: string;
  details?: Record<string, string | number | boolean>;
}
