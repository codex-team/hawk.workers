import type { PlanningServices } from '../services';
import type { StepHandler } from '../registry';
import { context, event, handler, invalid, last, MODEL, nonEmptyList, object, solutionOf, text } from '../shared';
import { isEvidence } from './inspect-source';

export const plan = (services: PlanningServices): StepHandler => handler(async (state, _, calls) => {
  const evidence = last(state, 'diagnosis')?.data;

  if (!isEvidence(evidence) || evidence.revision !== state.revision) {
    return invalid('Missing or stale diagnosis');
  }
  const addition = context(state);
  const expected = new Set([ evidence.id ]);

  if (addition) {
    expected.add(addition.id);
  }

  return calls.invoke({
    reserve: MODEL,
    execute: (signal, report) => services.plan({
      issue: state.input.id,
      evidence,
      context: addition,
    }, signal, report),
    check: reply => {
      if (reply.status === 'blocked') {
        return event('blocked', 'blocker', { reason: reply.reason });
      }
      if (reply.status === 'needs_context') {
        if (!('requests' in reply)) {
          return event(reply.status);
        }

        return nonEmptyList(reply.requests, text)
          ? event(reply.status, 'context-request', { requests: reply.requests.slice() })
          : invalid('Invalid context requests');
      }
      if (reply.status !== 'ready' || !object(reply.plan) || !solutionOf(reply.plan)) {
        return invalid('Invalid implementation plan');
      }
      const ids = reply.plan.evidenceIds;

      return Array.isArray(ids) && ids.length && Array.from(ids).every(id => typeof id === 'string' && expected.has(id))
        ? event('ready', 'plan', reply.plan)
        : invalid('Evidence mismatch');
    },
  });
});
