import type { Input, Snapshot } from '../../../domain/run/run';
import type { Decision, WorkflowDefinition } from '../registry';
import type { ImplementationServices } from '../services';
import { action, canUse, complete, last, MODEL, object, TOOL, waitFor } from '../shared';
import { finalize } from './finalize';
import { implement } from './implement';
import { loadPlan } from './load-plan';
import { reviewPatch, runChecks } from './verify';

const write = (): Decision => action('implement', [MODEL, TOOL, MODEL]);
const testPatch = (): Decision => action('run-checks', [TOOL, MODEL], 'verify');
const review = (): Decision => action('review-patch', [ MODEL ], 'verify');

const extraFor = (state: Snapshot, extra?: Input): Input | undefined => {
  const patch = last(state, 'patch');

  return patch && patch.id !== extra?.id && patch.data !== extra?.data.text ? extra : undefined;
};

export const fixImplementation = (services: ImplementationServices): WorkflowDefinition => {
  const extra = globalThis.structuredClone(services.extra);

  return {
    name: 'fix-implementation',
    required: ['load-plan', 'implement', 'run-checks', 'review-patch', 'finalize'],
    steps: {
      'load-plan': { ...loadPlan },
      implement: implement(services),
      'run-checks': runChecks(services),
      'review-patch': reviewPatch(services),
      finalize: { ...finalize },
    },
    canResume: (state, input) => canUse(extraFor(state, extra), input),
    next: state => {
      const entry = state.history[state.history.length - 1];

      if (!entry) {
        return action('load-plan');
      }
      if (entry.kind === 'resume') {
        return review();
      }
      switch (entry.event) {
        case 'loaded': return write();
        case 'patched': return testPatch();
        case 'passed': return review();
        case 'approved': return action('finalize');
        case 'finalized': return complete('verified');
        case 'failed_check':
        case 'rejected':
          return state.artifacts.filter(item => item.kind === 'patch').length === 1 ? write() : complete('rejected');
        case 'unchanged': return complete('rejected');
        case 'environment_error': {
          const id = last(state, 'patch')?.id;
          const failures = state.artifacts.filter(item => item.kind === 'checks' && object(item.data) &&
            item.data.patchId === id && item.data.status === 'environment_error');

          return failures.length === 1
            ? testPatch()
            : {
              kind: 'fail',
              outcome: 'step_error',
            };
        }
        case 'needs_context': return waitFor(state, extraFor(state, extra));
        default: return {
          kind: 'fail',
          outcome: 'invalid_transition',
        };
      }
    },
  };
};
