import { BudgetUsage, canSpend, createBudget, DEFAULT_LIMITS } from '../../src/domain/governance/limits';

describe('limits', () => {
  it.each([
    [ { iterations: 8 }, 'iterations'],
    [ { tokens: 100001 }, 'tokens'],
    [ { costUsd: 6 }, 'cost'],
    [ { consecutiveFailures: 3 }, 'consecutive_failures'],
  ])('denies exhausted usage %s', (usage, reason) => {
    expect(canSpend({
      ...createBudget(),
      ...usage as Partial<BudgetUsage>,
    }, DEFAULT_LIMITS)).toEqual({
      allowed: false,
      reason,
    });
  });
  it('allows an unused budget', () => {
    expect(canSpend(createBudget(), DEFAULT_LIMITS)).toEqual({ allowed: true });
  });
  it('allows the exact remaining decimal cost', () => {
    expect(canSpend({
      ...createBudget(),
      costUsd: 0.1,
    }, {
      ...DEFAULT_LIMITS,
      maxCostUsd: 0.3,
    }, {
      tokens: 0,
      costUsd: 0.2,
    })).toEqual({ allowed: true });
  });
  it('rejects a real cost excess', () => {
    expect(canSpend({
      ...createBudget(),
      costUsd: 0.1,
    }, {
      ...DEFAULT_LIMITS,
      maxCostUsd: 0.3,
    }, {
      tokens: 0,
      costUsd: 0.20001,
    })).toEqual({
      allowed: false,
      reason: 'cost',
    });
  });
});
