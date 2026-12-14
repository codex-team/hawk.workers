# Hawk Harness

This is a proposed layout for one Hawk worker. The TypeScript files are empty and the test names end in `.todo` so Jest skips them. There is no package manifest or runnable worker yet.

## Where to make a change

| Directory | Responsibility |
| --- | --- |
| [src/domain](src/domain/) | Define run state, permissions, budgets and the rules for accepting a verification result. These rules should be testable without a queue, database or model. |
| [src/application](src/application/) | Accept tasks, coordinate runs and save progress. Each workflow decides which stage comes next. Agents return structured results. |
| [src/infrastructure](src/infrastructure/) | Adapt the queue, storage, model provider, sandbox and repository host to the interfaces in [application/ports](src/application/ports/). |
| [tests](tests/) | Test decisions in isolation, check adapter contracts and exercise a complete run. |

`src/index.ts` connects the Hawk worker to the application. Keep SDK and database types out of the domain and application layers. The adapter names in this layout are examples.

## Fix error

[The workflow](src/application/workflows/fix-error/) has four stages.

1. **Investigate** the issue and propose an implementation plan and a verification plan.
2. **Implement** the change in an isolated workspace and save the patch against a known base commit.
3. **Verify** that exact patch against the plan. A failed check can send the patch back for revision within the retry budget. A sandbox outage calls for retrying the check on the same patch.
4. **Finalize** by opening a pull request if the checks pass and publication is authorized. Otherwise, report what blocked the run or what remains uncertain.

Save the result of each stage so the worker can resume after an interruption. If the response to a publication request is lost, check for an existing pull request before attempting another write.

The [context](src/application/context/) module selects what a role sees on each model call. [Tools](src/application/tools/) validate requested actions and enforce permissions. Permission to edit files does not grant permission to run shell commands or publish changes.

See [Receive review](src/application/workflows/receive-review/) for the decisions still open for the second workflow.
