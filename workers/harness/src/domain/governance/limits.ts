export interface GovernanceLimits {
  maxIterations: number;
  maxTokens: number;
  maxCostUsd: number;
  maxConsecutiveFailures: number;
}

export interface BudgetUsage {
  iterations: number;
  tokens: number;
  costUsd: number;
  consecutiveFailures: number;
}

export type LimitReason = 'iterations' | 'tokens' | 'cost' | 'consecutive_failures';

export interface LimitDecision {
  allowed: boolean;
  reason?: LimitReason;
}

export const DEFAULT_LIMITS: GovernanceLimits = {
  maxIterations: 8,
  maxTokens: 100_000,
  maxCostUsd: 5,
  maxConsecutiveFailures: 3,
};

/**
 * Ignore only floating-point roundoff when comparing dollar amounts.
 *
 * @param actual - Calculated dollar amount.
 * @param maximum - Permitted dollar amount.
 */
export function costExceeds(actual: number, maximum: number): boolean {
  return actual > maximum && actual - maximum > Number.EPSILON * Math.max(Math.abs(actual), Math.abs(maximum));
}

/**
 *
 */
export function createBudget(): BudgetUsage {
  return {
    iterations: 0,
    tokens: 0,
    costUsd: 0,
    consecutiveFailures: 0,
  };
}

/**
 * Checks a proposed model/tool attempt before it starts.
 *
 * @param usage - Current usage, including pending reservations.
 * @param limits - Maximum permitted usage and failure thresholds.
 * @param estimate - Token and cost reservation for the next attempt.
 */
export function canSpend(
  usage: BudgetUsage,
  limits: GovernanceLimits,
  estimate: Pick<BudgetUsage, 'tokens' | 'costUsd'> = {
    tokens: 0,
    costUsd: 0,
  }
): LimitDecision {
  if (usage.iterations >= limits.maxIterations) {
    return {
      allowed: false,
      reason: 'iterations',
    };
  }
  if (usage.tokens + estimate.tokens > limits.maxTokens) {
    return {
      allowed: false,
      reason: 'tokens',
    };
  }
  if (costExceeds(usage.costUsd + estimate.costUsd, limits.maxCostUsd)) {
    return {
      allowed: false,
      reason: 'cost',
    };
  }
  if (usage.consecutiveFailures >= limits.maxConsecutiveFailures) {
    return {
      allowed: false,
      reason: 'consecutive_failures',
    };
  }

  return { allowed: true };
}

/**
 * @param usage - Usage before admitting the attempt.
 * @param amount - Token and cost reservation to charge.
 */
export function spend(usage: BudgetUsage, amount: Pick<BudgetUsage, 'tokens' | 'costUsd'>): BudgetUsage {
  return {
    ...usage,
    iterations: usage.iterations + 1,
    tokens: usage.tokens + Math.max(0, amount.tokens),
    costUsd: usage.costUsd + Math.max(0, amount.costUsd),
  };
}

/**
 * @param usage - Usage whose consecutive failure count should be reset.
 */
export function recordSuccess(usage: BudgetUsage): BudgetUsage {
  return {
    ...usage,
    consecutiveFailures: 0,
  };
}

/**
 * @param usage - Usage whose consecutive failure count should be incremented.
 */
export function recordFailure(usage: BudgetUsage): BudgetUsage {
  return {
    ...usage,
    consecutiveFailures: usage.consecutiveFailures + 1,
  };
}
