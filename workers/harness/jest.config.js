module.exports = {
  rootDir: '../..',
  testEnvironment: 'node',
  roots: [ '<rootDir>/workers/harness' ],
  transform: { '^.+\\.tsx?$': 'ts-jest' },
  testMatch: [ '<rootDir>/workers/harness/tests/**/*.test.ts' ],
};
