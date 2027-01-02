import type { Snapshot } from '../../../domain/run/run';
import type { StepHandler } from '../registry';
import type { CheckInput, Checks, ImplementationServices, Review } from '../services';
import { context, event, handler, invalid, last, MODEL, object, text, TOOL } from '../shared';

const currentPatch = (state: Snapshot): CheckInput | undefined => {
  const patch = last(state, 'patch');

  if (patch && text(patch.data)) {
    return {
      patch: {
        id: patch.id,
        diff: patch.data,
      },
      revision: state.revision,
      name: 'render-without-stack',
    };
  }
};

const matches = (input: CheckInput, result: unknown): result is Checks =>
  object(result) && result.patchId === input.patch.id && result.revision === input.revision &&
  result.name === input.name && (result.status === 'passed' || result.status === 'failed' || result.status === 'environment_error');

export const runChecks = (services: ImplementationServices): StepHandler => handler(async (state, _, calls) => {
  const input = currentPatch(state);

  if (!input) {
    return invalid('Missing patch');
  }

  return calls.invoke({
    reserve: TOOL,
    execute: (signal, report) => services.checks(globalThis.structuredClone(input), signal, report),
    check: result => {
      if (!matches(input, result)) {
        return invalid('Missing or stale check result');
      }

      return event(result.status === 'failed' ? 'failed_check' : result.status, 'checks', result);
    },
  });
});

export const acceptsApproval = (checks: Checks, checkId: string, review: Review): boolean =>
  checks.status === 'passed' && review.verdict === 'approved' && review.patchId === checks.patchId &&
  review.checkId === checkId && Array.isArray(review.issues) && review.issues.length === 0;

export const reviewPatch = (services: ImplementationServices): StepHandler => handler(async (state, _, calls) => {
  const input = currentPatch(state);
  const check = last(state, 'checks');
  const checks = check?.data;

  if (!input || !matches(input, checks) || checks.status !== 'passed') {
    return invalid('The required check must pass for this patch');
  }
  const checkId = check.id;
  const review = {
    ...input,
    checkId,
    checks,
    plan: state.selected[0].data,
    context: context(state),
  };

  return calls.invoke({
    reserve: MODEL,
    execute: (signal, report) => services.review(globalThis.structuredClone(review), signal, report),
    check: reply => {
      if (reply.patchId !== input.patch.id || reply.checkId !== checkId || !Array.isArray(reply.issues) ||
        (reply.verdict !== 'needs_context' && reply.verdict !== 'rejected' && !acceptsApproval(checks, checkId, reply))) {
        return invalid('Stale or inconsistent review');
      }

      return event(reply.verdict, 'review', reply);
    },
  });
});
