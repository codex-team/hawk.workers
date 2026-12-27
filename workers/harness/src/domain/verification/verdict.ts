import type { CriterionId } from './criteria';

/** Verifier model's review of a patch */
export interface Review {
  criteria: Record<CriterionId, {
    status: 'pass' | 'fail' | 'unclear';
    reason: string;
  }>;
  /**
   * @todo agree on a shared format with the planner's feedback from #633
   */
  issues: {
    where: string;
    problem: string;
    fix: string;
  }[];
  missingInfo: string[];
  summary: string;
}

export type Verdict = 'approved' | 'rejected' | 'needs_context';

/**
 * Turns the model's review into a verdict:
 * - rejected: any criterion failed
 * - needs_context: nothing failed, but a criterion is unclear or information is missing
 * - approved: every criterion passed and no information is missing
 *
 * @param review - validated model review
 */
export function decideVerdict(review: Review): Verdict {
  const statuses = Object.values(review.criteria).map(({ status }) => status);

  if (statuses.includes('fail')) {
    return 'rejected';
  }

  return statuses.includes('unclear') || review.missingInfo.length > 0 ? 'needs_context' : 'approved';
}
