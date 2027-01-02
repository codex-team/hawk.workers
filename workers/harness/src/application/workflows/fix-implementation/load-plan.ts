import { event, handler, invalid, solutionOf } from '../shared';

export const loadPlan = handler(async state => {
  const [ plan ] = state.selected;

  if (state.selected.length !== 1 || plan.workflow !== 'fix-planning' || plan.outcome !== 'plan_ready' ||
      plan.kind !== 'plan' || !state.input.data.solution || solutionOf(plan.data) !== state.input.data.solution) {
    return invalid('Select an implemented solution from a completed plan');
  }

  return event('loaded');
});
