import { verify, VerifierInput } from '../../src/application/agents/verifier';

const input: VerifierInput = {
  issue: '',
  plan: '',
  source: '',
  patch: {
    id: 'patch-1',
    diff: '',
  },
  explanation: '',
  testResults: '',
  policies: '',
};

const issues = [ {
  where: 'src/user.ts:10-14',
  problem: 'The error is swallowed by an empty catch',
  fix: 'Handle the missing user',
} ];

/**
 * Verifies a fake model answer. By default, every criterion passes
 *
 * @param criteria - criterion statuses to override, e.g. { C1: 'fail' }
 * @param fields - other answer fields to override, e.g. { issues: null }
 */
function verifyAnswer(criteria: Record<string, unknown>, fields: Record<string, unknown> = {}): ReturnType<typeof verify> {
  const statuses = {
    C1: 'pass',
    C2: 'pass',
    C3: 'pass',
    C4: 'pass',
    C5: 'pass',
    C6: 'pass',
    ...criteria,
  };
  const answer = {
    criteria: Object.fromEntries(
      Object.entries(statuses).map(([id, status]) => [id, status && {
        status,
        reason: 'Reason',
      }])
    ),
    issues: [],
    missingInfo: [],
    summary: 'Summary',
    ...fields,
  };

  return verify({ generate: async () => answer }, input);
}

describe('Verification', () => {
  it('should approve when every criterion passes', async () => {
    expect((await verifyAnswer({})).verdict).toBe('approved');
  });

  it('should return the ID of the reviewed patch', async () => {
    expect((await verifyAnswer({})).patchId).toBe('patch-1');
  });

  it('should accept text with surrounding whitespace', async () => {
    expect((await verifyAnswer({}, { summary: 'Summary\n' })).verdict).toBe('approved');
  });

  it('should reject when only one criterion fails', async () => {
    expect((await verifyAnswer({ C2: 'fail' })).verdict).toBe('rejected');
  });

  it('should reject when a criterion fails, even if another is unclear', async () => {
    const { verdict } = await verifyAnswer({
      C1: 'unclear',
      C2: 'fail',
    });

    expect(verdict).toBe('rejected');
  });

  it('should reject when every criterion passes but there are issues', async () => {
    expect((await verifyAnswer({}, { issues })).verdict).toBe('rejected');
  });

  it('should reject and return the full review, even if information is missing', async () => {
    const missingInfo = [ 'Source of the caller' ];
    const { verdict, review } = await verifyAnswer({ C2: 'fail' }, {
      issues,
      missingInfo,
    });

    expect(verdict).toBe('rejected');
    expect(review).toMatchObject({
      criteria: {
        C2: {
          status: 'fail',
          reason: 'Reason',
        },
      },
      issues,
      missingInfo,
      summary: 'Summary',
    });
  });

  it('should need info when a criterion is unclear', async () => {
    expect((await verifyAnswer({ C1: 'unclear' })).verdict).toBe('needs_context');
  });

  it('should need info when information is missing', async () => {
    const { verdict } = await verifyAnswer({}, { missingInfo: [ 'Source of the caller' ] });

    expect(verdict).toBe('needs_context');
  });

  it.each([
    ['issues is null', {}, { issues: null } ],
    ['missingInfo is null', {}, { missingInfo: null } ],
    ['a criterion is missing', { C6: undefined }, {} ],
    ['a status is unknown', { C1: 'ok' }, {} ],
    ['there is an extra criterion', { C7: 'fail' }, {} ],
    ['an extra criterion is null', { C7: null }, {} ],
    ['text is blank', {}, { summary: ' ' } ],
    ['the model adds its own verdict', {}, { verdict: 'approved' } ],
  ])('should throw a validation error when %s', async (_case, criteria, fields) => {
    await expect(verifyAnswer(criteria, fields)).rejects.toMatchObject({ name: 'ValidationError' });
  });

  it('should throw a validation error when the answer is null', async () => {
    await expect(verify({ generate: async () => null }, input)).rejects.toMatchObject({ name: 'ValidationError' });
  });
});
