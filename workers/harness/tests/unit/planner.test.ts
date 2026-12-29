import { ValidationError } from 'yup';
import { FixPlan, Planner, PlannerInput, PLANNER_SYSTEM_PROMPT } from '../../src/application/agents/planner';
import { Model } from '../../src/application/ports/model';

describe('Planner', () => {
  const maxTokens = 512;
  const usage = {
    inputTokens: 120,
    outputTokens: 42,
    costUsd: 0.001,
  };
  let input: PlannerInput;
  let plan: FixPlan;
  let generate: jest.MockedFunction<Model['generate']>;
  let reportUsage: jest.Mock;
  let planner: Planner;

  beforeEach(() => {
    input = {
      issue: {
        id: 'issue-1',
        message: 'Cannot read name of null',
      },
      repository: {
        owner: 'team',
        name: 'app',
        revision: 'abc123',
      },
      diagnosis: {
        summary: 'User can be null',
        evidenceIds: [ 'e1' ],
      },
      evidence: [ {
        id: 'e1',
        source: 'src/user.ts',
        excerpt: 'return user.name;',
      } ],
    };
    plan = {
      solutions: [ {
        id: 'guard',
        summary: 'Guard missing user',
        rationale: 'Avoid null access',
        risks: [],
      } ],
      recommendedSolutionId: 'guard',
      evidenceIds: [ 'e1' ],
      implementation: {
        changes: [ {
          file: 'src/user.ts',
          steps: [ 'Return an empty string for a missing user' ],
        } ],
        checks: [ {
          description: 'Pass a null user',
          expectedResult: 'Returns an empty string',
        } ],
      },
    };
    generate = jest.fn().mockResolvedValue({
      output: {
        status: 'ready',
        plan,
      },
      usage,
    });
    reportUsage = jest.fn();
    planner = new Planner({ generate });
  });

  const run = (): ReturnType<Planner['plan']> => planner.plan(input, maxTokens, reportUsage);

  it('makes one request with the supplied context and token limit and reports usage once', async () => {
    await expect(run()).resolves.toEqual({
      output: {
        status: 'ready',
        plan,
      },
      usage,
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith({
      systemPrompt: PLANNER_SYSTEM_PROMPT,
      context: JSON.stringify(input),
      maxTokens,
    });
    expect(reportUsage).toHaveBeenCalledTimes(1);
    expect(reportUsage).toHaveBeenCalledWith(usage);
  });

  it.each([
    {
      status: 'needs_context',
      requests: [ 'Provide the user type' ],
    },
    {
      status: 'blocked',
      reason: 'The failure is outside this repository',
    },
  ])('preserves the $status result without reporting null usage', async (output) => {
    generate.mockResolvedValue({
      output,
      usage: null,
    });
    await expect(run()).resolves.toEqual({
      output,
      usage: null,
    });
    expect(reportUsage).not.toHaveBeenCalled();
  });

  it('reports paid usage even when output validation fails', async () => {
    generate.mockResolvedValue({
      output: { status: 'ready' },
      usage,
    });
    await expect(run()).rejects.toThrow(ValidationError);
    expect(reportUsage).toHaveBeenCalledTimes(1);
    expect(reportUsage).toHaveBeenCalledWith(usage);
  });

  it('validates against the evidence sent before the model call completes', async () => {
    const pending = run();

    input.evidence[0].id = 'replacement';
    await expect(pending).resolves.toMatchObject({ output: { status: 'ready' } });
  });

  it('rejects evidence added only after the request was sent', async () => {
    plan.evidenceIds = [ 'replacement' ];
    const pending = run();

    input.evidence[0].id = 'replacement';
    await expect(pending).rejects.toThrow(/unknown evidence: replacement/);
  });

  it('rejects duplicate solution IDs even when the summaries differ', async () => {
    plan.solutions.push({
      ...plan.solutions[0],
      summary: 'Use optional chaining',
    });
    await expect(run()).rejects.toThrow(/Solution IDs must be unique/);
  });

  it('rejects a recommendation outside the proposed solutions', async () => {
    plan.recommendedSolutionId = 'unknown';
    await expect(run()).rejects.toThrow(/Recommended solution does not exist/);
  });

  it('rejects more than three distinct solutions', async () => {
    for (const id of ['a', 'b', 'c']) {
      plan.solutions.push({
        ...plan.solutions[0],
        id,
      });
    }
    await expect(run()).rejects.toThrow(ValidationError);
  });

  it.each([
    { reason: 'Missing status' },
    { status: 'unknown' },
    {
      status: 'needs_context',
      requests: [],
    },
    {
      status: 'blocked',
      reason: 'Outside scope',
      extra: true,
    },
    {
      status: 'blocked',
      reason: 42,
    },
  ])('rejects invalid output %j', async (output) => {
    generate.mockResolvedValue({
      output,
      usage: null,
    });
    await expect(run()).rejects.toThrow(ValidationError);
  });

  it('accepts a non-blank step with leading spaces and a trailing newline', async () => {
    const step = '  Add a null check\n';

    plan.implementation.changes[0].steps = [ step ];
    await expect(run()).resolves.toMatchObject({ output: { status: 'ready' } });
  });

  it('rejects a whitespace-only step', async () => {
    plan.implementation.changes[0].steps = [ ' \t\n' ];
    await expect(run()).rejects.toThrow(ValidationError);
  });

  it.each([
    '/tmp/main.ts',
    'C:\\temp\\main.ts',
    'C:main.ts',
    '\\\\server\\share\\main.ts',
    'src/../../main.ts',
    'src\\..\\..\\main.ts',
    '..',
    '.',
  ])('rejects invalid repository path %s', async (file) => {
    plan.implementation.changes[0].file = file;
    await expect(run()).rejects.toThrow(/repository-relative path/);
  });
});
