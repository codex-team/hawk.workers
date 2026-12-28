import type { Snapshot, Input } from '../../../domain/run/run';
import type { WorkflowDefinition } from '../registry';
import type { PlanningServices } from '../services';
import { action, canUse, complete, last, MODEL, waitFor } from '../shared';
import { diagnose } from './diagnose';
import { inspectSource, isEvidence } from './inspect-source';
import { loadIssue } from './load-issue';
import { plan } from './plan';

const extraFor = (state: Snapshot, extra?: Input): Input | undefined => {
  const source = last(state, 'source')?.data;

  return isEvidence(source) && source.id !== extra?.id && source.text !== extra?.data.text ? extra : undefined;
};

export const fixPlanning = (services: PlanningServices): WorkflowDefinition => {
  const extra = globalThis.structuredClone(services.extra);

  return {
    name: 'fix-planning',
    required: ['load-issue', 'inspect-source', 'diagnose', 'plan'],
    steps: {
      'load-issue': loadIssue(services),
      'inspect-source': inspectSource(services),
      diagnose: { ...diagnose },
      plan: plan(services),
    },
    canResume: (state, input) => canUse(extraFor(state, extra), input),
    next: state => {
      const entry = state.history[state.history.length - 1];

      if (!entry) {
        if (state.refs.length) {
          return {
            kind: 'fail',
            outcome: 'invalid_transition',
          };
        }

        return action('load-issue');
      }
      if (entry.kind === 'resume') {
        return action('plan', [ MODEL ]);
      }
      switch (entry.event) {
        case 'issue': return action('inspect-source');
        case 'source': return action('diagnose');
        case 'diagnosis': return action('plan', [ MODEL ]);
        case 'ready': return complete('plan_ready');
        case 'denied': return {
          kind: 'fail',
          outcome: 'access_denied',
        };
        case 'missing': return complete('context_missing');
        case 'blocked': return complete('blocked');
        case 'needs_context': return waitFor(state, extraFor(state, extra));
        case 'transient_error':
          return entry.operation === 'load-issue' && entry.attempt === 1
            ? action('load-issue')
            : {
              kind: 'fail',
              outcome: 'step_error',
            };
        default: return {
          kind: 'fail',
          outcome: 'invalid_transition',
        };
      }
    },
  };
};
