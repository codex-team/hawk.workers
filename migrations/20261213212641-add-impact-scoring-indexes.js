/** Impact score records expire 31 days after they are written. */
const RETENTION_SECONDS = 31 * 24 * 60 * 60;

const indexes = [
  {
    name: 'projectId_1_runAt_1_eventId_1',
    key: {
      projectId: 1,
      runAt: 1,
      eventId: 1,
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
    await db.collection('eventsScoring').createIndexes(indexes);
  },

  async down(db) {
    const collection = db.collection('eventsScoring');

    for (const { name } of indexes) {
      if (await collection.indexExists(name)) {
        await collection.dropIndex(name);
      }
    }
  },
};
