import type { StepHandler } from '../registry';
import type { ImplementationServices } from '../services';
import { event, handler, invalid, last, MODEL, text } from '../shared';

export const implement = (services: ImplementationServices): StepHandler => handler(async (state, _, calls) => {
  const previous = last(state, 'patch')?.data;
  const feedback = state.artifacts[state.artifacts.length - 1]?.data;
  const { data: plan } = state.selected[0];

  return calls.invoke({
    reserve: MODEL,
    execute: (signal, report) => services.implement({
      plan,
      previous: text(previous) ? previous : undefined,
      feedback,
    }, signal, report),
    check: diff => {
      if (!text(diff)) {
        return invalid('Empty patch');
      }

      return previous === diff ? event('unchanged') : event('patched', 'patch', diff);
    },
  });
});
