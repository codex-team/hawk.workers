import { event, handler, invalid, last, object } from '../shared';

export const finalize = handler(async state => {
  const patch = last(state, 'patch');
  const checks = last(state, 'checks');
  const review = last(state, 'review');

  if (!patch || !checks || !object(review?.data) || review.data.verdict !== 'approved' ||
    review.data.patchId !== patch.id || review.data.checkId !== checks.id) {
    return invalid('Missing approval for the checked patch');
  }

  return event('finalized', 'report', {
    patchId: patch.id,
    checkId: checks.id,
    reviewId: review.id,
  });
});
