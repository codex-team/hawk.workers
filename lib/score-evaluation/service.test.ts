import { Collection, Db, MongoClient, ObjectID } from 'mongodb';
import createLogger from '../logger';
import migration from '../../migrations/20261213212641-add-score-evaluation-indexes.js';
import {
  BASELINE_EVALUATOR_ID,
  baselineEvaluator,
  EvaluationError,
  Evaluator,
  ScoreEvaluationStore,
  SCORE_EVALUATIONS_COLLECTION,
  ScoreEvaluation,
  ScoreEvaluationService
} from './index';

let store: ScoreEvaluationStore;
let service: ScoreEvaluationService;
let client: MongoClient;
let db: Db;
let evaluations: Collection<ScoreEvaluation>;
const projectId = new ObjectID().toHexString();
const key = {
  projectId,
  groupId: new ObjectID(),
  runAt: 3600,
};
const logger = createLogger();

/**
 * Configure the service with the test store and selected evaluators.
 *
 * @param evaluators - Test scoring functions by ID
 */
function configureService(evaluators: Record<string, Evaluator>): void {
  service = new ScoreEvaluationService(store, evaluators, logger);
}

/**
 * Seed an evaluation with the assigned evaluator IDs.
 *
 * @param primaryEvaluatorId - Primary evaluator ID
 * @param shadowEvaluatorIds - Shadow evaluator IDs
 * @returns {Promise<ScoreEvaluation>} The seeded evaluation
 */
function seedEvaluation(primaryEvaluatorId: string = BASELINE_EVALUATOR_ID, shadowEvaluatorIds: string[] = []): Promise<ScoreEvaluation> {
  return store.getOrCreate(key, () => ({
    primaryEvaluatorId,
    shadowEvaluatorIds,
  }));
}

beforeAll(async () => {
  logger.silent = true;
  client = await MongoClient.connect(process.env.MONGO_URL, {
    useNewUrlParser: true,
    useUnifiedTopology: true,
  });
  db = client.db(`score-evaluation-${new ObjectID().toHexString()}`);
  await migration.up(db);
  evaluations = db.collection(SCORE_EVALUATIONS_COLLECTION);
  store = new ScoreEvaluationStore(db);
});

afterAll(async () => {
  await db?.dropDatabase();
  await client?.close();
});

beforeEach(async () => {
  configureService({ [BASELINE_EVALUATOR_ID]: baselineEvaluator });
  await evaluations.deleteMany({});
  await db.collection(`events:${projectId}`).deleteMany({});
});

it('should save only the requested baseline score', async () => {
  const shadow = jest.fn(() => 1);

  configureService({
    [BASELINE_EVALUATOR_ID]: baselineEvaluator,
    shadow,
  });
  const evaluation = await seedEvaluation(BASELINE_EVALUATOR_ID, [ 'shadow' ]);
  const groups = db.collection(`events:${projectId}`);
  const group = {
    _id: key.groupId,
    priority: {
      score: 0.1,
      runAt: 1,
    },
  };

  await groups.insertOne(group);
  const result = await service.evaluate(evaluation, BASELINE_EVALUATOR_ID);

  expect(result).toEqual({
    evaluatorId: BASELINE_EVALUATOR_ID,
    score: 0,
  });
  expect((await store.find(key)).results).toEqual([ result ]);
  expect(shadow).not.toHaveBeenCalled();
  expect(await groups.findOne({})).toEqual(group);
});

it('should reject an unassigned evaluator', async () => {
  const other = jest.fn(() => 1);

  configureService({
    [BASELINE_EVALUATOR_ID]: baselineEvaluator,
    other,
  });
  const evaluation = await seedEvaluation();

  await expect(service.evaluate(evaluation, 'other')).rejects.toThrow(/not assigned/);
  expect(other).not.toHaveBeenCalled();
  expect(await store.find(key)).toEqual(evaluation);
});

it('should reject an unregistered evaluator', async () => {
  const evaluation = await seedEvaluation('missing');

  await expect(service.evaluate(evaluation, 'missing')).rejects.toThrow(/unregistered/);
  expect(await store.find(key)).toEqual(evaluation);
});

it.each([NaN, Infinity, -Infinity, -0.01, 1.01, '0.5', null, undefined, { score: 0.5 } ])(
  'should record INVALID_SCORE for %p', async value => {
    configureService({ invalid: () => value as number });
    const evaluation = await seedEvaluation('invalid');
    const result = await service.evaluate(evaluation, 'invalid');

    expect(result).toEqual({
      evaluatorId: 'invalid',
      failure: 'INVALID_SCORE',
    });
    expect((await store.find(key)).results).toEqual([ result ]);
  }
);

it('should record only EVALUATOR_ERROR for an unexpected exception', async () => {
  configureService({
    broken: () => {
      throw Object.assign(new Error('private evaluator message'), {
        code: 'TIMEOUT',
        payload: 'private event payload',
      });
    },
  });
  const evaluation = await seedEvaluation('broken');
  const result = await service.evaluate(evaluation, 'broken');

  expect(result).toEqual({
    evaluatorId: 'broken',
    failure: 'EVALUATOR_ERROR',
  });
  expect((await store.find(key)).results).toEqual([ result ]);
});

it.each(['TIMEOUT', 'UNAVAILABLE'] as const)('should record and reuse %s', async code => {
  const evaluateScore = jest.fn(() => {
    throw Object.assign(new EvaluationError(code), {
      message: 'private dependency message',
      payload: 'private event payload',
    });
  });

  configureService({ score: evaluateScore });
  const evaluation = await seedEvaluation('score');
  const result = await service.evaluate(evaluation, 'score');
  const saved = await store.find(key);

  expect(result).toEqual({
    evaluatorId: 'score',
    failure: code,
  });
  expect(saved.results).toEqual([ result ]);
  expect(await service.evaluate(saved, 'score')).toEqual(result);
  expect(evaluateScore).toHaveBeenCalledTimes(1);
});

it('should reuse a recorded score', async () => {
  const primary = jest.fn(() => 0.5);

  configureService({ primary });
  const evaluation = await seedEvaluation('primary');
  const result = {
    evaluatorId: 'primary',
    score: 0.9,
  };

  await store.recordResult(evaluation._id, result);

  const saved = await store.find(key);

  expect(await service.evaluate(saved, 'primary')).toEqual(result);
  expect(primary).not.toHaveBeenCalled();
  expect((await store.find(key)).results).toEqual([ result ]);
});

it('should save simultaneous scores independently', async () => {
  let finishPrimary!: (score: number) => void;
  const pendingScore = new Promise<number>(resolve => {
    finishPrimary = resolve;
  });
  const primary = jest.fn(() => pendingScore);
  const shadow = jest.fn(() => 0.8);

  configureService({
    primary,
    shadow,
  });
  const evaluation = await seedEvaluation('primary', [ 'shadow' ]);
  const primaryRun = service.evaluate(evaluation, 'primary');
  const shadowResult = {
    evaluatorId: 'shadow',
    score: 0.8,
  };

  try {
    expect(await service.evaluate(evaluation, 'shadow')).toEqual(shadowResult);
    expect((await store.find(key)).results).toEqual([ shadowResult ]);
  } finally {
    finishPrimary(0.7);
    await primaryRun;
  }

  const primaryResult = {
    evaluatorId: 'primary',
    score: 0.7,
  };

  expect(await primaryRun).toEqual(primaryResult);
  expect((await store.find(key)).results).toEqual([shadowResult, primaryResult]);
  expect(primary).toHaveBeenCalledWith(key);
  expect(shadow).toHaveBeenCalledWith(key);
});

it('should keep one outcome per evaluator', async () => {
  const primary = jest.fn(() => 0.2).mockReturnValueOnce(0.8);

  configureService({ primary });
  const evaluation = await seedEvaluation('primary');
  const [first, second] = await Promise.all([
    service.evaluate(evaluation, 'primary'),
    service.evaluate(evaluation, 'primary'),
  ]);

  expect(primary).toHaveBeenCalledTimes(2);
  expect(second).toEqual(first);
  expect((await store.find(key)).results).toEqual([ first ]);
});
