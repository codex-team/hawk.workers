import { AuditSink } from '../ports/audit';
import { GovernanceEvent } from '../../domain/governance/audit';
import { BudgetUsage, canSpend, costExceeds, GovernanceLimits, recordFailure, recordSuccess, spend } from '../../domain/governance/limits';
import { authorize, AuthorizationDecision, AuthorizationRequest, GovernancePolicy } from '../../domain/governance/policy';
import { redactUntrustedText } from '../context/redaction';

const MAX_AUDIT_TEXT_LENGTH = 512;

/**
 *
 */
export class GovernanceDeniedError extends Error {
  /**
   * @param message - Reason the governance boundary denied an operation.
   */
  constructor(message: string) {
    super(message);
    this.name = 'GovernanceDeniedError';
  }
}

/** One reusable boundary for tool calls and model attempts. */
export class GovernanceGate {
  private queue: Promise<unknown> = Promise.resolve();
  private nextAttemptId = 0;
  private readonly attempts = new Map<number, Pick<BudgetUsage, 'tokens' | 'costUsd'>>();
  /**
   * @param policy - Capabilities and scope assigned to this run.
   * @param limits - Maximum budget and consecutive failure thresholds.
   * @param usage - Budget usage at gate creation.
   * @param audit - Sink that persists governance decisions.
   * @param runId - Identifier attached to audit records.
   */
  constructor(
    private readonly policy: GovernancePolicy,
    private readonly limits: GovernanceLimits,
    private usage: BudgetUsage,
    private readonly audit: AuditSink,
    private readonly runId: string
  ) {
    this.usage = { ...usage };
  }

  /**
   *
   */
  public get budget(): BudgetUsage {
    return { ...this.usage };
  }

  /**
   * @param request - Tool invocation to authorize and audit.
   */
  public async authorize(request: AuthorizationRequest): Promise<AuthorizationDecision> {
    const decision = authorize(this.policy, request);

    const sanitize = (text: string): string => redactUntrustedText(text).slice(0, MAX_AUDIT_TEXT_LENGTH);

    await this.record('authorization', decision.allowed, decision.reason, {
      tool: sanitize(request.tool),
      projectId: sanitize(request.projectId),
      environment: sanitize(request.environment),
      ...(request.path === undefined ? {} : { path: sanitize(request.path) }),
    });
    if (!decision.allowed) {
      throw new GovernanceDeniedError(decision.reason);
    }

    return decision;
  }

  /**
   * Reserve a maximum before execution; pass it to the provider as a hard cap.
   *
   * @param reservation - Maximum token and cost usage reserved for the attempt.
   */
  public async beginAttempt(reservation: Pick<BudgetUsage, 'tokens' | 'costUsd'>): Promise<number> {
    this.validateAmount(reservation);
    const amount = { ...reservation };

    return this.serial(async () => {
      const decision = canSpend(this.usage, this.limits, amount);

      // Admission is serialized through the audit write. A failed write admits
      // no attempt and changes no usage.
      await this.record('limit', decision.allowed, decision.reason || 'within limits', {
        attemptId: this.nextAttemptId + 1,
        reservedTokens: amount.tokens,
        reservedCostUsd: amount.costUsd,
        usedTokens: this.usage.tokens,
        usedCostUsd: this.usage.costUsd,
      });
      if (!decision.allowed) {
        throw new GovernanceDeniedError(`governance limit reached: ${decision.reason}`);
      }
      this.usage = spend(this.usage, amount);
      const id = ++this.nextAttemptId;

      this.attempts.set(id, amount);

      return id;
    });
  }

  /**
   * Settle exactly once, including failed attempts that consumed tokens.
   *
   * @param id - Identifier returned when the attempt was admitted.
   * @param actual - Usage reported after execution, including failed calls.
   * @param succeeded - Whether execution completed successfully.
   */
  public async finishAttempt(id: number, actual: Pick<BudgetUsage, 'tokens' | 'costUsd'>, succeeded: boolean): Promise<void> {
    this.validateAmount(actual);
    const amount = { ...actual };

    return this.serial(async () => {
      const reserved = this.attempts.get(id);

      if (!reserved) {
        throw new Error('Unknown or already completed attempt');
      }
      const exceeded = amount.tokens > reserved.tokens || costExceeds(amount.costUsd, reserved.costUsd);

      this.usage = {
        ...this.usage,
        tokens: this.usage.tokens - reserved.tokens + amount.tokens,
        costUsd: this.usage.costUsd - reserved.costUsd + amount.costUsd,
      };
      this.usage = succeeded && !exceeded ? recordSuccess(this.usage) : recordFailure(this.usage);
      this.attempts.delete(id);
      // Retain accounting even if persistence fails: work already happened.
      await this.record('limit', !exceeded, exceeded ? 'reservation exceeded' : 'attempt completed', {
        attemptId: id,
        actualTokens: amount.tokens,
        actualCostUsd: amount.costUsd,
        reservedTokens: reserved.tokens,
        reservedCostUsd: reserved.costUsd,
        succeeded,
      });
      if (exceeded) {
        throw new GovernanceDeniedError('Actual usage exceeded the attempt reservation');
      }
    });
  }

  /**
   * @param operation - Budget operation to execute after prior operations settle.
   */
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);

    this.queue = result.catch(() => undefined);

    return result;
  }

  /**
   * @param amount - Token and cost quantities to validate.
   */
  private validateAmount(amount: Pick<BudgetUsage, 'tokens' | 'costUsd'>): void {
    if (!amount || !Number.isSafeInteger(amount.tokens) || amount.tokens < 0 ||
      !Number.isFinite(amount.costUsd) || amount.costUsd < 0) {
      throw new Error('Usage requires nonnegative integer tokens and finite nonnegative costUsd');
    }
  }

  /**
   * @param type - Category of governance decision.
   * @param allowed - Whether the operation satisfied governance rules.
   * @param reason - Explanation for the decision.
   * @param details - Optional metadata describing the operation.
   */
  private async record(type: GovernanceEvent['type'], allowed: boolean, reason: string, details?: GovernanceEvent['details']): Promise<void> {
    await this.audit.append({
      type,
      runId: this.runId,
      at: new Date().toISOString(),
      allowed,
      reason,
      details,
    });
  }
}
