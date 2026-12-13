# Harness tests

Mirror the source path when adding tests. Empty files end in `.test.ts.todo` so Jest skips them. Remove `.todo` when you add the first test.

For example, pair `src/verification/verdict.ts` with `tests/verification/verdict.test.ts`. Use small synthetic reports to check how each criterion affects the verdict.

Test interactions at their boundaries. For example, a read-only run should never call a publishing client, even when the verdict passes. Check the decision and the absence of a client call.
