/** Index on the field used to find groups with recent occurrences. */
const INDEX = {
  key: { lastRepetitionTime: 1 },
  name: 'lastRepetitionTime_1',
};

module.exports = {
  async up(db) {
    const collections = await db.listCollections({ name: /^dailyEvents:/ }, { nameOnly: true }).toArray();

    for (const { name } of collections) {
      await db.collection(name).createIndex(INDEX.key, { name: INDEX.name });
    }
  },

  async down(db) {
    const collections = await db.listCollections({ name: /^dailyEvents:/ }, { nameOnly: true }).toArray();

    for (const { name } of collections) {
      if (await db.collection(name).indexExists(INDEX.name)) {
        await db.collection(name).dropIndex(INDEX.name);
      }
    }
  },
};
