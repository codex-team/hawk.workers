import type { PlanningServices } from '../services';
import type { StepHandler } from '../registry';
import { event, handler } from '../shared';

export const loadIssue = (services: PlanningServices): StepHandler => handler(async (state, signal) => {
  const result = await services.read(state.input.id, signal);

  if (result === 'transient_error' || result === 'permanent_error') {
    return {
      kind: result,
      reason: 'Issue read failed',
    };
  }

  return result === 'issue' ? event('issue', 'issue', state.input.id) : event('denied');
});
