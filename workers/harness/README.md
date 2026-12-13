# Hawk Harness directory structure

This is a proposed layout for one Hawk worker. Empty TypeScript files show where code could go. The names are examples, including the local and sandbox runtimes. No worker is registered and there is nothing to start.

## Where to contribute

Choose the directory that owns the decision you want to change. The examples below use an investigation of a reported error. Writing a fix and opening a pull request are possible extensions.

| If you are working on | Start in |
| --- | --- |
| Task, run, step, artifact references and state transitions | [src/run/](src/run/README.md) |
| Roles such as Explorer or Verifier and their prompts | [src/agents/](src/agents/README.md) |
| Input selection, redaction and evidence for a specific role | [src/context/](src/context/README.md) |
| Running an agent in a chosen environment | [src/execution/](src/execution/README.md) |
| Operations exposed to the model | [src/tools/](src/tools/README.md) |
| Clients for Hawk, repository hosts and CI | [src/integrations/](src/integrations/README.md) |
| Report checks and verdicts | [src/verification/](src/verification/README.md) |
| Permissions, budgets and stop conditions | [src/governance/](src/governance/README.md) |
| Traces, usage and failure diagnostics | [src/observability/](src/observability/README.md) |
| Tests for any of these areas | [tests/](tests/README.md) |

## How the parts fit

When the worker is implemented, use `src/index.ts` for the Hawk entry point and `src/orchestrator.ts` to coordinate calls. Keep the rules for choosing the next step in `run/`. Several roles can share one worker.

For example, a Hawk client fetches the event. Context selects the frames an Explorer may see. The Explorer investigates the cause. Verification checks the evidence in its report. The orchestrator applies the transition rules and records the outcome.

The layout follows the ETCLOVG areas in *Agent Harness Engineering: A Survey*. Execution, tooling, context, observability, verification and governance have direct counterparts. Lifecycle covers the orchestrator, run state and role coordination. Integrations keep external formats separate from these decisions.
