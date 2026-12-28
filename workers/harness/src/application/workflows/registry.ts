import type { Acceptance, Failure, Input, Snapshot } from '../../domain/run/run';
import type { Calls, Reserve } from '../ports/calls';

export type Decision =
  | { kind: 'run'; step: string; operation: string; requires: Reserve[] }
  | { kind: 'wait'; request: string }
  | { kind: 'complete'; outcome: string }
  | { kind: 'fail'; outcome: Failure };

export interface StepHandler {
  timeoutMs: number;
  run(snapshot: Snapshot, signal: globalThis.AbortSignal, calls: Calls): Promise<Acceptance>;
}

export interface WorkflowDefinition {
  name: string;
  required: string[];
  steps: Record<string, StepHandler>;
  next(snapshot: Snapshot): Decision;
  canResume?(snapshot: Snapshot, input: Input): boolean;
}

const MAX_DELAY_MS = 2147483647;
const valid = (handler: StepHandler): boolean =>
  typeof handler?.run === 'function' && Number.isInteger(handler.timeoutMs) &&
  handler.timeoutMs > 0 && handler.timeoutMs <= MAX_DELAY_MS;

export const registry = (definitions: WorkflowDefinition[]): Map<string, WorkflowDefinition> => {
  const workflows = new Map<string, WorkflowDefinition>();

  for (const definition of definitions) {
    const { name, required, steps } = definition;
    const keys = Object.keys(steps);

    if (!name.trim() || workflows.has(name) || typeof definition.next !== 'function' ||
        !required.length || keys.length !== required.length || new Set(required).size !== required.length ||
        Array.from(required).some(key => !key?.trim() || !keys.includes(key) || !valid(steps[key]))) {
      throw new Error('Invalid workflow registration');
    }

    workflows.set(name, {
      name,
      required: required.slice(),
      next: definition.next.bind(definition),
      canResume: definition.canResume?.bind(definition),
      steps: Object.fromEntries(keys.map(key => {
        const handler = steps[key];

        return [key, {
          timeoutMs: handler.timeoutMs,
          run: handler.run.bind(handler),
        } ];
      })),
    });
  }

  return workflows;
};
