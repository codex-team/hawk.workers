import { Collection, MongoClient, ObjectID } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import waitForExpect from 'wait-for-expect';
import { mongodbMemoryServerOptions } from '../../jest-mongodb-config';
import migration from '../../migrations/20261213212641-add-score-evaluation-indexes.js';
import { BASELINE_EVALUATOR_ID, EvaluatorIds } from './evaluators';
import { SCORE_EVALUATIONS_COLLECTION, ScoreEvaluation, ScoreEvaluationStore } from './store';

// Speed up the TTL monitor only on this suite's MongoDB instance.
const server = new MongoMemoryServer({
  autoStart: false,
  binary: mongodbMemoryServerOptions.binary,
  instance: {
    storageEngine: 'wiredTiger',
    args: ['--setParameter', 'ttlMonitorSleepSecs=1'],
  },
});
const key = {
  projectId: new ObjectID().toHexString(),
  groupId: new ObjectID(),
  runAt: 0,
};
const getEvaluatorIds = (): EvaluatorIds => ({
  primaryEvaluatorId: BASELINE_EVALUATOR_ID,
  shadowEvaluatorIds: [],
});
let client: MongoClient;
let store: ScoreEvaluationStore;
let evaluations: Collection<ScoreEvaluation>;

beforeAll(async () => {
  await server.start();
  client = await MongoClient.connect(await server.getUri(), {
    useNewUrlParser: true,
    useUnifiedTopology: true,
  });
  const db = client.db('score-evaluation-expiry');

  store = new ScoreEvaluationStore(db);
  evaluations = db.collection(SCORE_EVALUATIONS_COLLECTION);
  await migration.up(db);
}, 30000);

afterAll(async () => {
  try {
    await client?.close();
  } finally {
    await server.stop();
  }
});

beforeEach(async () => {
  await evaluations.deleteMany({});
});

it('should keep one evaluation across concurrent requests', async () => {
  const [first, second] = await Promise.all([
    store.getOrCreate(key, getEvaluatorIds),
    store.getOrCreate(key, () => ({
      primaryEvaluatorId: 'different',
      shadowEvaluatorIds: [ 'shadow' ],
    })),
  ]);

  expect(first).toMatchObject({
    ...key,
    createdAt: expect.any(Date),
    results: [],
  });
  expect(second).toEqual(first);
  expect(await evaluations.find(key).toArray()).toEqual([ first ]);
});

it('should keep the first recorded result for each evaluator', async () => {
  const { _id } = await store.getOrCreate(key, () => ({
    primaryEvaluatorId: BASELINE_EVALUATOR_ID,
    shadowEvaluatorIds: [ 'shadow' ],
  }));
  const primary = {
    evaluatorId: BASELINE_EVALUATOR_ID,
    score: 0.6,
  };
  const shadow = {
    evaluatorId: 'shadow',
    score: 0.1,
  };

  await expect(store.recordResult(_id, primary)).resolves.toEqual(primary);
  await expect(store.recordResult(_id, {
    ...primary,
    score: 0.9,
  })).resolves.toEqual(primary);
  await expect(store.recordResult(_id, shadow)).resolves.toEqual(shadow);
  expect((await evaluations.findOne(key)).results).toEqual([primary, shadow]);
});

it('should reject a score for a deleted evaluation', async () => {
  const evaluation = await store.getOrCreate(key, getEvaluatorIds);

  await evaluations.deleteOne({ _id: evaluation._id });

  await expect(store.recordResult(evaluation._id, {
    evaluatorId: BASELINE_EVALUATOR_ID,
    score: 0.6,
  })).rejects.toThrow('Score evaluation no longer exists');
  expect(await store.find(key)).toBeNull();
});

it('should delete evaluations past 31 days and keep those still within retention', async () => {
  const expired = await store.getOrCreate({
    ...key,
    runAt: 1,
  }, getEvaluatorIds);
  const retained = await store.getOrCreate({
    ...key,
    runAt: 2,
  }, getEvaluatorIds);
  const threshold = Date.now() - 31 * 86400 * 1000;
  const minute = 60 * 1000;
  const retainedCreatedAt = new Date(threshold + minute);

  await evaluations.updateOne({ _id: retained._id }, {
    $set: { createdAt: retainedCreatedAt },
  });
  await evaluations.updateOne({ _id: expired._id }, {
    $set: { createdAt: new Date(threshold - minute) },
  });
  await waitForExpect(async () => {
    expect(await evaluations.findOne({ _id: expired._id })).toBeNull();
  }, 10000);

  expect(await evaluations.findOne({ _id: retained._id })).toEqual({
    ...retained,
    createdAt: retainedCreatedAt,
  });
});
