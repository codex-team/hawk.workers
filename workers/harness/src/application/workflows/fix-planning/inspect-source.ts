import type { Evidence, PlanningServices } from '../services';
import type { StepHandler } from '../registry';
import { event, handler, invalid, object, text } from '../shared';

export const isEvidence = (value: unknown): value is Evidence =>
  object(value) && text(value.id) && text(value.text) && text(value.revision) && typeof value.diagnosis === 'string';

export const inspectSource = (services: PlanningServices): StepHandler => handler(async (state, signal) => {
  const source = await services.source(state.revision, signal);

  return isEvidence(source) && source.revision === state.revision
    ? event('source', 'source', source)
    : invalid('Invalid source evidence');
});
