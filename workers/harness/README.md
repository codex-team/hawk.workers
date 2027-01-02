# Hawk Harness

Run a sample Hawk issue through planning and implementation in the terminal. The demo simulates an event with a missing backtrace, the source files, agents, patch, checks and costs. It makes no model calls, edits no repository files and opens no pull requests.

The demo follows the [two workflows proposed in #619](https://github.com/codex-team/hawk.workers/pull/619#discussion_r4963840218). Planning produces a plan for review. Implementation starts a separate run from the selected plan. That split lets a worker handle other tasks while the plan awaits approval.

## Try it

Run from the **hawk.workers repository root** with Node.js 24 and Yarn Classic.

```sh
yarn install --frozen-lockfile
yarn ts-node workers/harness/scripts/demo.ts missing-stack
```

The [CLI](scripts/demo.ts) prints each attempt, the saved plan ID, the first proposed edit and the simulated cost. It stops at `plan_ready`. To run both workflows in a new session, use `--implement`.

```sh
yarn ts-node workers/harness/scripts/demo.ts missing-stack --implement
```

## How the demo runs a task

A **task** groups related runs. A **run** executes one workflow. Each command starts a fresh session. With `--implement`, the CLI runs [planning](src/application/workflows/fix-planning/) again and submits the new plan ID with the [demo choice](scripts/fixtures.ts) `guard`.

```text
Task T1
  R1  fix-planning        → plan_ready, saved plan R1.6.0
  CLI                     → submit R1.6.0 and guard
  R2  fix-implementation  → verified, local report
```

[Implementation](src/application/workflows/fix-implementation/) checks that the plan recommends `guard` before calling the implementer. The `verify` step runs two operations, `run-checks` and `review-patch`. A result of `verified` means both passed for the same patch. The demo ends with a local report. Publishing a patch would require separate authorization.

Each workflow chooses its next operation with `next(snapshot)`. The [orchestrator](src/application/orchestrator.ts) records each attempt. A [gate](src/application/ports/calls.ts) checks a separate budget for each run. With `--implement`, the CLI prints the combined cost on the last line.

### When the planner needs more context

If the planner returns `needs_context` with a list of requests, the workflow saves it in a private artifact for that attempt. The list grants no access to files. If an approved sample is available, the run waits for it. The progress view shows the request ID and `Additional context required`. The CLI prints the message and exits.

In the same Harness instance, call `resume(runId, requestId, input)` with the approved sample to continue the same run. If no sample is available or the planner asks again, the run ends with `context_missing`.

## Adding a workflow

Pass a [workflow definition](src/application/workflows/registry.ts) to `createHarness`. Register its operations and handlers. Return `run`, `wait`, `complete` or `fail` from `next(snapshot)`. The [selection test](tests/e2e/fix-planning.test.ts) shows a minimal example.

- Submit a request key and source revision. An identical submission returns the original IDs. Changing the request under the same key causes a conflict. A new key can start another run for the same plan.
- Call `runUntilIdle(runId)`. Use `getRunView` or `onProgress` to follow attempts and usage. Keep names, events and outcomes free of input data. Use `stop(runId)` to cancel a run. A late usage report can still update the totals after cancellation.
- Include the remaining mandatory calls in `requires`. Use `calls.invoke` for one model or tool call and report usage before validating the response. Unknown usage blocks further spending in that run.
- Retry only the affected operation. The demo allows one retry of checks per patch on environment failure. Resuming the verifier reuses the check results. A failed check or rejected patch allows one revision if the budget also covers verification.

Run the isolated tests without MongoDB or Redis.

```sh
yarn jest --config workers/harness/jest.config.js --runInBand
```

## Local scope

Each session uses a temporary [Map-backed store](src/infrastructure/persistence/in-memory/run-store.ts) so the demo runs without a database. The async [RunStore](src/application/ports/run-store.ts) checks versions to reject stale writes. Exiting the process loses all runs. Workers cannot share this state.

Only trusted handlers should run here. The queue, worker, public API, durable storage, sandbox and publication adapter are future work. Files marked `.todo` describe future tests. Directory READMEs describe the intended service. **Open** marks a contract the team still needs to agree on.

## How this fits into the Hawk worker

In the proposed worker design, one worker could start a task and another could continue it. The local demo covers the workflow runner. The CLI starts each run.

```text
Hawk API → RabbitMQ → task coordinator → workflow runner → agents and tools
                            ↓                   ↓
                     task decisions       attempts and usage
                            └── shared storage ──┘
```

The **workflow runner** executes one run. Each workflow decides what to do next. The runner checks the budget before a model or tool call and records usage. The demo uses a scripted gate. In the worker, every workflow would use the same [Governance rules](src/domain/governance/) for permissions and limits.

The proposed **task coordinator** would take over the choice the CLI makes with `--implement`. After `plan_ready`, R1 is complete. Task T1 could wait for approval without holding a worker. An approval would start R2 for the selected plan and source revision. Supplying missing context resumes the waiting run. Both roles can live in the same worker.

### Planned follow-ups

1. **Recover a run.** Use a local MongoDB adapter to test [durable storage](src/infrastructure/persistence/). A second process should be able to review a saved patch using its completed checks. If a call may have been sent and usage is unknown, stop further spending in that run.
2. **Record task decisions.** Save the selected plan and the ID of its implementation run. Two workers receiving the same approval should return the same run ID. Decide how cancellation and spending limits apply across runs.
3. **Connect Hawk.** Translate [queue messages](src/infrastructure/queue/) into requests to start or continue work. Let the admin panel request a stop or restart. The worker executing a cancelled step would use the existing `AbortController` to interrupt it.

**Open** Which requests count as a deliberate restart? Who may approve a plan or restart a task, and which budget applies?
