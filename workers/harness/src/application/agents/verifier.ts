import { readFileSync } from 'fs';
import { join } from 'path';
import * as yup from 'yup';
import { CRITERIA } from '../../domain/verification/criteria';
import { decideVerdict, Review, Verdict } from '../../domain/verification/verdict';

/**
 * Data the verifier model receives to review one patch:
 * - issue: error message and stack trace from Hawk
 * - plan: fix plan from the planner
 * - source: repository code around the change
 * - patch: diff from the implementer and the ID of this exact version
 * - explanation: implementer's description of the fix
 * - testResults: test output from the sandbox
 * - policies: repository rules, empty if there are none
 */
export interface VerifierInput {
  issue: string;
  /**
   * @todo use FixPlan from planner.ts after #633 is merged
   */
  plan: string;
  source: string;
  patch: {
    id: string;
    diff: string;
  };
  /**
   * @todo define a type together with the implementer output
   */
  explanation: string;
  /**
   * @todo replace the raw log with structured check results
   */
  testResults: string;
  policies: string;
}

/**
 * AI model that reviews the patch
 * - generate: sends the prompt and context to the model and returns its unvalidated answer
 *
 * @todo move to ports/model.ts and share with the planner after #633 and #635 are merged
 */
export interface VerifierModel {
  generate(request: { systemPrompt: string; context: string }): Promise<unknown>;
}

const instructions = readFileSync(join(__dirname, 'verifier.md'), 'utf8');
const criteria = Object.entries(CRITERIA)
  .map(([id, description]) => `- ${id}: ${description}`)
  .join('\n');

const SYSTEM_PROMPT = `${instructions}\n${criteria}`;

const text = yup.string().required()
  .matches(/\S/, 'Must contain non-whitespace characters');

const criterionSchema = yup.object({
  status: yup.string().oneOf(['pass', 'fail', 'unclear'])
    .required(),
  reason: text,
}).noUnknown()
  .required();

const reviewSchema = yup.object({
  criteria: yup.object(
    Object.fromEntries(Object.keys(CRITERIA).map((id) => [id, criterionSchema]))
  ).noUnknown()
    .required(),
  issues: yup.array().of(yup.object({
    where: text,
    problem: text,
    fix: text,
  }).noUnknown()
    .required())
    .defined()
    .nullable(false),
  missingInfo: yup.array().of(text)
    .defined()
    .nullable(false),
  summary: text,
}).noUnknown()
  .required();

/**
 * Reviews a patch with one model call and decides the verdict.
 *
 * @todo redact and wrap untrusted input with wrapUntrusted() after #635 is merged
 *
 * @param model - model that did not write the patch
 * @param input - context prepared by the workflow
 */
export async function verify(
  model: VerifierModel,
  input: VerifierInput
): Promise<{ patchId: string; verdict: Verdict; review: Review }> {
  const patchId = input.patch.id;
  const output = await model.generate({
    systemPrompt: SYSTEM_PROMPT,
    context: JSON.stringify(input),
  });
  const review = await reviewSchema.validate(output, { strict: true }) as Review;

  return {
    patchId,
    verdict: decideVerdict(review),
    review,
  };
}
