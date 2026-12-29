import type { Submission } from '../src/domain/run/run';
import { Gate, RunFailure, ZERO } from '../src/application/ports/calls';
import type { Checks, ImplementationServices, PlanReply, PlanningServices, Review } from '../src/application/workflows/services';

export const request: Submission = {
  key: 'planning',
  workflow: 'fix-planning',
  revision: 'demo-v1',
  input: {
    id: 'missing-stack',
    data: { project: 'local' },
  },
};
export const extra = {
  id: 'example',
  data: { text: 'Example event with no backtrace property' },
};
export const samplePlan = {
  solutions: [ {
    id: 'guard',
    summary: 'Guard backtrace lookup',
    rationale: 'Some events omit backtrace',
    risks: [],
  } ],
  recommendedSolutionId: 'guard',
  evidenceIds: [ 'source' ],
  implementation: {
    changes: [
      {
        file: 'slack/templates/event.ts',
        steps: [ 'Check backtrace before calling find in the Slack template' ],
      },
      {
        file: 'loop/templates/event.ts',
        steps: [ 'Check backtrace before calling find in the Loop template' ],
      },
    ],
    checks: [ {
      description: 'Render an event without a backtrace in Slack and Loop',
      expectedResult: 'Both messages render without a code block',
    } ],
  },
};
export const ready: PlanReply = {
  status: 'ready',
  plan: samplePlan,
};
export const charge = {
  inputTokens: 400,
  outputTokens: 132,
  tokens: 532,
  costUsd: 0.65,
};

export const selection = (taskId: string, id: string): Submission => ({
  key: 'implementation',
  workflow: 'fix-implementation',
  revision: request.revision,
  taskId,
  refs: [ id ],
  input: {
    id: 'choice',
    data: { solution: 'guard' },
  },
});

interface Script {
  reads?: Array<'issue' | 'denied' | 'permanent_error' | 'transient_error'>;
  plans?: PlanReply[];
  patches?: string[];
  checks?: Checks['status'][];
  reviews?: Review['verdict'][];
  available?: number;
  denyChecks?: boolean;
}

const sequence = <T>(values: T[]): (() => T) => {
  const queue = values.slice();

  return () => {
    if (!queue.length) {
      throw new Error('Unexpected fixture call');
    }

    return queue.shift();
  };
};

const DEFAULT_ATTEMPTS = 8;

/** @param script - Ordered offline responses and admission limits for this session. */
export const makeDemo = (script: Script = {}): {
  services: PlanningServices & ImplementationServices;
  createGate: () => Gate;
  seen: string[];
} => {
  const read = sequence<Script['reads'][number]>(script.reads ?? [ 'issue' ]);
  const plan = sequence(script.plans ?? [ ready ]);
  const patch = sequence(script.patches ?? [ 'guard stack lookup' ]);
  const checks = sequence<Checks['status']>(script.checks ?? [ 'passed' ]);
  const review = sequence<Review['verdict']>(script.reviews ?? [ 'approved' ]);
  const seen: string[] = [];
  const services: PlanningServices & ImplementationServices = {
    extra,
    read: async () => {
      seen.push('read');

      return read();
    },
    source: async revision => {
      seen.push('source');

      return {
        revision,
        id: 'source',
        text: 'event.payload.backtrace.find(frame => !!frame.sourceCode)',
        diagnosis: 'Slack and Loop call find when backtrace is missing',
      };
    },
    plan: async (input, _, report) => {
      seen.push(input.context ? 'plan+context' : 'plan');
      report(charge);

      return globalThis.structuredClone(plan());
    },
    implement: async (input, _, report) => {
      seen.push(input.previous ? 'rewrite' : 'implement');
      report(charge);

      return patch();
    },
    checks: async (input, _, report) => {
      seen.push('checks');
      report(ZERO);

      return {
        status: checks(),
        patchId: input.patch.id,
        name: input.name,
        revision: input.revision,
      };
    },
    review: async (input, _, report) => {
      seen.push(input.context ? 'review+context' : 'review');
      report(charge);

      return {
        patchId: input.patch.id,
        checkId: input.checkId,
        verdict: review(),
        issues: [],
      };
    },
  };
  const createGate = (): Gate => {
    const available = script.available ?? DEFAULT_ATTEMPTS;
    let used = 0;

    return {
      fits: path => used + path.length <= available,
      authorize: async () => {
        if (script.denyChecks) {
          throw new RunFailure('access_denied');
        }
      },
      beginAttempt: async () => {
        if (used >= available) {
          throw new RunFailure('budget_exhausted');
        }

        return ++used;
      },
      finishAttempt: async () => undefined,
    };
  };

  return {
    services,
    seen,
    createGate,
  };
};
