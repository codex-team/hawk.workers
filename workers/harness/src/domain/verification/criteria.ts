/** Criteria every patch must meet */
export const CRITERIA = {
  C1: 'Targets the root cause of this exact error',
  C2: 'Does not hide the error, for example with an empty catch or a weakened test',
  C3: 'The new code produces the result expected by the plan',
  C4: 'Does not break other behavior',
  C5: 'Minimal, in scope and follows the supplied repository policies',
  C6: 'The implementer\'s explanation matches the actual code changes',
} as const;

export type CriterionId = keyof typeof CRITERIA;
