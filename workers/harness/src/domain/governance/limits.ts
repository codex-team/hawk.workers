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

const NANOS_PER_USD = 1_000_000_000;

/**
 * Convert each operand before doing arithmetic.
 *
 * @param usd - Nonnegative dollars at nanodollar precision.
 */
export function nanos(usd: number): number {
  const units = Math.round(usd * NANOS_PER_USD);

  if (!Number.isFinite(usd) || usd < 0 || !Number.isSafeInteger(units) ||
    Math.abs(units / NANOS_PER_USD - usd) > Number.EPSILON * usd) {
    throw new Error('Invalid cost: expected nonnegative USD at nanodollar precision');
  }

  return units;
}

/**
 * Replace an outstanding reservation or add a new charge.
 *
 * @param total - Current run cost including reservations.
 * @param charge - New charge in dollars.
 * @param reserved - Previously reserved cost to release.
 */
export function updateCost(total: number, charge: number, reserved = 0): number {
  const units = nanos(total) - nanos(reserved) + nanos(charge);
  const usd = units / NANOS_PER_USD;

  if (nanos(usd) !== units) {
    throw new Error('Cost outside supported range');
  }

  return usd;
}

/** Initial usage for a new run. */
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
  if (nanos(estimate.costUsd) > nanos(limits.maxCostUsd) - nanos(usage.costUsd)) {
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
    costUsd: updateCost(usage.costUsd, amount.costUsd),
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
