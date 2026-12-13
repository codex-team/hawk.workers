# Run state and transitions

A task identifies the problem. A run tracks one investigation of it. A step tracks part of the work and its attempts. An artifact holds a result, such as a report, that later steps can reference.

Keep rules for the next step separate from storage. For example, an inconclusive [verdict](../verification/README.md) could lead to another context request if [limits](../governance/README.md) allow it, or to a human handoff. The orchestrator coordinates the calls. Storage persists the decision so a restart can resume the run.
