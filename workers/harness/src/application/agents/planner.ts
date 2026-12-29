import { readFileSync } from 'fs';
import { join } from 'path';
import * as yup from 'yup';
import { Model, ModelResponse, ModelUsage } from '../ports/model'
import { posix, win32 } from 'path';



export interface PlanningEvidence {
  id: string;
  source: string;
  excerpt: string;
}

export interface FixSolution {
  id: string;
  summary: string;
  rationale: string;
  risks: string[];
}

export interface FixPlan {
  solutions: FixSolution[];
  recommendedSolutionId: string;
  evidenceIds: string[];

  implementation: {
    changes: {
      file: string;
      steps: string[];
    }[];

    checks: {
      description: string;
      expectedResult: string;
    }[];
  };
}

export interface PlannerInput {
  issue: {
    id: string;
    message: string;
    stackTrace?: string;
    release?: string;
  };
  repository: {
    owner: string;
    name: string;
    revision: string;
  };
  diagnosis: {
    summary: string;
    evidenceIds: readonly string[];
  };
  evidence: readonly PlanningEvidence[];
  feedback?: {
    previousPlan: FixPlan;
    reason: string;
  };
}

export type PlannerOutput =
  | { status: 'ready'; plan: FixPlan }
  | { status: 'needs_context'; requests: string[] }
  | { status: 'blocked'; reason: string };

export interface PlannerModelRequest {
  systemPrompt: string;
  context: string;
}
const MAX_SOLUTIONS = 3;

/* Keep short schema declarations on one line for readability. */
/* eslint-disable newline-per-chained-call */

const nonEmptyString = yup.string().required().matches(/\S/, 'Must contain non-whitespace characters');
const stringList = yup.array().of(nonEmptyString).defined().nullable(false);

const solutionSchema = yup.object({
  id: nonEmptyString,
  summary: nonEmptyString,
  rationale: nonEmptyString,
  risks: stringList,
}).noUnknown(true).required();

const repositoryPath = nonEmptyString.test(
  'repository-relative-path',
  'File must be a repository-relative path',
  (value) => {
    if (!value || win32.isAbsolute(value) || /^[a-z]:/i.test(value)) {
      return false;
    }

    const normalized = posix.normalize(value.replace(/\\/g, '/'));

    return normalized !== '.'
      && normalized !== '..'
      && !normalized.startsWith('../');
  }
);

const changeSchema = yup.object({
  file: repositoryPath,
  steps: yup.array().of(nonEmptyString).min(1).required(),
}).noUnknown(true).required();

const checkSchema = yup.object({
  description: nonEmptyString,
  expectedResult: nonEmptyString,
}).noUnknown(true).required();

const planSchema = yup.object({
  solutions: yup.array().of(solutionSchema).min(1).max(MAX_SOLUTIONS).required(),
  recommendedSolutionId: nonEmptyString,
  evidenceIds: yup.array().of(nonEmptyString).min(1).required(),
  implementation: yup.object({
    changes: yup.array().of(changeSchema).min(1).required(),
    checks: yup.array().of(checkSchema).min(1).required(),
  }).noUnknown(true).required(),
}).noUnknown(true);

const readyOutputSchema = yup.object({
  status: yup.string().oneOf([ 'ready' ]).required(),
  plan: planSchema.required(),
}).noUnknown(true);

const needsContextOutputSchema = yup.object({
  status: yup.string().oneOf([ 'needs_context' ]).required(),
  requests: yup.array().of(nonEmptyString).min(1).required(),
}).noUnknown(true);

const blockedOutputSchema = yup.object({
  status: yup.string().oneOf([ 'blocked' ]).required(),
  reason: nonEmptyString,
}).noUnknown(true);

/* eslint-enable newline-per-chained-call */

export const PLANNER_SYSTEM_PROMPT = readFileSync(join(__dirname, 'planner.md'), 'utf8').trim();

/**
 * Selects the strict Yup schema for a planner status.
 *
 * @param value - untrusted model output
 */
function outputSchema(value: unknown): yup.Schema<unknown> {
  if (typeof value !== 'object' || value === null) {
    return yup.mixed().test(
      'planner-output',
      'Planner output must be an object',
      () => false
    );
  }

  switch ((value as { status?: unknown }).status) {
    case 'ready': return readyOutputSchema;
    case 'needs_context': return needsContextOutputSchema;
    case 'blocked': return blockedOutputSchema;
    default:
      return yup.mixed().test(
        'planner-status',
        'Planner output has an unsupported status',
        () => false
      );
  }
}

/**
 * Validates the model shape and the references that depend on planner input.
 *
 * @param value - untrusted model output
 * @param input - context supplied to the model
 */
async function validateOutput(value: unknown, evidenceIds: ReadonlySet<string>): Promise<PlannerOutput> {
  const output = await outputSchema(value).validate(value, {
    abortEarly: false,
    strict: true,
  }) as PlannerOutput;

  if (output.status !== 'ready') {
    return output;
  }

  const solutionIds = new Set(output.plan.solutions.map((solution) => solution.id));

  if (solutionIds.size !== output.plan.solutions.length) {
    throw new Error('Solution IDs must be unique');
  }

  if (!solutionIds.has(output.plan.recommendedSolutionId)) {
    throw new Error('Recommended solution does not exist in the proposed solutions');
  }

  const unknownEvidenceId = output.plan.evidenceIds.find((id) => !evidenceIds.has(id));

  if (unknownEvidenceId !== undefined) {
    throw new Error(`Plan references unknown evidence: ${unknownEvidenceId}`);
  }

  return output;
}

/** Produces one fix-planning result from context prepared by the workflow. */
export class Planner {
  constructor(private readonly model: Model) {}

  /**
   * Calls the model once and validates its planning result.
   *
   * @param input - context prepared by earlier fix-planning stages
   */
  public async plan(input: PlannerInput, maxTokens: number, reportUsage: (usage: ModelUsage) => void): Promise<ModelResponse<PlannerOutput>> {
    const evidenceIds = new Set(input.evidence.map(evidence => evidence.id));

    const response = await this.model.generate({
      systemPrompt: PLANNER_SYSTEM_PROMPT,
      context: JSON.stringify(input),
      maxTokens,
    });

    if (response.usage !== null) {
      reportUsage(response.usage);
    }

    return {
      ...response,
      output: await validateOutput(response.output, evidenceIds),
    };
  }
}