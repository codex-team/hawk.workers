/** Evaluations expire 31 days after the group is first evaluated for a run. */
const RETENTION_SECONDS = 31 * 24 * 60 * 60;

const indexes = [
  {
    name: 'projectId_1_runAt_1_groupId_1',
    key: {
      projectId: 1,
      runAt: 1,
      groupId: 1,
    },
    unique: true,
  },
  {
    name: 'createdAt_1',
    key: { createdAt: 1 },
    expireAfterSeconds: RETENTION_SECONDS,
  },
];

module.exports = {
  async up(db) {
    await db.collection('scoreEvaluations').createIndexes(indexes);
  },

  async down(db) {
    const collection = db.collection('scoreEvaluations');

    for (const { name } of indexes) {
      if (await collection.indexExists(name)) {
        await collection.dropIndex(name);
      }
    }
  },
};
