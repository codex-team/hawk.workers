# Hawk Harness

Run a workflow locally and inspect each attempt in the terminal. The demo uses a synthetic event without a backtrace. It scripts the issue, source, agents, patch, checks and budget. No model requests, repository edits or pull requests are made.

## Try it

Use Node.js 24 and the existing dependencies. Run these commands from the **hawk.workers repository root**.

```sh
yarn install --frozen-lockfile
yarn ts-node workers/harness/scripts/demo.ts missing-stack
```

[Fix planning](src/application/workflows/fix-planning/) prints the steps, the saved plan ID, the proposed fix and the simulated cost. The first run ends at `plan_ready`. To explicitly select the demo plan and run [Fix implementation](src/application/workflows/fix-implementation/) in the same process, use the following command.

```sh
yarn ts-node workers/harness/scripts/demo.ts missing-stack --implement
```

This starts a fresh session. Look for `plan_ready` on R1 and `verified` on R2. The latter means that the scripted check and independent review both passed for the same patch. The final artifact is a local report. Each run has its own budget.

For the isolated Harness tests, run the following command.

```sh
yarn jest --config workers/harness/jest.config.js --runInBand
```

## Adding a workflow

Pass a [workflow definition](src/application/workflows/registry.ts) to [createHarness](src/application/orchestrator.ts). Declare its required operations, provide handlers and use `next(snapshot)` to choose one operation, wait for input, finish or fail. The [selection test](tests/e2e/fix-planning.test.ts) shows a minimal second workflow.

- Submit a unique request key and the source revision. Reusing the same key with the same input returns the original task and run IDs.
- Call `runUntilIdle(runId)`. Use `getRunView` or `onProgress` to observe status, operation IDs and usage. Keep names, events and outcomes free of input data. Supply a matching request ID and fresh context to `resume`, or call `stop`.
- Include the remaining mandatory calls in `requires`. For one model or tool call, use `calls.invoke` and report usage before validating the response. A rejected patch can be a valid review. Unknown usage blocks further spending.
- Keep checks and review separate. An environment failure retries checks on the same patch. A request for context retries only the review. A failed check or rejected patch allows one revision if the remaining budget covers verification.

## Local scope

Each session owns a temporary, Map-backed [RunStore](src/infrastructure/persistence/in-memory/run-store.ts). It keeps snapshots and charges in memory for local experiments without a database. Exiting the process loses all runs. Workers cannot share this state. The async [store interface](src/application/ports/run-store.ts) checks versions to prevent stale writes.

Only trusted handlers should run here. The worker, queue, public progress API, durable storage, sandbox and publication adapter are still open. Files marked `.todo` describe future test coverage. The directory READMEs describe the intended service, including functionality beyond the local demo.

A line starting with **Open** in a directory README marks a contract the team has yet to decide.
