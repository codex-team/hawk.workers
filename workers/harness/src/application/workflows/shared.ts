import { isDeepStrictEqual } from 'util';
import type { Acceptance, Artifact, Input, Snapshot } from '../../domain/run/run';
import type { Reserve } from '../ports/calls';
import type { Decision, StepHandler } from './registry';

export const MODEL: Reserve = {
  type: 'model',
  tokens: 1000,
  costUsd: 1,
};
export const TOOL: Reserve = {
  type: 'tool',
  tokens: 0,
  costUsd: 0,
};
export const handler = (run: StepHandler['run']): StepHandler => ({
  timeoutMs: 30000,
  run,
});
export const action = (operation: string, requires: Reserve[] = [], step = operation): Decision =>
  ({
    kind: 'run',
    step,
    operation,
    requires,
  });
export const complete = (outcome: string): Decision => ({
  kind: 'complete',
  outcome,
});
export const invalid = (reason: string): Acceptance => ({
  kind: 'invalid',
  reason,
});
export const event = (name: string, kind?: string, data?: unknown): Acceptance =>
  ({
    kind: 'valid',
    event: name,
    artifacts: kind
      ? [ {
        kind,
        data,
      } ]
      : [],
  });
export const last = (state: Snapshot, kind: string): Artifact | undefined =>
  state.artifacts.filter(item => item.kind === kind).pop();
export const context = (state: Snapshot): Input | undefined => {
  for (const entry of state.history) {
    if (entry.kind === 'resume') {
      return entry.input;
    }
  }
};
export const waitFor = (state: Snapshot, extra?: Input): Decision =>
  extra?.data.text?.trim() && !context(state)
    ? {
      kind: 'wait',
      request: 'Additional context required',
    }
    : complete('context_missing');
export const canUse = (extra: Input | undefined, input: Input): boolean =>
  !!extra && isDeepStrictEqual(globalThis.structuredClone(extra), globalThis.structuredClone(input));
export const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

export const nonEmptyList = (value: unknown, valid: (item: unknown) => boolean): boolean => {
  if (!Array.isArray(value) || !value.length) {
    return false;
  }
  /** Unlike every(), iteration visits missing entries in sparse arrays. */
  for (const item of value) {
    if (!valid(item)) {
      return false;
    }
  }

  return true;
};

export const solutionOf = (plan: unknown): string | undefined => {
  if (!object(plan) || !object(plan.implementation) || !Array.isArray(plan.solutions)) {
    return;
  }
  const { recommendedSolutionId } = plan;
  const { changes, checks } = plan.implementation;
  const ids = new Set<string>();

  for (const solution of plan.solutions) {
    if (!object(solution) || !text(solution.id) || ids.has(solution.id)) {
      return;
    }
    ids.add(solution.id);
  }
  if (!text(recommendedSolutionId) || !ids.has(recommendedSolutionId)) {
    return;
  }
  if (nonEmptyList(changes, change => object(change) && text(change.file) && nonEmptyList(change.steps, text)) &&
    nonEmptyList(checks, check => object(check) && text(check.description) && text(check.expectedResult))) {
    return recommendedSolutionId;
  }
};
